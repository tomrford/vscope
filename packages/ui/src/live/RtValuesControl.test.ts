import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { Component } from "effect/ui";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Story } from "effect/ui/testing";

import { config, device } from "../testFixtures.ts";
import { RtValuesControlMessage, RtValuesControlNoDeps, WriteRtValue } from "./RtValuesControl.ts";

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
      s.type(field("RT 2"), "9").loaded(
        "config",
        config({
          rtValues: [
            [0, 5],
            [1, 7],
          ],
        }),
      );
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
      expect(s.pending[0]?.command.optimistic).toHaveLength(1);
      s.resolve(WriteRtValue, Component.noop);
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
