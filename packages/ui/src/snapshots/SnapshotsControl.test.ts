import { describe, expect, it } from "@effect/vitest";
import { SnapshotRecord } from "@vscope/shared";
import { Effect, Layer, Stream } from "effect";
import { HtmlFiles } from "effect/ui/html";
import { HtmlLocator, HtmlScene, TestFiles } from "effect/ui/html/testing";
import { Toaster } from "effect/ui/kit";
import { Story, TestHost } from "effect/ui/testing";

import { quiet } from "../client.ts";
import { SnapshotIndex } from "../queries.ts";
import { snapshot } from "../testFixtures.ts";
import {
  DeleteSnapshot,
  ExportSnapshotCsv,
  SetSnapshotFavorite,
  SnapshotsControlMessage,
  SnapshotsControlNoDeps,
} from "./SnapshotsControl.ts";

const first = snapshot("first");
const compatible = snapshot("compatible");
const wrongTiming = snapshot("wrong-timing", { totalDurationSeconds: 0.2 });
const wrongChannels = snapshot("wrong-channels", { variables: ["voltage", "temperature"] });

const story = (index = [first, compatible, wrongTiming, wrongChannels]) =>
  Story.make(SnapshotsControlNoDeps, {}).pipe(
    Effect.map((s) => s.given((model) => ({ ...model, open: true }), { snapshots: index })),
  );

describe("SnapshotsControl", () => {
  it.effect("allows only captures with matching timing and channel labels into a comparison", () =>
    Effect.gen(function* () {
      const s = yield* story();
      s.send(SnapshotsControlMessage.ToggledCompare({ id: first.id })).send(
        SnapshotsControlMessage.ToggledCompare({ id: compatible.id }),
      );
      expect(s.model.compare).toEqual([first.id, compatible.id]);

      s.send(SnapshotsControlMessage.ToggledCompare({ id: wrongTiming.id })).send(
        SnapshotsControlMessage.ToggledCompare({ id: wrongChannels.id }),
      );
      expect(s.model.compare).toEqual([first.id, compatible.id]);

      s.send(SnapshotsControlMessage.ToggledCompare({ id: first.id }));
      expect(s.model.compare).toEqual([compatible.id]);
    }),
  );

  it.effect("confirms a delete, and removes the capture from the list at once", () =>
    Effect.gen(function* () {
      const s = yield* story();
      s.send(SnapshotsControlMessage.ToggledCompare({ id: first.id })).send(
        SnapshotsControlMessage.ClickedDelete({ id: first.id }),
      );
      expect(s.model.deleting).toBe(first.id);

      s.send(SnapshotsControlMessage.RequestedCloseDelete());
      expect(s.model.deleting).toBeNull();

      s.send(SnapshotsControlMessage.ClickedDelete({ id: first.id }))
        .send(SnapshotsControlMessage.ConfirmedDelete({ id: first.id }))
        .expectExact(DeleteSnapshot.make({ id: first.id }).pipe(quiet));
      expect(s.model.deleting).toBeNull();
      expect(s.model.compare).toEqual([]);
      expect(s.pending[0]?.command.optimistic).toHaveLength(1);
      s.resolve(DeleteSnapshot, undefined);

      const favoriting = yield* story();
      favoriting
        .send(SnapshotsControlMessage.ClickedFavorite({ id: first.id, favorite: true }))
        .expectExact(SetSnapshotFavorite.make({ id: first.id, favorite: true }).pipe(quiet));
      expect(favoriting.pending[0]?.command.optimistic).toHaveLength(1);
      favoriting.resolve(SetSnapshotFavorite, undefined);
    }),
  );

  it.effect("ignores picks and a pending delete the index no longer holds", () =>
    Effect.gen(function* () {
      const s = yield* story([first, compatible]);
      s.send(SnapshotsControlMessage.ToggledCompare({ id: first.id }))
        .send(SnapshotsControlMessage.ToggledCompare({ id: compatible.id }))
        .send(SnapshotsControlMessage.ClickedDelete({ id: compatible.id }))
        .loaded("snapshots", [first])
        .send(SnapshotsControlMessage.ToggledCompare({ id: first.id }));
      expect(s.model.compare).toEqual([]);
    }),
  );

  it.effect("wires per-row CSV buttons with busy state and disables unstored captures", () =>
    Effect.gen(function* () {
      const unstored = SnapshotRecord.make({
        ...wrongTiming,
        sample: { ...wrongTiming.sample, stored: false },
      });
      const s = yield* HtmlScene.make(SnapshotsControlNoDeps, {});
      s.given((model) => ({ ...model, open: true }), {
        snapshots: [first, compatible, unstored],
      });

      const firstExport = HtmlLocator.role("button", { name: `Export ${first.label} as CSV` });
      const secondExport = HtmlLocator.role("button", {
        name: `Export ${compatible.label} as CSV`,
      });
      const unstoredExport = HtmlLocator.role("button", {
        name: `Export ${unstored.label} as CSV`,
      });

      s.expect(firstExport).toBeDisabled(false);
      s.expect(secondExport).toBeDisabled(false);
      s.expect(unstoredExport).toBeDisabled();

      s.click(firstExport).expectExact(
        ExportSnapshotCsv.make({ id: first.id, record: first }).pipe(quiet),
      );
      s.expect(firstExport).toBeDisabled();
      s.expect(firstExport).toHaveText("Exporting…");
      s.expect(secondExport).toBeDisabled(false);

      s.resolve(ExportSnapshotCsv, undefined);
      s.expect(firstExport).toBeDisabled(false);
      s.expect(firstExport).toHaveText("CSV");
    }),
  );

  it.effect("downloads snapshot CSV from /samples and reports a toast on fetch failure", () =>
    Effect.gen(function* () {
      const requests: Array<string> = [];
      let status = 200;
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (input) => {
        requests.push(String(input));
        return Promise.resolve(
          new Response(new Float32Array([1, 2, 3, 4]).buffer, {
            status,
            headers: { "x-vscope-channel-count": "2", "x-vscope-sample-count": "2" },
          }),
        );
      };
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          globalThis.fetch = originalFetch;
        }),
      );

      const capture = SnapshotRecord.make({
        ...first,
        sample: { ...first.sample, sampleCount: 2, byteLength: 16 },
        sampleRateHz: 1000,
        totalDurationSeconds: 0.002,
        preTriggerSeconds: 0.001,
      });

      const layer = Layer.mergeAll(
        TestHost.layer(),
        TestFiles.layer,
        SnapshotIndex.toLayer(() => Stream.make([capture])),
        DeleteSnapshot.toLayer(() => Effect.void),
        SetSnapshotFavorite.toLayer(() => Effect.void),
        ExportSnapshotCsv.layer.pipe(Layer.provideMerge(Toaster.layer)),
      );

      yield* Effect.gen(function* () {
        const root = yield* TestHost.mount(SnapshotsControlNoDeps, {});
        yield* TestHost.settle;
        root.send(SnapshotsControlMessage.ClickedExport({ id: capture.id }));
        yield* TestHost.settle;

        expect(requests).toEqual(["/snapshots/first/samples"]);
        const downloads = yield* TestFiles.downloads;
        expect(downloads).toHaveLength(1);
        const file = downloads[0];
        if (file === undefined) return;
        expect(file.name).toBe("first.csv");
        expect(yield* HtmlFiles.readAsText(file)).toBe(
          ["time_from_trigger_s,voltage,current", "-0.001,1,2", "0,3,4", ""].join("\r\n"),
        );

        status = 500;
        root.send(SnapshotsControlMessage.ClickedExport({ id: capture.id }));
        yield* TestHost.settle;
        expect(yield* TestFiles.downloads).toHaveLength(1);

        const toaster = yield* Toaster;
        const posted = yield* toaster.requests.pipe(Stream.take(1), Stream.runCollect);
        expect(posted[0]).toMatchObject({
          _tag: "RequestedAdd",
          toast: { title: "Snapshot not exported", type: "error" },
        });
      }).pipe(Effect.provide(layer));
    }),
  );

  it("restores the comparison picks with its dialogs closed", () => {
    const restore = SnapshotsControlNoDeps.definition.restore;
    expect(typeof restore).toBe("function");
    if (typeof restore !== "function") return;
    expect(restore({ open: true, compare: [first.id], deleting: first.id }, {})).toEqual({
      open: false,
      compare: [first.id],
      deleting: null,
    });
  });
});
