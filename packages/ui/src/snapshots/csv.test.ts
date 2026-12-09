import { describe, expect, it } from "@effect/vitest";
import { PersistentId, SnapshotRecord, Timestamp } from "@vscope/shared";
import { Effect } from "effect";
import { HtmlFiles } from "effect/ui/html";

import { formatSnapshotsCsv, snapshotCsvFile, snapshotCsvFilename } from "./csv.ts";

const makeRecord = (
  id: string,
  options: {
    readonly label?: string;
    readonly channelCount?: number;
    readonly sampleCount?: number;
    readonly sampleRateHz?: number | null;
    readonly totalDurationSeconds?: number;
    readonly preTriggerSeconds?: number;
    readonly channelMap?: ReadonlyArray<number>;
    readonly variables?: ReadonlyArray<string>;
  } = {},
) => {
  const channelMap = options.channelMap ?? [0, 1];
  const channelCount = options.channelCount ?? channelMap.length;
  const sampleCount = options.sampleCount ?? 4;
  return SnapshotRecord.make({
    id: PersistentId.make(id),
    label: options.label ?? id,
    device: { name: "test-device" },
    sample: {
      format: "f32le-interleaved-v1",
      channelCount,
      sampleCount,
      byteLength: channelCount * sampleCount * 4,
      stored: true,
    },
    sampleRateHz: options.sampleRateHz === undefined ? 1000 : options.sampleRateHz,
    totalDurationSeconds: options.totalDurationSeconds ?? 0.004,
    preTriggerSeconds: options.preTriggerSeconds ?? 0.002,
    channelMap,
    trigger: { threshold: 0.5, channel: 0, mode: "rising" },
    rtValues: [],
    metadata: { variables: options.variables ?? ["bus_v", "phase_i"] },
    favorite: false,
    createdAt: Timestamp.make("2026-12-09T10:00:00.000Z"),
    updatedAt: Timestamp.make("2026-12-09T10:00:00.000Z"),
  });
};

describe("snapshot CSV formatting", () => {
  it("writes all pre-trigger and post-trigger samples in saved channelMap order", () => {
    const record = makeRecord("snap-1", {
      channelMap: [2, 0],
      variables: ["bus_v", "unused", "phase_i"],
      sampleRateHz: 1000,
      totalDurationSeconds: 0.004,
      preTriggerSeconds: 0.002,
    });
    const samples = {
      durationSeconds: 0.004,
      channels: [
        [
          { time: 0, value: -1.5 },
          { time: 0.001, value: -0.25 },
          { time: 0.002, value: 0 },
          { time: 0.003, value: 2.5 },
        ],
        [
          { time: 0, value: 12 },
          { time: 0.001, value: 11.75 },
          { time: 0.002, value: 11.5 },
          { time: 0.003, value: 11.25 },
        ],
      ],
    };

    expect(formatSnapshotsCsv([{ record, samples }])).toBe(
      [
        "time_from_trigger_s,phase_i,bus_v",
        "-0.002,-1.5,12",
        "-0.001,-0.25,11.75",
        "0,0,11.5",
        "0.001,2.5,11.25",
        "",
      ].join("\r\n"),
    );
  });

  it("prefixes and disambiguates columns when exporting multiple compatible snapshots", () => {
    const first = makeRecord("snap-1", {
      label: "Run A",
      sampleCount: 2,
      preTriggerSeconds: 0.001,
    });
    const second = makeRecord("snap-2", {
      label: "Run A",
      sampleCount: 2,
      preTriggerSeconds: 0.001,
    });
    const third = makeRecord("snap-3", {
      label: "Run B, +12V",
      sampleCount: 2,
      preTriggerSeconds: 0.001,
    });

    const csv = formatSnapshotsCsv([
      {
        record: first,
        samples: {
          durationSeconds: 0.002,
          channels: [
            [
              { time: 0, value: 1 },
              { time: 0.001, value: 2 },
            ],
            [
              { time: 0, value: 3 },
              { time: 0.001, value: 4 },
            ],
          ],
        },
      },
      {
        record: second,
        samples: {
          durationSeconds: 0.002,
          channels: [
            [
              { time: 0, value: 5 },
              { time: 0.001, value: 6 },
            ],
            [
              { time: 0, value: 7 },
              { time: 0.001, value: 8 },
            ],
          ],
        },
      },
      {
        record: third,
        samples: {
          durationSeconds: 0.002,
          channels: [
            [
              { time: 0, value: 9 },
              { time: 0.001, value: 10 },
            ],
            [
              { time: 0, value: 11 },
              { time: 0.001, value: 12 },
            ],
          ],
        },
      },
    ]);

    expect(csv).toBe(
      [
        'time_from_trigger_s,Run A (#1): bus_v,Run A (#1): phase_i,Run A (#2): bus_v,Run A (#2): phase_i,"Run B, +12V: bus_v","Run B, +12V: phase_i"',
        "-0.001,1,3,5,7,9,11",
        "0,2,4,6,8,10,12",
        "",
      ].join("\r\n"),
    );
  });

  it("escapes unsafe headers, disambiguates duplicate channels, and falls back when sampleRateHz is null", () => {
    const record = makeRecord("snap-edge", {
      sampleCount: 3,
      sampleRateHz: null,
      totalDurationSeconds: 1,
      preTriggerSeconds: 0.5,
      channelMap: [0, 0, 1, 2, 3, 4],
      variables: ["=sum(A1)", 'temp, "hot"', "time_from_trigger_s", "", "\n+1"],
    });
    const samples = {
      durationSeconds: 1,
      channels: [
        [
          { time: 0, value: -1 },
          { time: 0.5, value: Number.NaN },
          { time: 1, value: 1 },
        ],
        [
          { time: 0, value: 2 },
          { time: 0.5, value: Number.POSITIVE_INFINITY },
          { time: 1, value: 3 },
        ],
        [
          { time: 0, value: 4 },
          { time: 0.5, value: 5 },
          { time: 1, value: 6 },
        ],
        [
          { time: 0, value: 7 },
          { time: 0.5, value: 8 },
          { time: 1, value: 9 },
        ],
        [
          { time: 0, value: 10 },
          { time: 0.5, value: 11 },
          { time: 1, value: 12 },
        ],
        [
          { time: 0, value: 13 },
          { time: 0.5, value: 14 },
          { time: 1, value: 15 },
        ],
      ],
    };

    expect(formatSnapshotsCsv([{ record, samples }])).toBe(
      [
        `time_from_trigger_s,'=sum(A1) (CH1),'=sum(A1) (CH2),"temp, ""hot""",time_from_trigger_s (CH4),CH5,"'\n+1"`,
        "-0.5,-1,2,4,7,10,13",
        "0,,,5,8,11,14",
        "0.5,1,3,6,9,12,15",
        "",
      ].join("\r\n"),
    );
  });

  it.effect("builds sanitized CSV filenames and File payloads", () =>
    Effect.gen(function* () {
      const special = makeRecord("snap-1", { label: "Motor step: +12V / ch1.csv" });
      const blank = makeRecord("snap-2", { label: " /// ... " });
      const second = makeRecord("snap-3", { label: "Baseline" });

      expect(snapshotCsvFilename([special])).toBe("Motor-step-+12V-ch1.csv");
      expect(snapshotCsvFilename([blank])).toBe("snapshot.csv");
      expect(snapshotCsvFilename([special, second])).toBe("Motor-step-+12V-ch1-compare-2.csv");

      const file = snapshotCsvFile([
        {
          record: special,
          samples: {
            durationSeconds: 0.001,
            channels: [[{ time: 0, value: 1 }], [{ time: 0, value: 2 }]],
          },
        },
      ]);
      expect(file.name).toBe("Motor-step-+12V-ch1.csv");
      expect(file.type).toBe("text/csv;charset=utf-8");
      expect(yield* HtmlFiles.readAsText(file)).toBe(
        ["time_from_trigger_s,bus_v,phase_i", "-0.002,1,2", ""].join("\r\n"),
      );
    }),
  );
});
