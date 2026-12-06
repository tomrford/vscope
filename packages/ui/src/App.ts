import { Effect, Layer, Schema, Stream } from "effect";
import { Component, Head, Router, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlSubscription } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { RuntimeClientLive } from "./client.ts";
import { appOf, resolvedTheme, runtimeApp } from "./daemon.ts";
import { LiveScope } from "./live/LiveScope.ts";
import { setLivePlotTheme } from "./liveplot.ts";
import { RuntimeApp } from "./queries.ts";
import { AppRoute, notFoundPath, routeSnapshotIds } from "./route.ts";
import { SnapshotViewer } from "./snapshots/SnapshotViewer.ts";
import { setSnapshotPlotTheme } from "./snapshotplot.ts";
import { appStyles, sx } from "./styles.ts";
import { darkColors, darkShadows } from "./theme.stylex.ts";
import { Brand } from "./widgets.ts";

export const AppMessage = UiSchema.TaggedEnum({
  RouteChanged: { route: AppRoute },
  SystemThemeChanged: { dark: Schema.Boolean },
});
type AppMessage = typeof AppMessage.Type;

// The root: the route, the theme and the toasts. Every page and control
// below talks to the daemon over the one RuntimeClient this root owns.
export const AppNoDeps = Html.component({
  name: "App",
  props: Schema.Struct({ route: AppRoute }),
  model: Schema.Struct({ route: AppRoute, systemDark: Schema.Boolean }),
  message: AppMessage,
  queries: { app: runtimeApp },
  // The route comes back from the Router and the colour scheme from the
  // media query, so nothing here needs restoring.
  restore: false,
}).make({
  init: ($) => ({ route: $.props.route, systemDark: false }),
  update: {
    RouteChanged: ($, { route }) => $.evolve({ route: () => route }),
    SystemThemeChanged: ($, { dark }) => $.evolve({ systemDark: dark }),
  },
  subscriptions: ({ model, queries }) => {
    const theme = resolvedTheme(appOf(queries.app)?.settings.theme ?? "system", model.systemDark);
    return [
      Router.subscription(AppRoute, model.route, (route) => AppMessage.RouteChanged({ route })),
      HtmlSubscription.onMediaQuery("(prefers-color-scheme: dark)", (dark) =>
        AppMessage.SystemThemeChanged({ dark }),
      ),
      // The canvases draw their own colours, so they follow the theme here.
      Subscription.make("plotTheme", theme, (current) =>
        Stream.fromEffectDrain(
          Effect.sync(() => {
            setLivePlotTheme(current);
            setSnapshotPlotTheme(current);
          }),
        ),
      ),
    ];
  },
  head: ({ model }) => [
    Head.title(model.route._tag === "Snapshots" ? "vscope · snapshots" : "vscope"),
  ],
  view: (h, model) => {
    const dark =
      resolvedTheme(appOf(h.queries.app)?.settings.theme ?? "system", model.systemDark) === "dark";
    return sx(
      h.div,
      appStyles.root,
      dark && darkColors,
      dark && darkShadows,
      dark && appStyles.rootDark,
    ).children(
      ToastProvider(h, {
        view: (toasts) =>
          h.div(
            AppRoute.match(model.route, {
              Live: () => LiveScope(h, {}),
              Snapshots: (route) => SnapshotViewer(h, { props: { ids: routeSnapshotIds(route) } }),
              NotFound: (route) =>
                sx(h.div, appStyles.shell).children(
                  sx(h.header, appStyles.header).children(Brand(h, "not found")),
                  sx(h.main, appStyles.body).children(
                    sx(h.div, appStyles.plotEmpty).children(`No page at ${notFoundPath(route)}.`),
                  ),
                ),
            }),
            toasts.viewport(sx(h.div, appStyles.toastViewport)).children(
              toasts.toasts.map((toast) =>
                toasts.root({ element: sx(h.div, appStyles.toast), toast }).children(
                  sx(h.div, appStyles.toastCopy).children(
                    toasts
                      .title({ element: sx(h.strong, appStyles.toastTitle), toast })
                      .children(toast.title),
                    toast.description === undefined
                      ? null
                      : toasts.description({ element: h.span, toast }).children(toast.description),
                  ),
                  toasts
                    .close({
                      element: sx(h.button.attr("aria-label", "Dismiss"), appStyles.toastClose),
                      toast,
                    })
                    .children("×"),
                ),
              ),
            ),
          ),
      }),
    );
  },
});

export const App = AppNoDeps.pipe(
  Component.provide(RuntimeApp.layer.pipe(Layer.provideMerge(RuntimeClientLive))),
);
