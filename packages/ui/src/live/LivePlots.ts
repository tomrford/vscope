import { Effect, Layer, Schema, Stream } from "effect";
import { Component, Mount, Subscription } from "effect/ui";
import { Html } from "effect/ui/html";

import { RuntimeClient, RuntimeClientLive } from "../client.ts";
import {
  activeDevice,
  appOf,
  configOf,
  deviceConfig,
  latest,
  runtimeApp,
  variableName,
} from "../daemon.ts";
import {
  acquireLivePlot,
  channelColor,
  ingestLiveFrame,
  releaseLivePlot,
  resetLivePlot,
} from "../liveplot.ts";
import { ActiveDevice, DeviceConfig, RuntimeApp, followFacet } from "../queries.ts";
import { appStyles, sx } from "../styles.ts";

// Each canvas is drawn by a liveplot engine, not from the Model: the mount
// owns one engine for as long as its canvas is in the document.
export const AttachLivePlot = Mount.make(
  "AttachLivePlot",
  { args: { channel: Schema.Int } },
  (canvas: HTMLCanvasElement, { channel }) =>
    Effect.acquireRelease(acquireLivePlot(canvas, channel), releaseLivePlot).pipe(
      Effect.as(Component.noop),
    ),
);

interface FrameTarget {
  readonly path: string;
  readonly labels: ReadonlyArray<string>;
  readonly mapping: ReadonlyArray<number>;
  readonly windowSeconds: number;
}

// Frames go straight from the RPC stream into the plot store; nothing passes
// through the Model. The stream reopens by itself after a lost link or a lost
// device, so the trace resumes without the component noticing.
const streamFrames = (target: FrameTarget) =>
  Stream.unwrap(
    RuntimeClient.pipe(
      Effect.map((rpc) =>
        followFacet(Stream.suspend(() => rpc["device.frames"]())).pipe(
          Stream.tap((frame) =>
            Effect.sync(() => ingestLiveFrame({ ...target, values: frame?.values ?? null })),
          ),
        ),
      ),
    ),
  ).pipe(Stream.drain);

export const LivePlotsNoDeps = Html.component({
  name: "LivePlots",
  model: Schema.Null,
  message: Schema.Never,
  queries: { activeDevice, config: deviceConfig, app: runtimeApp },
  restore: false,
}).make({
  init: () => null,
  update: ($) => $.model,
  // While a device is connected (as last reported: a lost link keeps the
  // trace on screen while the stream reopens), stream its frames.
  subscriptions: ({ queries }) => {
    const device = latest(queries.activeDevice, null);
    if (device === null || !device.connected) {
      return [Subscription.make("resetPlot", Stream.fromEffectDrain(Effect.sync(resetLivePlot)))];
    }
    const channelMap = configOf(queries.config)?.channelMap ?? [];
    const channelCount = device.info?.channelCount ?? channelMap.length;
    const target: FrameTarget = {
      path: device.path,
      labels: Array.from({ length: channelCount }, (_, channel) => {
        const variable = channelMap[channel];
        return variable === undefined
          ? `CH${channel}`
          : (device.variables[variable] ?? `CH${channel}`);
      }),
      mapping: Array.from({ length: channelCount }, (_, channel) => channelMap[channel] ?? -1),
      windowSeconds: appOf(queries.app)?.settings.liveView.bufferDurationSeconds ?? 30,
    };
    return [Subscription.make("frames", JSON.stringify(target), () => streamFrames(target))];
  },
  view: (h) => {
    const device = latest(h.queries.activeDevice, null);
    const channelMap = configOf(h.queries.config)?.channelMap ?? [];
    const variables = device?.variables ?? [];
    const channelCount = Math.max(channelMap.length, device?.info?.channelCount ?? 0);
    return sx(h.div, appStyles.screen).children(
      channelCount === 0
        ? sx(h.div, appStyles.plotEmpty).children("Connect a device to stream live channels.")
        : Array.from({ length: channelCount }, (_, channel) => {
            const variable = channelMap[channel];
            const label = variable === undefined ? "Unassigned" : variableName(variables, variable);
            return sx(h.section.key(String(channel)), appStyles.signalRow).children(
              sx(h.div, appStyles.plotViewport).children(
                sx(h.div, appStyles.plotLegend)
                  .style({ color: channelColor(channel) })
                  .children(`${channel + 1}. ${label}`),
                sx(
                  h.canvas
                    .attr("aria-label", `Live channel ${channel + 1}: ${label}`)
                    .onMount(AttachLivePlot({ channel })),
                  appStyles.plotCanvas,
                ),
              ),
            );
          }),
    );
  },
});

export const LivePlots = LivePlotsNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(ActiveDevice.layer, DeviceConfig.layer, RuntimeApp.layer).pipe(
      Layer.provideMerge(RuntimeClientLive),
    ),
  ),
);
