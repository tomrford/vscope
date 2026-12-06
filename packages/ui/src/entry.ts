import "./base.css";

import { Effect, Layer } from "effect";
import { Router } from "effect/ui";
import { BrowserHost, BrowserRouter } from "effect/ui/html";

import { App } from "./main.ts";
import { AppRoute } from "./route.ts";

// In dev the StyleX styles are served by the plugin middleware and re-fetched
// on HMR; in build they are appended to the base.css asset instead.
if (import.meta.env.DEV) {
  void import("virtual:stylex:runtime");
}

const container = document.getElementById("root");
if (container === null) {
  throw new Error("vscope UI: missing #root element");
}

// The root reads its first route from the Router and follows later ones
// through its Router subscription. Back, forward and a reload restore the
// App's Model as its `restore` leaves it; its queries refetch. DevTools attach
// from the Vite plugin in development only; nothing here ships them.
const Main = BrowserHost.mount(App, Router.props(AppRoute), container).pipe(
  Layer.provide(BrowserRouter.layer({ routes: AppRoute })),
);

Layer.launch(Main).pipe(Effect.runFork);
