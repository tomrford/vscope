import { Effect, Schema, Stream } from "effect";
import { Component, Mount, Subscription } from "effect/ui";
import { Html } from "effect/ui/html";

import { RuntimeClient } from "../client.ts";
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
  configureLivePlot,
  ingestLiveFrame,
  releaseLivePlot,
  resetLivePlot,
  type LivePlotConfig,
} from "../liveplot.ts";
import { followFacet } from "../queries.ts";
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

// Frames go straight from the RPC stream into the plot store; nothing passes
// through the Model. Keyed only by device path so changing labels, channel map
// or buffer window never tears down the stream.
const streamFrames = Stream.unwrap(
  RuntimeClient.pipe(
    Effect.map((rpc) =>
      followFacet(Stream.suspend(() => rpc["device.frames"]())).pipe(
        Stream.tap((frame) => Effect.sync(() => ingestLiveFrame(frame?.values ?? null))),
      ),
    ),
  ),
).pipe(Stream.drain);

export const LivePlots = Html.component({
  name: "LivePlots",
  model: Schema.Null,
  message: Schema.Never,
  queries: { activeDevice, config: deviceConfig, app: runtimeApp },
  restore: false,
}).make({
  init: () => null,
  update: ($) => $.model,
  subscriptions: ({ queries }) => {
    const device = latest(queries.activeDevice, null);
    if (device === null || !device.connected) {
      return [Subscription.make("resetPlot", Stream.fromEffectDrain(Effect.sync(resetLivePlot)))];
    }
    const channelMap = configOf(queries.config)?.channelMap ?? [];
    const channelCount = device.info?.channelCount ?? channelMap.length;
    const plotConfig: LivePlotConfig = {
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
    return [
      Subscription.make("plotConfig", JSON.stringify(plotConfig), () =>
        Stream.fromEffectDrain(Effect.sync(() => configureLivePlot(plotConfig))),
      ),
      Subscription.make("frames", device.path, () => streamFrames),
    ];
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
