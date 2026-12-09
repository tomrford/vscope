import { SnapshotRecord } from "@vscope/shared";
import { Effect, Option, Schema, Stream } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, Mount, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlFiles } from "effect/ui/html";

import { latest, snapshotIndex } from "../daemon.ts";
import { channelColor } from "../liveplot.ts";
import { SnapshotSamples } from "../queries.ts";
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
import { Brand, Button, ButtonLabel, LinkButton } from "../widgets.ts";
import { SnapshotCsvEntry, snapshotCsvFile } from "./csv.ts";

export const AttachSnapshotPlot = Mount.make(
  "AttachSnapshotPlot",
  { args: { channel: Schema.Int } },
  (canvas: HTMLCanvasElement, { channel }) =>
    Effect.acquireRelease(acquireSnapshotPlot(canvas, channel), releaseSnapshotPlot).pipe(
      Effect.as(Component.noop),
    ),
);

type SamplesResults = Component.KeyedResults<typeof SnapshotSamples>;

export const SnapshotViewerMessage = UiSchema.TaggedEnum({
  IndexChanged: { index: Schema.Array(SnapshotRecord) },
  ClickedExport: {},
});

export const DownloadSnapshotsCsv = Command.make(
  "vscope/DownloadSnapshotsCsv",
  { args: { entries: Schema.Array(SnapshotCsvEntry) } },
  ({ entries }) => HtmlFiles.download(snapshotCsvFile(entries)).pipe(Effect.as(Component.noop)),
);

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

// Combines the live index with records retained in this tab (already downloaded
// before deletion), preserving route order.
const viewedRecords = (
  ids: ReadonlyArray<string>,
  index: ReadonlyArray<SnapshotRecord>,
  retained: ReadonlyArray<SnapshotRecord>,
) =>
  ids.flatMap((id) => {
    const record =
      index.find((entry) => entry.id === id) ?? retained.find((entry) => entry.id === id);
    return record === undefined ? [] : [record];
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

const readyExportEntries = (
  compatible: ReadonlyArray<SnapshotRecord>,
  samples: SamplesResults,
): ReadonlyArray<SnapshotCsvEntry> | null => {
  const entries: Array<SnapshotCsvEntry> = [];
  for (const record of compatible) {
    const result = samplesOf(samples, record);
    if (AsyncResult.isSuccess(result)) {
      entries.push({ record, samples: result.value });
    } else if (!AsyncResult.isFailure(result)) {
      return null;
    }
  }
  return entries.length === 0 ? null : entries;
};

// Keyed without the decoded sample arrays (immutable once loaded): only
// whether each capture has arrived.
const viewKey = (entries: ReadonlyArray<SnapshotViewEntry>): string =>
  JSON.stringify(entries.map(({ samples, ...entry }) => ({ ...entry, loaded: samples !== null })));

// Captures named by `/snapshots?ids=`, drawn on shared axes. Once a capture's
// samples have downloaded into this tab, its metadata is retained so deleting
// it in another tab does not clear the open plots.
export const SnapshotViewer = Html.component({
  name: "SnapshotViewer",
  props: Schema.Struct({ ids: Schema.Array(Schema.String) }),
  model: Schema.Struct({ retained: Schema.Array(SnapshotRecord) }),
  message: SnapshotViewerMessage,
  queries: {
    snapshots: {
      ...snapshotIndex,
      onChange: (result) =>
        AsyncResult.isSuccess(result)
          ? SnapshotViewerMessage.IndexChanged({ index: result.value })
          : undefined,
    },
    samples: {
      queryMany: SnapshotSamples,
      args: ({ model, props, queries }) =>
        viewedRecords(props.ids, latest(queries.snapshots, []), model.retained).map(samplesArgs),
      restore: false,
    },
  },
  restore: false,
}).make({
  init: () => ({ retained: [] }),
  update: {
    IndexChanged: ($, { index }) => {
      const ids = $.props.ids;
      const retained = ids.flatMap((id) => {
        const live = index.find((entry) => entry.id === id);
        if (live !== undefined) return [live];
        const kept = $.model.retained.find((entry) => entry.id === id);
        return kept !== undefined && AsyncResult.isSuccess(samplesOf($.queries.samples, kept))
          ? [kept]
          : [];
      });
      return { retained };
    },
    ClickedExport: ($) => {
      const records = viewedRecords($.props.ids, latest($.queries.snapshots, []), $.model.retained);
      const entries = readyExportEntries(
        partitionByCompatibility(records).compatible,
        $.queries.samples,
      );
      return entries === null ? $.model : $.run(DownloadSnapshotsCsv.make({ entries }));
    },
  },
  subscriptions: ({ model, props, queries }) => {
    const records = viewedRecords(props.ids, latest(queries.snapshots, []), model.retained);
    const entries = viewEntries(partitionByCompatibility(records).compatible, queries.samples);
    return [
      Subscription.make("snapshotView", viewKey(entries), () =>
        Stream.fromEffectDrain(Effect.sync(() => configureSnapshotPlots(entries))),
      ),
    ];
  },
  view: (h, model) => {
    const ids = h.props.ids;
    const indexKnown = Option.isSome(AsyncResult.value(h.queries.snapshots));
    const records = viewedRecords(ids, latest(h.queries.snapshots, []), model.retained);
    const { compatible, incompatible } = partitionByCompatibility(records);
    const exportEntries = readyExportEntries(compatible, h.queries.samples);
    const channelCount = compatible.reduce(
      (max, record) => Math.max(max, record.sample.channelCount),
      0,
    );
    const labels = compatible[0] ? snapshotChannelLabels(compatible[0]) : [];
    const issues = [
      ...(indexKnown
        ? ids
            .filter((id) => !records.some((record) => record.id === id))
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
        compatible.length > 0
          ? Button(h, { small: true })
              .disabled(exportEntries === null)
              .on("click", SnapshotViewerMessage.ClickedExport())
              .children(ButtonLabel(h, "Export CSV"))
          : null,
        LinkButton(h, liveHref(), { small: true, newTab: false }).children("Live scope"),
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
