import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlScene } from "effect/ui/html/testing";
import { Locator, Story } from "effect/ui/testing";
import { vi } from "vitest";

import { activeDevice as activeDeviceEntry, deviceOf, latest } from "../daemon.ts";
import { device, status } from "../testFixtures.ts";
import { LiveScopeNoDeps } from "./LiveScope.ts";

// Tests run without the StyleX compiler, whose runtime refuses to run
// uncompiled. Class names don't matter to what a test asserts.
vi.mock("@stylexjs/stylex", () => ({
  create: (styles: object) => styles,
  defineVars: (vars: object) => vars,
  createTheme: () => ({}),
  keyframes: () => "keyframes",
  props: () => ({ className: "" }),
}));

describe("LiveScope", () => {
  it.effect("shows the link as the connection hooks report it, over the device's last state", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(LiveScopeNoDeps, {});
      s.loaded("link", "connecting").keepPending("activeDevice").keepPending("status");
      s.expect(Locator.text("Connecting to runtime…")).toExist();

      s.loaded("link", "connected")
        .loaded("activeDevice", device(true))
        .loaded("status", status("running"));
      s.expect(Locator.text("Running")).toExist();

      // The socket drops: the link says so, and the facets keep what they had.
      s.loaded("link", "disconnected");
      s.expect(Locator.text("Runtime link lost")).toExist();
      s.expect(Locator.text("Running")).toBeAbsent();

      // It comes back on its own: no reload, no reopen request.
      s.loaded("link", "connected");
      s.expect(Locator.text("Running")).toExist();
      s.expect(Locator.text("Runtime link lost")).toBeAbsent();
    }),
  );

  it.effect("keeps every facet's last value while the link is down", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(LiveScopeNoDeps, {});
      s.given(() => null, {
        link: "connected",
        activeDevice: device(true),
        status: status("halted"),
      }).loaded("link", "disconnected");
      expect(latest(s.queries.activeDevice, null)).toEqual(device(true));
      expect(latest(s.queries.status, null)).toEqual(status("halted"));
      // Nothing acts on a device the link can't reach.
      expect(deviceOf(s.queries).connected).toBe(false);
      expect(deviceOf(s.queries).state).toBeNull();
      // The facets are live: history never stores them.
      expect(activeDeviceEntry.restore).toBe(false);
      expect(LiveScopeNoDeps.definition.restore).toBe(false);
    }),
  );
});
