import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Stream } from "effect";
import { HtmlLocator, HtmlPlay, HtmlScene } from "effect/ui/html/testing";
import { Story, TestHost } from "effect/ui/testing";

import { RpcFailed, quiet } from "../client.ts";
import { ActiveDevice, DeviceConfig, RuntimeLink } from "../queries.ts";
import { config, device } from "../testFixtures.ts";
import { RtValuesControlMessage, RtValuesControlNoDeps, WriteRtValue } from "./RtValuesControl.ts";

const deviceA = device(true, { path: "/dev/tty.a" });
const connected = { link: "connected", activeDevice: deviceA, config: config() } as const;

const story = () =>
  Story.make(RtValuesControlNoDeps, {}).pipe(
    Effect.map((s) => s.given(() => ({ devicePath: deviceA.path, drafts: {} }), connected)),
  );

const field = (name: string) => HtmlLocator.role("spinbutton", { name });

describe("RtValuesControl", () => {
  it.effect("keeps a value being typed when the device pushes a new one", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(RtValuesControlNoDeps, {});
      s.given(() => ({ devicePath: deviceA.path, drafts: {} }), connected);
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
        .expectExact(WriteRtValue.make({ index: 1, value: 2.5 }).pipe(quiet));
      expect(s.model.drafts).toEqual({});
      expect(s.pending[0]?.command.optimistic).toHaveLength(1);
      s.resolve(WriteRtValue, undefined);
    }),
  );

  it.effect("rolls back the optimistic value on rejection so retrying sends a new RPC", () => {
    const writes: Array<{ readonly index: number; readonly value: number }> = [];
    const layers = Layer.mergeAll(
      RuntimeLink.toLayer(() => Stream.make("connected")),
      ActiveDevice.toLayer(() => Stream.make(deviceA)),
      DeviceConfig.toLayer(() => Stream.make(config())),
      WriteRtValue.toLayer((write) => {
        writes.push(write);
        return Effect.fail(new RpcFailed({ reason: "rejected" }));
      }),
    ).pipe(Layer.provideMerge(TestHost.layer()));

    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(RtValuesControlNoDeps, {});
      yield* play.click(HtmlLocator.role("button", { name: "RT buffers" }));
      yield* play.expect(field("RT 1")).toHaveValue("1");

      // Rejected write rolls back to 1 instead of staying stuck at 42.
      yield* play.type(field("RT 1"), "42");
      yield* play.change(field("RT 1"), "42");
      yield* play.expect(field("RT 1")).toHaveValue("1");

      // Retrying 42 fires a second RPC because the cache rolled back to 1.
      yield* play.type(field("RT 1"), "42");
      yield* play.change(field("RT 1"), "42");
      expect(writes).toEqual([
        { index: 0, value: 42 },
        { index: 0, value: 42 },
      ]);
    }).pipe(Effect.provide(layers));
  });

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

  it.effect("drops drafts when closing or switching devices, and restores closed", () =>
    Effect.gen(function* () {
      const s = yield* story();
      s.send(RtValuesControlMessage.EditedValue({ index: 0, value: "3" })).loaded(
        "activeDevice",
        device(true, { path: "/dev/tty.b" }),
      );
      expect(s.model).toEqual({ devicePath: null, drafts: {} });

      const closed = yield* story();
      closed
        .send(RtValuesControlMessage.EditedValue({ index: 0, value: "3" }))
        .send(RtValuesControlMessage.RequestedClose());
      expect(closed.model).toEqual({ devicePath: null, drafts: {} });
      expect(RtValuesControlNoDeps.definition.restore).toBe(false);
    }),
  );
});
