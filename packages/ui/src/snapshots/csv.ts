import { SnapshotRecord } from "@vscope/shared";
import { Schema } from "effect";

import { LoadedSamples, snapshotChannelLabels } from "../snapshotplot.ts";

export const SnapshotCsvEntry = Schema.Struct({
  record: SnapshotRecord,
  samples: LoadedSamples,
});
export type SnapshotCsvEntry = Schema.Schema.Type<typeof SnapshotCsvEntry>;

const TIME_COLUMN = "time_from_trigger_s";
const MAX_FILENAME_BASE_LENGTH = 80;

// Neutralise spreadsheet formula prefixes on text headers, then apply RFC 4180
// quoting when a cell contains commas, quotes or line breaks.
const escapeTextCell = (value: string): string => {
  const safe = /^(?:[\t\r\n]|\s*[=+\-@])/.test(value) ? `'${value}` : value;
  return /[,"\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

const formatNumericCell = (value: number | undefined): string => {
  if (value === undefined || !Number.isFinite(value)) return "";
  return String(value === 0 ? 0 : value);
};

const sampleTimeFromTriggerSeconds = (
  record: SnapshotRecord,
  sample: number,
  sampleCount: number,
): number => {
  const rate = record.sampleRateHz;
  let time: number;
  if (rate !== null && rate > 0) {
    const preTriggerSamples = record.preTriggerSeconds * rate;
    const roundedPreTrigger = Math.round(preTriggerSamples);
    time =
      Math.abs(preTriggerSamples - roundedPreTrigger) < 1e-9
        ? (sample - roundedPreTrigger) / rate
        : sample / rate - record.preTriggerSeconds;
  } else {
    const dt = record.totalDurationSeconds / Math.max(1, sampleCount - 1);
    time = sample * dt - record.preTriggerSeconds;
  }
  return time === 0 ? 0 : time;
};

const channelHeadersForCapture = (
  record: SnapshotRecord,
  capturePrefix: string | null,
): ReadonlyArray<string> => {
  const rawLabels = snapshotChannelLabels(record);
  const counts = new Map<string, number>();
  for (const label of rawLabels) {
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }

  return rawLabels.map((label, channel) => {
    const collides =
      (counts.get(label) ?? 0) > 1 || (capturePrefix === null && label === TIME_COLUMN);
    const channelLabel = collides ? `${label} (CH${channel + 1})` : label;
    return capturePrefix === null ? channelLabel : `${capturePrefix}: ${channelLabel}`;
  });
};

const buildHeaders = (entries: ReadonlyArray<SnapshotCsvEntry>): ReadonlyArray<string> => {
  const labelCounts = new Map<string, number>();
  if (entries.length > 1) {
    for (const { record } of entries) {
      labelCounts.set(record.label, (labelCounts.get(record.label) ?? 0) + 1);
    }
  }

  const used = new Set<string>([TIME_COLUMN]);
  const headers: Array<string> = [TIME_COLUMN];

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry === undefined) continue;
    const prefix =
      entries.length === 1
        ? null
        : (labelCounts.get(entry.record.label) ?? 0) > 1
          ? `${entry.record.label} (#${index + 1})`
          : entry.record.label;

    for (const candidate of channelHeadersForCapture(entry.record, prefix)) {
      let unique = candidate;
      let suffix = 2;
      while (used.has(unique)) {
        unique = `${candidate}_${suffix}`;
        suffix += 1;
      }
      used.add(unique);
      headers.push(unique);
    }
  }

  return headers;
};

// Formats one or more compatible snapshots into a flat RFC 4180 CSV with
// `time_from_trigger_s` as the first column and channels in saved channelMap order.
export const formatSnapshotsCsv = (entries: ReadonlyArray<SnapshotCsvEntry>): string => {
  const anchor = entries[0];
  if (anchor === undefined) return "";

  const headers = buildHeaders(entries);
  const sampleCount = entries.reduce(
    (max, entry) =>
      entry.samples.channels.reduce(
        (channelMax, points) => Math.max(channelMax, points.length),
        max,
      ),
    0,
  );

  const lines: Array<string> = [headers.map(escapeTextCell).join(",")];
  for (let sample = 0; sample < sampleCount; sample += 1) {
    const row: Array<string> = [
      formatNumericCell(sampleTimeFromTriggerSeconds(anchor.record, sample, sampleCount)),
    ];
    for (const entry of entries) {
      for (let channel = 0; channel < entry.record.sample.channelCount; channel += 1) {
        row.push(formatNumericCell(entry.samples.channels[channel]?.[sample]?.value));
      }
    }
    lines.push(row.join(","));
  }

  return `${lines.join("\r\n")}\r\n`;
};

export const snapshotCsvFilename = (records: ReadonlyArray<SnapshotRecord>): string => {
  const first = records[0];
  if (first === undefined) return "snapshot.csv";

  const stripped = first.label.trim().replace(/\.csv$/i, "");
  const sanitized = stripped
    .replace(/[^a-zA-Z0-9._+-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, MAX_FILENAME_BASE_LENGTH)
    .replace(/[.-]+$/g, "");
  const base = sanitized === "" ? "snapshot" : sanitized;

  return records.length > 1 ? `${base}-compare-${records.length}.csv` : `${base}.csv`;
};

export const snapshotCsvFile = (entries: ReadonlyArray<SnapshotCsvEntry>): File =>
  new File(
    [formatSnapshotsCsv(entries)],
    snapshotCsvFilename(entries.map((entry) => entry.record)),
    { type: "text/csv;charset=utf-8" },
  );
