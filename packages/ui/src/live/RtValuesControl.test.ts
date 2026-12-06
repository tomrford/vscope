import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { ToastProvider } from "effect/ui/kit";
import { Story } from "effect/ui/testing";
import { vi } from "vitest";

import { config, device } from "../testFixtures.ts";
import { failureToast } from "../widgets.ts";
import { RtValuesControlMessage, RtValuesControlNoDeps, WriteRtValue } from "./RtValuesControl.ts";

// Tests run without the StyleX compiler, whose runtime refuses to run
// uncompiled. Class names don't matter to what a test asserts.
vi.mock("@stylexjs/stylex", () => ({
  create: (styles: object) => styles,
  defineVars: (vars: object) => vars,
  createTheme: () => ({}),
  keyframes: () => "keyframes",
  props: () => ({ className: "" }),
}));

const connected = { link: "connected", activeDevice: device(true), config: config() } as const;

const story = () =>
  Story.make(RtValuesControlNoDeps, {}).pipe(
    Effect.map((s) => s.given((model) => ({ ...model, open: true }), connected)),
  );

const field = (name: string) => HtmlLocator.role("spinbutton", { name });

describe("RtValuesControl", () => {
  it.effect("keeps a value being typed when the device pushes a new one", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(RtValuesControlNoDeps, {});
      s.given((model) => ({ ...model, open: true }), connected);
      s.expect(field("RT 2")).toHaveValue("2");
      s.type(field("RT 2"), "9")
        // The device reports new values for both buffers mid-edit.
        .loaded(
          "config",
          config({
            rtValues: [
              [0, 5],
              [1, 7],
            ],
          }),
        );
      // The untouched field follows the device; the edited one keeps the typing.
      s.expect(field("RT 1")).toHaveValue("5");
      s.expect(field("RT 2")).toHaveValue("9");
    }),
  );

  it.effect("writes a committed value and drops its draft", () =>
    Effect.gen(function* () {
      const s = yield* story();
      s.send(RtValuesControlMessage.EditedValue({ index: 1, value: "2.50" }))
        .send(RtValuesControlMessage.CommittedValue({ index: 1, value: "2.50" }))
        .expectExact(WriteRtValue.make({ index: 1, value: 2.5 }));
      expect(s.model.drafts).toEqual({});
      // The write's optimistic patch shows the new value until the device confirms it.
      expect(s.pending[0]?.command.optimistic).toHaveLength(1);
      s.resolve(
        WriteRtValue,
        RtValuesControlMessage.FailedWrite({ index: 1, reason: "timed out" }),
      ).sent(ToastProvider, failureToast("rt-1", "RT 2 not written", "timed out"));
    }),
  );

  it.effect("skips unchanged and blank commits, and keeps text that isn't a number", () =>
    Effect.gen(function* () {
      const unchanged = yield* story();
      unchanged
        .send(RtValuesControlMessage.EditedValue({ index: 0, value: "1.0" }))
        .send(RtValuesControlMessage.CommittedValue({ index: 0, value: "1.0" }))
        .expectNone();
      expect(unchanged.model.drafts).toEqual({});

      const blank = yield* story();
      blank
        .send(RtValuesControlMessage.EditedValue({ index: 0, value: "  " }))
        .send(RtValuesControlMessage.CommittedValue({ index: 0, value: "  " }))
        .expectNone();
      expect(blank.model.drafts).toEqual({});

      const invalid = yield* story();
      invalid
        .send(RtValuesControlMessage.EditedValue({ index: 0, value: "abc" }))
        .send(RtValuesControlMessage.CommittedValue({ index: 0, value: "abc" }))
        .expectNone();
      expect(invalid.model.drafts).toEqual({ "0": "abc" });
    }),
  );

  it.effect("drops every draft when it closes, and restores closed", () =>
    Effect.gen(function* () {
      const s = yield* story();
      s.send(RtValuesControlMessage.EditedValue({ index: 0, value: "3" })).send(
        RtValuesControlMessage.RequestedClose(),
      );
      expect(s.model).toEqual({ open: false, drafts: {} });
      expect(RtValuesControlNoDeps.definition.restore).toBe(false);
    }),
  );
});
