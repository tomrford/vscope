import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlScene } from "effect/ui/html/testing";
import { vi } from "vitest";

import { config, device, runtimeApp } from "../testFixtures.ts";
import { AttachLivePlot, LivePlotsNoDeps } from "./LivePlots.ts";

// Tests run without the StyleX compiler, whose runtime refuses to run
// uncompiled. Class names don't matter to what a test asserts.
vi.mock("@stylexjs/stylex", () => ({
  create: (styles: object) => styles,
  defineVars: (vars: object) => vars,
  createTheme: () => ({}),
  keyframes: () => "keyframes",
  props: () => ({ className: "" }),
}));

describe("LivePlots", () => {
  it.effect("streams frames straight to the plots while a device is connected", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(LivePlotsNoDeps, {});
      s.given(() => null, { activeDevice: null, config: null, app: runtimeApp() });
      expect(s.subscriptions).toEqual(["resetPlot"]);

      s.loaded("activeDevice", device(true)).loaded("config", config());
      expect(s.subscriptions).toHaveLength(1);
      expect(s.subscriptions[0]).toMatch(/^frames:/);
      // One canvas per channel, each owning its plot engine.
      s.expectMount(AttachLivePlot({ channel: 0 })).expectMount(AttachLivePlot({ channel: 1 }));

      // A remap restarts the stream with the new labels.
      const before = s.subscriptions[0];
      s.loaded("config", config({ channelMap: [2, 1] }));
      expect(s.subscriptions[0]).not.toBe(before);

      s.loaded("activeDevice", device(false));
      expect(s.subscriptions).toEqual(["resetPlot"]);
    }),
  );
});
