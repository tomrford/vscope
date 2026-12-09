import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Queue, Stream } from "effect";
import { Component } from "effect/ui";
import { HtmlFiles } from "effect/ui/html";
import { HtmlLocator, HtmlScene, TestFiles } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";

import { SnapshotIndex, SnapshotSamples } from "../queries.ts";
import { SnapshotSamplesError } from "../snapshotplot.ts";
import { snapshot } from "../testFixtures.ts";
import {
  AttachSnapshotPlot,
  DownloadSnapshotsCsv,
  SnapshotViewer,
  SnapshotViewerMessage,
} from "./SnapshotViewer.ts";

const capture = snapshot("snap-1");
const args = { id: capture.id, durationSeconds: 0.1, sampleRateHz: 10_000 };
const downloaded = {
  channels: [[{ time: 0, value: 1 }], [{ time: 0, value: 2 }]],
  durationSeconds: 0.1,
};

describe("SnapshotViewer", () => {
  it.effect("downloads only the captures the index knows, with its timing", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SnapshotViewer, { ids: ["snap-1", "nope"] });
      s.keepPending("snapshots");
      s.expect(Locator.text("Loading snapshot index…")).toExist();
      expect(s.queryInfo.find(({ name }) => name === "samples")?.args).toEqual([]);

      s.loaded("snapshots", [capture]);
      expect(s.queryInfo.find(({ name }) => name === "samples")?.args).toEqual([args]);
      s.expectMount(AttachSnapshotPlot({ channel: 0 }))
        .expectMount(AttachSnapshotPlot({ channel: 1 }))
        .loadFailed(
          "samples",
          args,
          new SnapshotSamplesError({ reason: "Sample download failed (500)." }),
        );
      s.expect(
        Locator.text("Unknown snapshot id nope · snap-1: Sample download failed (500)."),
      ).toExist();
    }),
  );

  it.effect("preserves an already downloaded capture if deleted in another tab", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SnapshotViewer, { ids: ["snap-1"] });
      s.loaded("snapshots", [capture])
        .loaded("samples", args, downloaded)
        .expectMount(AttachSnapshotPlot({ channel: 0 }))
        .expectMount(AttachSnapshotPlot({ channel: 1 }))
        .loaded("snapshots", []);
      s.expectMount(AttachSnapshotPlot({ channel: 0 }))
        .expectMount(AttachSnapshotPlot({ channel: 1 }))
        .expect(Locator.text("Snapshot not found."))
        .toBeAbsent();
      expect(s.queryInfo.find(({ name }) => name === "samples")?.args).toEqual([args]);
    }),
  );

  it.effect("drops a capture deleted before its samples finish downloading", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SnapshotViewer, { ids: ["snap-1"] });
      s.loaded("snapshots", [capture])
        .expectMount(AttachSnapshotPlot({ channel: 0 }))
        .expectMount(AttachSnapshotPlot({ channel: 1 }))
        .keepPending("samples")
        .loaded("snapshots", []);
      s.expect(Locator.text("Snapshot not found.")).toExist();
      s.expect(Locator.text("Unknown snapshot id snap-1")).toExist();
      expect(SnapshotViewer.definition.restore).toBe(false);
    }),
  );

  it.effect("asks for a selection when the route names none", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SnapshotViewer, { ids: [] });
      s.loaded("snapshots", []);
      s.expect(
        Locator.text(
          "No snapshots selected. Open one from the Snapshots dialog on the live scope.",
        ),
      ).toExist();
      s.expect(Locator.text("Export CSV")).toBeAbsent();
    }),
  );

  it.effect("enables CSV export once all compatible captures load and downloads from memory", () =>
    Effect.gen(function* () {
      const second = snapshot("snap-2");
      const secondArgs = { id: second.id, durationSeconds: 0.1, sampleRateHz: 10_000 };
      const secondDownloaded = {
        channels: [[{ time: 0, value: 3 }], [{ time: 0, value: 4 }]],
        durationSeconds: 0.1,
      };

      const exportButton = HtmlLocator.role("button", { name: "Export CSV" });
      const s = yield* HtmlScene.make(SnapshotViewer, { ids: ["snap-1", "snap-2"] });
      s.loaded("snapshots", [capture, second])
        .expectMount(AttachSnapshotPlot({ channel: 0 }))
        .expectMount(AttachSnapshotPlot({ channel: 1 }))
        .keepPending("samples");
      s.expect(exportButton).toBeDisabled();

      s.loaded("samples", args, downloaded);
      s.expect(exportButton).toBeDisabled();

      // A failed sibling download should not block exporting the already plotted capture.
      s.loadFailed(
        "samples",
        secondArgs,
        new SnapshotSamplesError({ reason: "Sample download failed (500)." }),
      );
      s.expect(exportButton).toBeDisabled(false);
      s.click(exportButton)
        .expectExact(
          DownloadSnapshotsCsv.make({ entries: [{ record: capture, samples: downloaded }] }),
        )
        .resolve(DownloadSnapshotsCsv, Component.noop);

      s.loaded("samples", secondArgs, secondDownloaded);
      s.expect(exportButton).toBeDisabled(false);

      s.click(exportButton)
        .expectExact(
          DownloadSnapshotsCsv.make({
            entries: [
              { record: capture, samples: downloaded },
              { record: second, samples: secondDownloaded },
            ],
          }),
        )
        .resolve(DownloadSnapshotsCsv, Component.noop);
    }),
  );

  it.effect("downloads a combined CSV and keeps exporting if captures are deleted elsewhere", () =>
    Effect.gen(function* () {
      const second = snapshot("snap-2");
      const secondDownloaded = {
        channels: [[{ time: 0, value: 3 }], [{ time: 0, value: 4 }]],
        durationSeconds: 0.1,
      };
      const indexQueue = yield* Queue.unbounded<ReadonlyArray<typeof capture>>();
      yield* Queue.offer(indexQueue, [capture, second]);

      const layer = Layer.mergeAll(
        TestHost.layer(),
        TestFiles.layer,
        SnapshotIndex.toLayer(() => Stream.fromQueue(indexQueue)),
        SnapshotSamples.toLayer(({ id }) =>
          Effect.succeed(id === capture.id ? downloaded : secondDownloaded),
        ),
      );

      yield* Effect.gen(function* () {
        const root = yield* TestHost.mount(SnapshotViewer, { ids: ["snap-1", "snap-2"] });
        yield* TestHost.settle;

        // Delete both captures in another tab after samples have loaded here.
        yield* Queue.offer(indexQueue, []);
        yield* TestHost.settle;

        root.send(SnapshotViewerMessage.ClickedExport());
        yield* TestHost.settle;

        const downloads = yield* TestFiles.downloads;
        expect(downloads).toHaveLength(1);
        const file = downloads[0];
        if (file === undefined) return;
        expect(file.name).toBe("snap-1-compare-2.csv");
        expect(yield* HtmlFiles.readAsText(file)).toBe(
          [
            "time_from_trigger_s,snap-1: voltage,snap-1: current,snap-2: voltage,snap-2: current",
            "-0.025,1,2,3,4",
            "",
          ].join("\r\n"),
        );
      }).pipe(Effect.provide(layer));
    }),
  );
});
