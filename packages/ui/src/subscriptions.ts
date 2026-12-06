import { Effect, Schedule, Stream } from "effect";
import { AsyncResult } from "effect/reactivity";
import { type Component, Router, Subscription } from "effect/ui";
import { HtmlSubscription } from "effect/ui/html";

import { RuntimeClient } from "./client.ts";
import {
  Message,
  daemonState,
  resolvedTheme,
  runtimeLink,
  viewerSnapshots,
  type AppQueries,
  type Daemon,
  type Model,
} from "./model.ts";
import { ingestLiveFrame, resetLivePlot, setLivePlotTheme } from "./liveplot.ts";
import { reopenFacets, type SnapshotSamples } from "./queries.ts";
import { AppRoute } from "./route.ts";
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

const frameDependencies = (daemon: Daemon): FrameDependencies => {
  const active = daemon.activeDevice;
  const channelCount = active?.info?.channelCount ?? daemon.config?.channelMap.length ?? 0;
  const channelMap = daemon.config?.channelMap ?? [];
  const variables = active?.variables ?? [];
  return {
    devicePath: active?.connected === true ? active.path : null,
    labels: Array.from({ length: channelCount }, (_, channel) => {
      const variable = channelMap[channel];
      return variable === undefined ? `CH${channel}` : (variables[variable] ?? `CH${channel}`);
    }),
    mapping: Array.from({ length: channelCount }, (_, channel) => channelMap[channel] ?? -1),
    windowSeconds: daemon.app?.settings.liveView.bufferDurationSeconds ?? 30,
  };
};

const snapshotViewEntries = (
  model: Model,
  daemon: Daemon,
  samples: Component.KeyedResults<typeof SnapshotSamples>,
): ReadonlyArray<SnapshotViewEntry> => {
  const viewed = viewerSnapshots(model.route, daemon.snapshots, samples);
  const records = viewed.flatMap(({ record }) => (record ? [record] : []));

  return partitionByCompatibility(records).compatible.map((record) => {
    const result = viewed.find((entry) => entry.id === record.id)?.samples;
    return {
      id: record.id,
      label: record.label,
      durationSeconds: record.totalDurationSeconds,
      triggerTimeSeconds: record.preTriggerSeconds,
      sampleRateHz: record.sampleRateHz,
      channelCount: record.sample.channelCount,
      channelLabels: snapshotChannelLabels(record),
      samples: result && AsyncResult.isSuccess(result) ? result.value.samples : null,
    };
  });
};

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

// A view entry's key leaves out the decoded samples, which never change once
// loaded: only whether each has arrived.
const snapshotViewKey = (entries: ReadonlyArray<SnapshotViewEntry>): string =>
  JSON.stringify(entries.map(({ samples, ...entry }) => ({ ...entry, loaded: samples !== null })));

// Subscriptions whose dependencies are structured are keyed by their JSON, so
// a key changes exactly when the dependencies do; the stream is then rebuilt
// from the dependencies that key was made from.
export const subscriptions = ({
  model,
  queries,
}: {
  readonly model: Model;
  readonly queries: AppQueries;
}) => {
  const daemon = daemonState(queries);
  const frameDeps = frameDependencies(daemon);
  const snapshotEntries = snapshotViewEntries(model, daemon, queries.samples);
  return [
    Router.subscription(AppRoute, model.route, (route) => Message.RouteChanged({ route })),
    HtmlSubscription.onMediaQuery("(prefers-color-scheme: dark)", (dark) =>
      Message.SystemThemeChanged({ dark }),
    ),
    Subscription.make("plotTheme", resolvedTheme(model, daemon.app), (theme) =>
      Stream.fromEffect(
        Effect.sync(() => {
          setLivePlotTheme(theme);
          setSnapshotPlotTheme(theme);
        }),
      ).pipe(Stream.drain),
    ),
    // While a facet has lost the link, ask for it again every second.
    AsyncResult.isFailure(runtimeLink(queries)) &&
      Subscription.make("reconnect", Stream.fromEffectDrain(reopenFacets)),
    // Pushes the viewer layout into the snapshotplot store whenever the route,
    // the matching records or their loaded samples change; the canvases
    // render from that store.
    Subscription.make("snapshotView", snapshotViewKey(snapshotEntries), () =>
      Stream.fromEffect(Effect.sync(() => configureSnapshotPlots(snapshotEntries))).pipe(
        Stream.drain,
      ),
    ),
    Subscription.make("frames", JSON.stringify(frameDeps), () => frames(frameDeps)),
  ];
};
