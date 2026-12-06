import {
  createLivePlotEngine,
  type LiveHoverPayload,
  type LivePlotEngine,
  type LivePoint,
  type LiveSeries,
  type TimeDomain,
} from "@vscope/liveplot";
import { RuntimeEndpoint, type SnapshotRecord, type Theme } from "@vscope/shared";
import { Effect, Option, Schema } from "effect";

import { channelColor } from "./liveplot.ts";

// The canvases and their shared pan/zoom viewport live outside the UI model,
// mirroring liveplot.ts. Decoded samples are a query result; the viewer's
// subscription pushes the plotted entries, samples included, into this store.

// Decoded samples: one point series per channel. Mutable arrays because the
// plot engine takes `LivePoint[]`; nothing here writes to them after decoding.
export const LoadedSamples = Schema.Struct({
  channels: Schema.mutable(
    Schema.Array(
      Schema.mutable(Schema.Array(Schema.Struct({ time: Schema.Finite, value: Schema.Finite }))),
    ),
  ),
  durationSeconds: Schema.Finite,
});
export type LoadedSamples = Schema.Schema.Type<typeof LoadedSamples>;

export interface SnapshotViewEntry {
  readonly id: string;
  readonly label: string;
  readonly durationSeconds: number;
  readonly triggerTimeSeconds: number;
  readonly sampleRateHz: number | null;
  readonly channelCount: number;
  readonly channelLabels: ReadonlyArray<string>;
  // `null` while the samples load (or failed to).
  readonly samples: LoadedSamples | null;
}

const plots = new Map<number, LivePlotEngine>();
let viewEntries: ReadonlyArray<SnapshotViewEntry> = [];
let viewKey = "";
let viewport: TimeDomain | null = null;
let theme: Exclude<Theme, "system"> = "light";

// Later snapshots in a comparison reuse the channel colour at reduced alpha so
// per-channel identity stays primary and capture identity reads as depth.
const compareAlpha = ["", "8c", "59", "40"] as const;
const compareColor = (channel: number, snapshotIndex: number): string =>
  `${channelColor(channel)}${compareAlpha[Math.min(snapshotIndex, compareAlpha.length - 1)]}`;

const fullDomain = (): TimeDomain => {
  const end = viewEntries.reduce((max, entry) => Math.max(max, entry.durationSeconds), 0);
  return { start: 0, end: end > 0 ? end : 1 };
};

const currentDomain = (): TimeDomain => viewport ?? fullDomain();

const seriesFor = (channel: number): Array<LiveSeries> =>
  viewEntries.flatMap((entry, index) => {
    const points = entry.samples?.channels[channel];
    if (!points || points.length === 0) return [];
    return [
      {
        id: `${entry.id}:${channel}`,
        label: entry.label,
        color: compareColor(channel, index),
        points,
      },
    ];
  });

// The engine emits gesture intents; applying them here (rather than per
// engine) is what keeps the time axis synced across every channel row.
const onDomainChange = (domain: TimeDomain | null): void => {
  viewport = domain;
  render();
};

// Shared x-cursor: hovering one row imposes the same scrub time on the
// others, so every channel reads out at the hovered instant. setScrubTime is
// the hot path; configFor carries the cursor too so re-renders preserve it.
let cursor: { readonly channel: number; readonly time: number } | null = null;

const onHoverFor =
  (channel: number) =>
  (payload: LiveHoverPayload | null): void => {
    cursor = payload ? { channel, time: payload.time } : null;
    for (const [entry, engine] of plots) {
      if (entry !== channel) engine.setScrubTime(payload ? payload.time : null);
    }
  };

const configFor = (channel: number) => {
  const domain = currentDomain();
  return {
    series: seriesFor(channel),
    windowSecs: domain.end - domain.start,
    paused: true,
    loading: viewEntries.some((entry) => entry.samples === null),
    emptyText: viewEntries.length === 0 ? "No snapshots selected" : "No data for this channel",
    theme,
    scrubEnabled: true,
    showGrid: true,
    showFill: false,
    domain,
    domainBounds: fullDomain(),
    onDomainChange,
    scrubTime: cursor !== null && cursor.channel !== channel ? cursor.time : null,
    markerTime: viewEntries[0]?.triggerTimeSeconds ?? null,
    markerLabel: "Trigger",
    onHover: onHoverFor(channel),
  };
};

const render = (): void => {
  for (const [channel, engine] of plots) {
    engine.setConfig(configFor(channel));
  }
};

export const configureSnapshotPlots = (entries: ReadonlyArray<SnapshotViewEntry>): void => {
  const key = entries.map((entry) => entry.id).join(",");
  if (key !== viewKey) {
    viewKey = key;
    viewport = null;
  }
  viewEntries = entries;
  render();
};

export const setSnapshotPlotTheme = (nextTheme: Exclude<Theme, "system">): void => {
  theme = nextTheme;
  render();
};

// --- sample loading -----------------------------------------------------

export class SnapshotSamplesError extends Schema.TaggedError<SnapshotSamplesError>()(
  "SnapshotSamplesError",
  { reason: Schema.String },
) {}

const decodeSamples = (
  buffer: ArrayBuffer,
  channelCount: number,
  sampleCount: number,
  durationSeconds: number,
  sampleRateHz: number | null,
): LoadedSamples => {
  const view = new DataView(buffer);
  const dt =
    sampleRateHz !== null && sampleRateHz > 0
      ? 1 / sampleRateHz
      : durationSeconds / Math.max(1, sampleCount - 1);
  const channels: Array<Array<LivePoint>> = Array.from({ length: channelCount }, () => []);
  for (let sample = 0; sample < sampleCount; sample += 1) {
    const time = sample * dt;
    const base = sample * channelCount * Float32Array.BYTES_PER_ELEMENT;
    for (let channel = 0; channel < channelCount; channel += 1) {
      channels[channel].push({
        time,
        value: view.getFloat32(base + channel * Float32Array.BYTES_PER_ELEMENT, true),
      });
    }
  }
  return { channels, durationSeconds };
};

const headerInt = (response: Response, name: string): number => {
  const value = Number(response.headers.get(name));
  if (!Number.isInteger(value) || value < 0) {
    throw new SnapshotSamplesError({ reason: `Missing or invalid ${name} header.` });
  }
  return value;
};

export const loadSnapshotSamples = Effect.fn("SnapshotSamples.load")(function* (input: {
  readonly id: string;
  readonly durationSeconds: number;
  readonly sampleRateHz: number | null;
}) {
  return yield* Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(
        `${RuntimeEndpoint.snapshots}/${encodeURIComponent(input.id)}/samples`,
        { signal },
      );
      if (!response.ok) {
        throw new SnapshotSamplesError({ reason: `Sample download failed (${response.status}).` });
      }
      const channelCount = headerInt(response, "x-vscope-channel-count");
      const sampleCount = headerInt(response, "x-vscope-sample-count");
      const buffer = await response.arrayBuffer();
      const expected = channelCount * sampleCount * Float32Array.BYTES_PER_ELEMENT;
      if (buffer.byteLength !== expected) {
        throw new SnapshotSamplesError({
          reason: `Expected ${expected} sample bytes, received ${buffer.byteLength}.`,
        });
      }
      return decodeSamples(
        buffer,
        channelCount,
        sampleCount,
        input.durationSeconds,
        input.sampleRateHz,
      );
    },
    catch: (cause) =>
      cause instanceof SnapshotSamplesError
        ? cause
        : new SnapshotSamplesError({
            reason: cause instanceof Error ? cause.message : String(cause),
          }),
  });
});

// --- channel labels -----------------------------------------------------

const SnapshotVariableNames = Schema.Array(Schema.String);

const metadataVariables = (record: SnapshotRecord): ReadonlyArray<string> => {
  const decoded = Schema.decodeUnknownOption(SnapshotVariableNames)(record.metadata["variables"]);
  return Option.getOrElse(decoded, () => []);
};

export const snapshotChannelLabels = (record: SnapshotRecord): ReadonlyArray<string> => {
  const variables = metadataVariables(record);
  return Array.from({ length: record.sample.channelCount }, (_, channel) => {
    const variable = record.channelMap[channel];
    const label = variable === undefined ? "" : (variables[variable] ?? "");
    return label || `CH${channel + 1}`;
  });
};

export const snapshotsCompatible = (left: SnapshotRecord, right: SnapshotRecord): boolean => {
  if (
    left.sample.format !== right.sample.format ||
    left.sample.channelCount !== right.sample.channelCount ||
    left.sample.sampleCount !== right.sample.sampleCount ||
    left.sampleRateHz !== right.sampleRateHz ||
    left.totalDurationSeconds !== right.totalDurationSeconds ||
    left.preTriggerSeconds !== right.preTriggerSeconds
  ) {
    return false;
  }

  const leftLabels = snapshotChannelLabels(left);
  const rightLabels = snapshotChannelLabels(right);
  return (
    leftLabels.length === rightLabels.length &&
    leftLabels.every((label, index) => label === rightLabels[index])
  );
};

// A comparison shares one time axis, one set of channel labels and one trigger
// marker, all taken from the leading capture. Snapshot routes are raw input, so
// the set is filtered here as well as in the picker.
export const partitionByCompatibility = (
  records: ReadonlyArray<SnapshotRecord>,
): {
  readonly compatible: ReadonlyArray<SnapshotRecord>;
  readonly incompatible: ReadonlyArray<SnapshotRecord>;
} => {
  const anchor = records[0];
  if (!anchor) return { compatible: [], incompatible: [] };

  const compatible: Array<SnapshotRecord> = [];
  const incompatible: Array<SnapshotRecord> = [];
  for (const record of records) {
    if (snapshotsCompatible(anchor, record)) {
      compatible.push(record);
    } else {
      incompatible.push(record);
    }
  }
  return { compatible, incompatible };
};

// --- mount ----------------------------------------------------------------

export const acquireSnapshotPlot = (
  element: Element,
  channel: number,
): Effect.Effect<{ readonly channel: number; readonly engine: LivePlotEngine } | null> =>
  Effect.sync(() => {
    if (!(element instanceof HTMLCanvasElement)) return null;
    const container = element.parentElement;
    if (!(container instanceof HTMLElement)) return null;

    const engine = createLivePlotEngine(element, container, configFor(channel));
    plots.set(channel, engine);
    return { channel, engine };
  });

export const releaseSnapshotPlot = (
  mounted: { readonly channel: number; readonly engine: LivePlotEngine } | null,
): Effect.Effect<void> =>
  Effect.sync(() => {
    if (!mounted) return;
    mounted.engine.destroy();
    if (plots.get(mounted.channel) === mounted.engine) plots.delete(mounted.channel);
  });
