import type { SnapshotRecord } from "@vscope/shared";
import { Effect, Layer, Option, Schema, Stream } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Mount, Subscription } from "effect/ui";
import { Html } from "effect/ui/html";

import { RuntimeClientLive } from "../client.ts";
import { latest, snapshotIndex } from "../daemon.ts";
import { channelColor } from "../liveplot.ts";
import { SnapshotIndex, SnapshotSamples } from "../queries.ts";
import { liveHref } from "../route.ts";
import {
  acquireSnapshotPlot,
  configureSnapshotPlots,
  partitionByCompatibility,
  releaseSnapshotPlot,
  snapshotChannelLabels,
  type SnapshotViewEntry,
} from "../snapshotplot.ts";
import { appStyles, sx } from "../styles.ts";
import { Brand } from "../widgets.ts";

export const AttachSnapshotPlot = Mount.make(
  "AttachSnapshotPlot",
  { args: { channel: Schema.Int } },
  (canvas: HTMLCanvasElement, { channel }) =>
    Effect.acquireRelease(acquireSnapshotPlot(canvas, channel), releaseSnapshotPlot).pipe(
      Effect.as(Component.noop),
    ),
);

type SamplesResults = Component.KeyedResults<typeof SnapshotSamples>;

// The captures the route names, as the index knows them, in route order.
const viewedRecords = (ids: ReadonlyArray<string>, index: ReadonlyArray<SnapshotRecord>) =>
  ids.flatMap((id) => {
    const record = index.find((entry) => entry.id === id);
    return record === undefined ? [] : [record];
  });

const samplesArgs = (record: SnapshotRecord) => ({
  id: record.id,
  durationSeconds: record.totalDurationSeconds,
  sampleRateHz: record.sampleRateHz,
});

const samplesOf = (samples: SamplesResults, record: SnapshotRecord) =>
  Option.match(samples.get(samplesArgs(record)), {
    onNone: () => AsyncResult.initial(),
    onSome: (entry) => entry.result,
  });

const viewEntries = (
  compatible: ReadonlyArray<SnapshotRecord>,
  samples: SamplesResults,
): ReadonlyArray<SnapshotViewEntry> =>
  compatible.map((record) => {
    const result = samplesOf(samples, record);
    return {
      id: record.id,
      label: record.label,
      durationSeconds: record.totalDurationSeconds,
      triggerTimeSeconds: record.preTriggerSeconds,
      sampleRateHz: record.sampleRateHz,
      channelCount: record.sample.channelCount,
      channelLabels: snapshotChannelLabels(record),
      samples: AsyncResult.isSuccess(result) ? result.value : null,
    };
  });

// A view entry's key leaves out the decoded samples, which never change once
// loaded: only whether each has arrived.
const viewKey = (entries: ReadonlyArray<SnapshotViewEntry>): string =>
  JSON.stringify(entries.map(({ samples, ...entry }) => ({ ...entry, loaded: samples !== null })));

// The captures a `/snapshots?ids=` route names, drawn on shared axes. Only
// captures the index lists are downloaded, with the timing it reports; a
// capture deleted while open leaves the view.
export const SnapshotViewerNoDeps = Html.component({
  name: "SnapshotViewer",
  props: Schema.Struct({ ids: Schema.Array(Schema.String) }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    snapshots: snapshotIndex,
    samples: {
      queryMany: SnapshotSamples,
      args: ({ props, queries }) =>
        viewedRecords(props.ids, latest(queries.snapshots, [])).map(samplesArgs),
      restore: false,
    },
  },
  restore: false,
}).make({
  init: () => null,
  update: ($) => $.model,
  // The plots draw from the snapshotplot store; this keeps it in step with
  // the captures shown and the samples that have arrived.
  subscriptions: ({ props, queries }) => {
    const records = viewedRecords(props.ids, latest(queries.snapshots, []));
    const entries = viewEntries(partitionByCompatibility(records).compatible, queries.samples);
    return [
      Subscription.make("snapshotView", viewKey(entries), () =>
        Stream.fromEffectDrain(Effect.sync(() => configureSnapshotPlots(entries))),
      ),
    ];
  },
  view: (h) => {
    const ids = h.props.ids;
    const indexKnown = Option.isSome(AsyncResult.value(h.queries.snapshots));
    const index = latest(h.queries.snapshots, []);
    const records = viewedRecords(ids, index);
    // A route can name captures the picker would have refused, so the viewer
    // draws only the set that shares the leading capture's axis and labels.
    const { compatible, incompatible } = partitionByCompatibility(records);
    const channelCount = compatible.reduce(
      (max, record) => Math.max(max, record.sample.channelCount),
      0,
    );
    const labels = compatible[0] ? snapshotChannelLabels(compatible[0]) : [];
    const issues = [
      ...(indexKnown
        ? ids
            .filter((id) => !index.some((record) => record.id === id))
            .map((id) => `Unknown snapshot id ${id}`)
        : []),
      ...records.flatMap((record) => {
        const result = samplesOf(h.queries.samples, record);
        return AsyncResult.isFailure(result)
          ? [
              `${record.label}: ${Option.match(AsyncResult.error(result), {
                onNone: () => "sample download failed",
                onSome: (error) => error.reason,
              })}`,
            ]
          : [];
      }),
      ...incompatible.map(
        (record) => `${record.label}: timing or channel labels do not match the first capture`,
      ),
    ];
    const emptyText =
      ids.length === 0
        ? "No snapshots selected. Open one from the Snapshots dialog on the live scope."
        : indexKnown
          ? "Snapshot not found."
          : "Loading snapshot index…";

    return sx(h.div, appStyles.shell).children(
      sx(h.header, appStyles.header).children(
        Brand(h, "snapshot viewer"),
        sx(h.div, appStyles.spacer),
        sx(h.span, appStyles.miniStatus).children(
          compatible.map((record) => record.label).join(" · "),
        ),
        sx(
          h.a.attr("href", liveHref()),
          appStyles.controlShape,
          appStyles.btn,
          appStyles.btnSmall,
          appStyles.linkBtn,
        ).children("Live scope"),
      ),
      sx(h.main, appStyles.body).children(
        sx(h.div, appStyles.screen).children(
          channelCount === 0
            ? sx(h.div, appStyles.plotEmpty).children(emptyText)
            : Array.from({ length: channelCount }, (_, channel) =>
                sx(h.section.key(String(channel)), appStyles.signalRow).children(
                  sx(h.div, appStyles.plotViewport).children(
                    sx(h.div, appStyles.plotLegend)
                      .style({ color: channelColor(channel) })
                      .children(`${channel + 1}. ${labels[channel] ?? `CH${channel + 1}`}`),
                    sx(
                      h.canvas
                        .attr(
                          "aria-label",
                          `Snapshot channel ${channel + 1}: ${labels[channel] ?? ""}`,
                        )
                        .onMount(AttachSnapshotPlot({ channel })),
                      appStyles.plotCanvas,
                    ),
                  ),
                ),
              ),
        ),
        issues.length > 0 ? sx(h.div, appStyles.errorBanner).children(issues.join(" · ")) : null,
        sx(h.p, appStyles.viewerHint).children(
          compatible.length > 1
            ? "Scroll to zoom · drag to pan · double-click to reset · later captures draw dimmed"
            : "Scroll to zoom · drag to pan · double-click to reset",
        ),
      ),
    );
  },
});

export const SnapshotViewer = SnapshotViewerNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(SnapshotIndex.layer, SnapshotSamples.layer).pipe(
      Layer.provide(RuntimeClientLive),
    ),
  ),
);
