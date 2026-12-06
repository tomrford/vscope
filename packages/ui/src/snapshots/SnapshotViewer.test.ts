import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { vi } from "vitest";

import { SnapshotSamplesFailed } from "../queries.ts";
import { snapshot } from "../testFixtures.ts";
import { AttachSnapshotPlot, SnapshotViewerNoDeps } from "./SnapshotViewer.ts";

// Tests run without the StyleX compiler, whose runtime refuses to run
// uncompiled. Class names don't matter to what a test asserts.
vi.mock("@stylexjs/stylex", () => ({
  create: (styles: object) => styles,
  defineVars: (vars: object) => vars,
  createTheme: () => ({}),
  keyframes: () => "keyframes",
  props: () => ({ className: "" }),
}));

const capture = snapshot("snap-1");
const args = { id: capture.id, durationSeconds: 0.1, sampleRateHz: 10_000 };

describe("SnapshotViewer", () => {
  it.effect("downloads only the captures the index knows, with its timing", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SnapshotViewerNoDeps, { ids: ["snap-1", "nope"] });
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
          new SnapshotSamplesFailed({ reason: "Sample download failed (500)." }),
        );
      s.expect(
        Locator.text("Unknown snapshot id nope · snap-1: Sample download failed (500)."),
      ).toExist();
    }),
  );

  it.effect("drops a capture deleted while it is open", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SnapshotViewerNoDeps, { ids: ["snap-1"] });
      s.loaded("snapshots", [capture])
        .expectMount(AttachSnapshotPlot({ channel: 0 }))
        .expectMount(AttachSnapshotPlot({ channel: 1 }))
        .keepPending("samples")
        .loaded("snapshots", []);
      s.expect(Locator.text("Snapshot not found.")).toExist();
      s.expect(Locator.text("Unknown snapshot id snap-1")).toExist();
      expect(SnapshotViewerNoDeps.definition.restore).toBe(false);
    }),
  );

  it.effect("asks for a selection when the route names none", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SnapshotViewerNoDeps, { ids: [] });
      s.loaded("snapshots", []);
      s.expect(
        Locator.text(
          "No snapshots selected. Open one from the Snapshots dialog on the live scope.",
        ),
      ).toExist();
    }),
  );
});
