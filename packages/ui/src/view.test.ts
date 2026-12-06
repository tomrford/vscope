import {
  DEFAULT_SETTINGS,
  PersistentId,
  RuntimeAppDto,
  SnapshotRecord,
  Timestamp,
  noRecovery,
} from "@vscope/shared";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Option } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { vi } from "vitest";

import { AppNoDeps, AttachSnapshotPlot } from "./main.ts";
import { RuntimeLinkLost, SnapshotSamplesFailed, SnapshotUnknown } from "./queries.ts";
import { AppRoute } from "./route.ts";
import { Message, RefreshPorts } from "./model.ts";

// Tests run without the StyleX compiler, whose runtime refuses to run
// uncompiled. Class names don't matter to what a scene asserts.
vi.mock("@stylexjs/stylex", () => ({
  create: (styles: object) => styles,
  defineVars: (vars: object) => vars,
  createTheme: () => ({}),
  keyframes: () => "keyframes",
  props: () => ({ className: "" }),
}));

const liveRoute = Option.getOrThrow(AppRoute.parse("/"));

const app = RuntimeAppDto.make({
  bootedAt: "2026-07-12T00:00:00.000Z",
  updatedAt: "2026-07-12T00:00:01.000Z",
  status: "degraded",
  settings: DEFAULT_SETTINGS,
  settingsRecovery: noRecovery,
  activity: [
    {
      id: "activity:1",
      level: "error",
      message: "devices/connect: timed out",
      createdAt: "2026-07-12T00:00:01.000Z",
    },
  ],
  logs: [],
});

const snapshot = SnapshotRecord.make({
  id: PersistentId.make("snap-1"),
  label: "capture",
  device: { name: "test-device" },
  sample: {
    format: "f32le-interleaved-v1",
    channelCount: 1,
    sampleCount: 4,
    byteLength: 16,
    stored: true,
  },
  sampleRateHz: 1000,
  totalDurationSeconds: 0.004,
  preTriggerSeconds: 0,
  channelMap: [0],
  trigger: { threshold: 0, channel: 0, mode: "rising" },
  rtValues: [],
  metadata: { variables: ["a"] },
  favorite: false,
  createdAt: Timestamp.make("2026-07-12T00:00:00.000Z"),
  updatedAt: Timestamp.make("2026-07-12T00:00:00.000Z"),
});

const linkLost = new RuntimeLinkLost({ reason: "socket closed" });
const connect = HtmlLocator.role("button", { name: "Connect" });
const activity = HtmlLocator.role("button", { name: "Activity, 1 event" });

describe("@vscope/ui view", () => {
  it.effect("shows the runtime as disconnected until every facet has a value", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AppNoDeps, { route: liveRoute });
      s.expect(Locator.text("Disconnected"))
        .toExist()
        .expect(Locator.text("Runtime link lost"))
        .toBeAbsent()
        .expect(connect)
        .toBeDisabled();
      expect(s.subscriptions).not.toContain("reconnect");

      s.keepPending("app")
        .keepPending("activeDevice")
        .keepPending("config")
        .keepPending("status")
        .keepPending("snapshots")
        .resolve(RefreshPorts, Message.PortsRescanned({ ports: [] }));
    }),
  );

  it.effect(
    "shows a lost link as the facets' failure, keeps their last values and reconnects",
    () =>
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(AppNoDeps, { route: liveRoute });
        s.given((model) => model, {
          app,
          activeDevice: null,
          config: null,
          status: null,
          snapshots: [],
        })
          .expect(Locator.text("Disconnected"))
          .toExist()
          .expect(activity)
          .toExist();
        expect(s.subscriptions).not.toContain("reconnect");

        s.loadFailed("app", linkLost)
          .expect(Locator.text("Runtime link lost"))
          .toExist()
          // The activity the daemon last reported is still shown.
          .expect(activity)
          .toExist()
          .expect(connect)
          .toBeDisabled();
        // While the link is down, the App asks for the facets every second.
        expect(s.subscriptions).toContain("reconnect");

        s.loaded("app", app)
          .expect(Locator.text("Runtime link lost"))
          .toBeAbsent()
          .expect(Locator.text("Disconnected"))
          .toExist();
        expect(s.subscriptions).not.toContain("reconnect");
      }),
  );

  it.effect("tells a loading, lost or settled snapshot index apart in the viewer", () =>
    Effect.gen(function* () {
      const viewerRoute = Option.getOrThrow(AppRoute.parse("/snapshots?ids=snap-1,snap-2"));
      const s = yield* HtmlScene.make(AppNoDeps, { route: viewerRoute });
      s.expect(Locator.text("Loading snapshot index…")).toExist();

      s.keepPending("app")
        .keepPending("activeDevice")
        .keepPending("config")
        .keepPending("status")
        .keepPending("samples")
        .resolve(RefreshPorts, Message.PortsRescanned({ ports: [] }))
        .loadFailed("snapshots", linkLost)
        .expect(Locator.text("Lost the connection to the vscope runtime. Reconnecting…"))
        .toExist();

      // The record is known, so its one channel's canvas mounts.
      s.loaded("snapshots", [snapshot])
        .expectMount(AttachSnapshotPlot({ channel: 0 }))
        .loadFailed(
          "samples",
          { id: "snap-1" },
          new SnapshotSamplesFailed({ reason: "Sample download failed (500)." }),
        )
        .loadFailed("samples", { id: "snap-2" }, new SnapshotUnknown({ id: "snap-2" }))
        .expect(Locator.text("Unknown snapshot id snap-2 · capture: Sample download failed (500)."))
        .toExist();
    }),
  );
});
