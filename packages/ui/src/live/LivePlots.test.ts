import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlScene } from "effect/ui/html/testing";

import { config, device, runtimeApp } from "../testFixtures.ts";
import { AttachLivePlot, LivePlots } from "./LivePlots.ts";

describe("LivePlots", () => {
  it.effect("streams frames by device path without reopening on channel remap", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(LivePlots, {});
      s.given(() => null, { activeDevice: null, config: null, app: runtimeApp() });
      expect(s.subscriptions).toEqual(["resetPlot"]);

      s.loaded("activeDevice", device(true)).loaded("config", config());
      expect(s.subscriptions).toContain('frames:"/dev/tty.test"');
      const configBefore = s.subscriptions.find((key) => key.startsWith("plotConfig:"));
      expect(configBefore).toBeDefined();
      s.expectMount(AttachLivePlot({ channel: 0 })).expectMount(AttachLivePlot({ channel: 1 }));

      // Remapping updates plotConfig while keeping the frames stream open.
      s.loaded("config", config({ channelMap: [2, 1] }));
      expect(s.subscriptions).toContain('frames:"/dev/tty.test"');
      expect(s.subscriptions.find((key) => key.startsWith("plotConfig:"))).not.toBe(configBefore);

      s.loaded("activeDevice", device(false));
      expect(s.subscriptions).toEqual(["resetPlot"]);
    }),
  );
});
