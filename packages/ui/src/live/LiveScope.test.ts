import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlScene } from "effect/ui/html/testing";
import { Locator, Story } from "effect/ui/testing";

import { activeDevice as activeDeviceEntry, deviceOf, latest } from "../daemon.ts";
import { device, status } from "../testFixtures.ts";
import { LiveScope } from "./LiveScope.ts";

describe("LiveScope", () => {
  it.effect("shows the link as the connection hooks report it, over the device's last state", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(LiveScope, {});
      s.loaded("link", "connecting").keepPending("activeDevice").keepPending("status");
      s.expect(Locator.text("Connecting to runtime…")).toExist();

      s.loaded("link", "connected")
        .loaded("activeDevice", device(true))
        .loaded("status", status("running"));
      s.expect(Locator.text("Running")).toExist();

      s.loaded("link", "disconnected");
      s.expect(Locator.text("Runtime link lost")).toExist();
      s.expect(Locator.text("Running")).toBeAbsent();

      s.loaded("link", "connected");
      s.expect(Locator.text("Running")).toExist();
      s.expect(Locator.text("Runtime link lost")).toBeAbsent();
    }),
  );

  it.effect("keeps every facet's last value while the link is down", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(LiveScope, {});
      s.given(() => null, {
        link: "connected",
        activeDevice: device(true),
        status: status("halted"),
      }).loaded("link", "disconnected");
      expect(latest(s.queries.activeDevice, null)).toEqual(device(true));
      expect(latest(s.queries.status, null)).toEqual(status("halted"));
      expect(deviceOf(s.queries).connected).toBe(false);
      expect(deviceOf(s.queries).state).toBeNull();
      expect(activeDeviceEntry.restore).toBe(false);
      expect(LiveScope.definition.restore).toBe(false);
    }),
  );
});
