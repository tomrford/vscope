import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";

import { SnapshotSamplesError } from "../snapshotplot.ts";
import { snapshot } from "../testFixtures.ts";
import { AttachSnapshotPlot, SnapshotViewer } from "./SnapshotViewer.ts";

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
    }),
  );
});
