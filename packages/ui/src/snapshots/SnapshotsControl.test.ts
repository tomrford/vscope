import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { Component } from "effect/ui";
import { Story } from "effect/ui/testing";
import { vi } from "vitest";

import { snapshot } from "../testFixtures.ts";
import {
  DeleteSnapshot,
  SetSnapshotFavorite,
  SnapshotsControlMessage,
  SnapshotsControlNoDeps,
} from "./SnapshotsControl.ts";

// Tests run without the StyleX compiler, whose runtime refuses to run
// uncompiled. Class names don't matter to what a test asserts.
vi.mock("@stylexjs/stylex", () => ({
  create: (styles: object) => styles,
  defineVars: (vars: object) => vars,
  createTheme: () => ({}),
  keyframes: () => "keyframes",
  props: () => ({ className: "" }),
}));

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
        .expectExact(DeleteSnapshot.make({ id: first.id }));
      expect(s.model.deleting).toBeNull();
      expect(s.model.compare).toEqual([]);
      // An optimistic patch hides it until the index confirms.
      expect(s.pending[0]?.command.optimistic).toHaveLength(1);
      s.resolve(DeleteSnapshot, Component.noop);

      const favoriting = yield* story();
      favoriting
        .send(SnapshotsControlMessage.ClickedFavorite({ id: first.id, favorite: true }))
        .expectExact(SetSnapshotFavorite.make({ id: first.id, favorite: true }));
      expect(favoriting.pending[0]?.command.optimistic).toHaveLength(1);
      favoriting.resolve(SetSnapshotFavorite, Component.noop);
    }),
  );

  it.effect("ignores picks and a pending delete the index no longer holds", () =>
    Effect.gen(function* () {
      const s = yield* story([first, compatible]);
      s.send(SnapshotsControlMessage.ToggledCompare({ id: first.id }))
        .send(SnapshotsControlMessage.ToggledCompare({ id: compatible.id }))
        .send(SnapshotsControlMessage.ClickedDelete({ id: compatible.id }))
        .loaded("snapshots", [first])
        // Picking again starts from what is still there.
        .send(SnapshotsControlMessage.ToggledCompare({ id: first.id }));
      expect(s.model.compare).toEqual([]);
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
