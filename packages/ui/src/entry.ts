import "./base.css";

import { Runtime } from "foldkit";

import { RuntimeClientLive } from "./client.ts";
import { Model, init, update, view } from "./main.ts";
import { Message } from "./model.ts";
import { subscriptions } from "./subscriptions.ts";

// In dev the StyleX styles are served by the plugin middleware and re-fetched
// on HMR; in build they are appended to the base.css asset instead.
if (import.meta.env.DEV) {
  void import("virtual:stylex:runtime");
}

const application = Runtime.makeApplication({
  Model,
  init,
  update,
  view,
  subscriptions,
  routing: {
    onUrlRequest: (request) => Message.UrlRequested({ request }),
    onUrlChange: (url) => Message.RouteChanged({ url }),
  },
  // Lets DevTools (and its MCP bridge) decode and dispatch Messages in
  // development, without carrying that control surface into releases.
  devTools: import.meta.env.DEV ? { Message, excludeFromHistory: ["FrameReceived"] } : false,
  // Foldkit builds this layer once for the runtime's lifetime and shares the
  // socket between commands and subscriptions.
  resources: RuntimeClientLive,
  container: document.getElementById("root"),
});

Runtime.run(application);
