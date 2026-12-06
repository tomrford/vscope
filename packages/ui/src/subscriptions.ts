import { Cause, Effect, Schedule, Stream } from "effect";
import { Router, Subscription } from "effect/ui";
import { HtmlSubscription } from "effect/ui/html";

import { RuntimeClient, type RuntimeRpc } from "./client.ts";
import { Message, resolvedTheme, type Model } from "./model.ts";
import { ingestLiveFrame, resetLivePlot, setLivePlotTheme } from "./liveplot.ts";
import { AppRoute, routeSnapshotIds } from "./route.ts";
import {
  configureSnapshotPlots,
  partitionByCompatibility,
  setSnapshotPlotTheme,
  snapshotChannelLabels,
  type SnapshotViewEntry,
} from "./snapshotplot.ts";

interface FrameDependencies {
  readonly devicePath: string | null;
  readonly labels: ReadonlyArray<string>;
  readonly mapping: ReadonlyArray<number>;
  readonly windowSeconds: number;
}

const linkLost = "Runtime facet stream ended";

const frameDependencies = (model: Model): FrameDependencies => {
  const active = model.activeDevice;
  const channelCount = active?.info?.channelCount ?? model.config?.channelMap.length ?? 0;
  const channelMap = model.config?.channelMap ?? [];
  const variables = active?.variables ?? [];
  return {
    devicePath: active?.connected === true ? active.path : null,
    labels: Array.from({ length: channelCount }, (_, channel) => {
      const variable = channelMap[channel];
      return variable === undefined ? `CH${channel}` : (variables[variable] ?? `CH${channel}`);
    }),
    mapping: Array.from({ length: channelCount }, (_, channel) => channelMap[channel] ?? -1),
    windowSeconds: model.app?.settings.liveView.bufferDurationSeconds ?? 30,
  };
};

const snapshotViewEntries = (model: Model): ReadonlyArray<SnapshotViewEntry> => {
  if (model.route._tag !== "Snapshots") return [];

  const records = routeSnapshotIds(model.route).flatMap((id) => {
    const record = model.snapshots.find((snapshot) => snapshot.id === id);
    return record ? [record] : [];
  });

  return partitionByCompatibility(records).compatible.map((record) => ({
    id: record.id,
    label: record.label,
    durationSeconds: record.totalDurationSeconds,
    triggerTimeSeconds: record.preTriggerSeconds,
    sampleRateHz: record.sampleRateHz,
    channelCount: record.sample.channelCount,
    channelLabels: snapshotChannelLabels(record),
  }));
};

const liveFacet = <A, E>(
  open: (rpc: RuntimeRpc) => Stream.Stream<A, E, never>,
  toMessage: (value: A) => Message,
): Stream.Stream<Message, never, RuntimeClient> =>
  Stream.unwrap(RuntimeClient.pipe(Effect.map(open))).pipe(
    Stream.map(toMessage),
    // A live facet should never complete while the daemon is reachable.
    (stream) => Stream.concat(stream, Stream.fail(linkLost)),
    // Defects must reach the reconnect path too, or a facet dies silently and
    // the UI keeps rendering stale device state. Interruption is teardown
    // (a subscription key changing, unmount) and has to pass through.
    Stream.catchCause((cause) =>
      Cause.hasInterrupts(cause)
        ? Stream.failCause(cause)
        : Stream.concat(Stream.make(Message.RuntimeLinkDown()), Stream.fail(linkLost)),
    ),
    // SubscriptionRefs replay their current value when this reopens.
    Stream.retry(Schedule.spaced("1 second")),
    // Unreachable at runtime: the retry schedule never gives up. Kept because
    // it is what discharges the error channel to `never`.
    Stream.catch(() => Stream.empty),
  );

const frames = ({
  devicePath,
  labels,
  mapping,
  windowSeconds,
}: FrameDependencies): Stream.Stream<Message, never, RuntimeClient> =>
  devicePath === null
    ? Stream.fromEffect(
        Effect.sync(resetLivePlot).pipe(Effect.as(Message.FrameReceived({ frame: null }))),
      )
    : Stream.unwrap(RuntimeClient.pipe(Effect.map((rpc) => rpc["device.frames"]()))).pipe(
        Stream.tap((frame) =>
          Effect.sync(() =>
            ingestLiveFrame({
              path: devicePath,
              labels,
              mapping,
              values: frame?.values ?? null,
              windowSeconds,
            }),
          ),
        ),
        // The canvas receives every frame above. The Model only needs a
        // compact cadence for latest-value labels and DevTools history.
        Stream.throttle({
          cost: () => 1,
          units: 4,
          duration: "1 second",
          strategy: "enforce",
        }),
        Stream.map((frame) => Message.FrameReceived({ frame })),
        Stream.retry(Schedule.spaced("1 second")),
        Stream.catch(() => Stream.empty),
      );

// Subscriptions whose dependencies are structured are keyed by their JSON, so
// a key changes exactly when the dependencies do; the stream is then rebuilt
// from the dependencies that key was made from.
export const subscriptions = ({ model }: { readonly model: Model }) => {
  const frameDeps = frameDependencies(model);
  const snapshotEntries = snapshotViewEntries(model);
  return [
    Router.subscription(AppRoute, model.route, (route) => Message.RouteChanged({ route })),
    HtmlSubscription.onMediaQuery("(prefers-color-scheme: dark)", (dark) =>
      Message.SystemThemeChanged({ dark }),
    ),
    Subscription.make("plotTheme", resolvedTheme(model), (theme) =>
      Stream.fromEffect(
        Effect.sync(() => {
          setLivePlotTheme(theme);
          setSnapshotPlotTheme(theme);
        }),
      ).pipe(Stream.drain),
    ),
    Subscription.make(
      "app",
      liveFacet(
        (rpc) => rpc["runtime.app"](),
        (app) => Message.AppChanged({ app }),
      ),
    ),
    Subscription.make(
      "activeDevice",
      liveFacet(
        (rpc) => rpc["device.active"](),
        (device) => Message.ActiveDeviceChanged({ device }),
      ),
    ),
    Subscription.make(
      "deviceConfig",
      liveFacet(
        (rpc) => rpc["device.config"](),
        (config) => Message.DeviceConfigChanged({ config }),
      ),
    ),
    Subscription.make(
      "deviceStatus",
      liveFacet(
        (rpc) => rpc["device.status"](),
        (status) => Message.DeviceStatusReceived({ status }),
      ),
    ),
    Subscription.make(
      "snapshots",
      liveFacet(
        (rpc) => rpc["snapshots.index"](),
        (snapshots) => Message.SnapshotsChanged({ snapshots }),
      ),
    ),
    // Pushes the viewer layout into the snapshotplot store whenever the route
    // or the matching records change; the canvases render from that store.
    Subscription.make("snapshotView", JSON.stringify(snapshotEntries), () =>
      Stream.fromEffect(Effect.sync(() => configureSnapshotPlots(snapshotEntries))).pipe(
        Stream.drain,
      ),
    ),
    Subscription.make("frames", JSON.stringify(frameDeps), () => frames(frameDeps)),
  ];
};
