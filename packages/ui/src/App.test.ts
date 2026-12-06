import { describe, expect, it } from "@effect/vitest";
import { DEFAULT_SETTINGS, Settings } from "@vscope/shared";
import { Effect, Option } from "effect";
import { Story } from "effect/ui/testing";

import { AppMessage, AppNoDeps } from "./App.ts";
import { appOf, resolvedTheme } from "./daemon.ts";
import { AppRoute } from "./route.ts";
import { runtimeApp } from "./testFixtures.ts";

const liveRoute = Option.getOrThrow(AppRoute.parse("/"));
const viewerRoute = Option.getOrThrow(AppRoute.parse("/snapshots?ids=snap-1"));

describe("App", () => {
  it.effect("follows the system colour scheme unless the settings pick one", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(AppNoDeps, { route: liveRoute });
      s.given((model) => model, { app: runtimeApp() });
      const theme = () =>
        resolvedTheme(appOf(s.queries.app)?.settings.theme ?? "system", s.model.systemDark);
      expect(theme()).toBe("light");
      expect(s.subscriptions).toContain('plotTheme:"light"');

      s.send(AppMessage.SystemThemeChanged({ dark: true }));
      expect(theme()).toBe("dark");
      expect(s.subscriptions).toContain('plotTheme:"dark"');

      s.loaded(
        "app",
        runtimeApp({ settings: Settings.make({ ...DEFAULT_SETTINGS, theme: "light" }) }),
      );
      expect(theme()).toBe("light");
    }),
  );

  it.effect("follows the route and restores from the Router rather than history", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(AppNoDeps, { route: liveRoute });
      s.given((model) => model, { app: runtimeApp() }).send(
        AppMessage.RouteChanged({ route: viewerRoute }),
      );
      expect(s.model.route).toEqual(viewerRoute);
      expect(AppNoDeps.definition.restore).toBe(false);
    }),
  );
});
