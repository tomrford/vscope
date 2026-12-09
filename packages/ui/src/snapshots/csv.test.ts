import { describe, expect, it } from "@effect/vitest";
import { SnapshotRecord } from "@vscope/shared";
import { Effect } from "effect";
import { HtmlFiles } from "effect/ui/html";

import { snapshot } from "../testFixtures.ts";
import { formatSnapshotsCsv, snapshotCsvFile, snapshotCsvFilename } from "./csv.ts";

const makeRecord = (
  id: string,
  overrides: Partial<SnapshotRecord> & { readonly variables?: ReadonlyArray<string> } = {},
) => {
  const { variables, ...rest } = overrides;
  const base = snapshot(id, variables ? { variables } : {});
  const channelMap = rest.channelMap ?? base.channelMap;
  const sampleCount = rest.sample?.sampleCount ?? 4;
  return SnapshotRecord.make({
    ...base,
    sampleRateHz: 1000,
    totalDurationSeconds: 0.004,
    preTriggerSeconds: 0.002,
    ...rest,
    sample: {
      ...base.sample,
      channelCount: channelMap.length,
      sampleCount,
      byteLength: channelMap.length * sampleCount * 4,
      ...rest.sample,
    },
  });
};

const loaded = (channels: ReadonlyArray<ReadonlyArray<number>>, durationSeconds = 0.004) => ({
  durationSeconds,
  channels: channels.map((values) => values.map((value, time) => ({ time, value }))),
});

describe("snapshot CSV formatting", () => {
  it("writes all pre-trigger and post-trigger samples in saved channelMap order", () => {
    const record = makeRecord("snap-1", {
      channelMap: [2, 0],
      variables: ["bus_v", "unused", "phase_i"],
    });
    const samples = loaded([
      [-1.5, -0.25, 0, 2.5],
      [12, 11.75, 11.5, 11.25],
    ]);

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

  it("prefixes and disambiguates columns across compatible comparison captures", () => {
    const a1 = makeRecord("snap-1", { label: "Run A", preTriggerSeconds: 0.001 });
    const a2 = makeRecord("snap-2", { label: "Run A", preTriggerSeconds: 0.001 });
    const b = makeRecord("snap-3", { label: "Run B, +12V", preTriggerSeconds: 0.001 });

    const csv = formatSnapshotsCsv([
      {
        record: a1,
        samples: loaded(
          [
            [1, 2],
            [3, 4],
          ],
          0.002,
        ),
      },
      {
        record: a2,
        samples: loaded(
          [
            [5, 6],
            [7, 8],
          ],
          0.002,
        ),
      },
      {
        record: b,
        samples: loaded(
          [
            [9, 10],
            [11, 12],
          ],
          0.002,
        ),
      },
    ]);

    expect(csv).toBe(
      [
        'time_from_trigger_s,Run A (#1): voltage,Run A (#1): current,Run A (#2): voltage,Run A (#2): current,"Run B, +12V: voltage","Run B, +12V: current"',
        "-0.001,1,3,5,7,9,11",
        "0,2,4,6,8,10,12",
        "",
      ].join("\r\n"),
    );
  });

  it("escapes unsafe headers, disambiguates duplicate channels, and falls back when sampleRateHz is null", () => {
    const record = makeRecord("snap-edge", {
      sampleRateHz: null,
      totalDurationSeconds: 1,
      preTriggerSeconds: 0.5,
      channelMap: [0, 0, 1, 2, 3, 4],
      variables: ["=sum(A1)", 'temp, "hot"', "time_from_trigger_s", "", "\n+1"],
    });
    const samples = loaded(
      [
        [-1, Number.NaN, 1],
        [2, Number.POSITIVE_INFINITY, 3],
        [4, 5, 6],
        [7, 8, 9],
        [10, 11, 12],
        [13, 14, 15],
      ],
      1,
    );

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

  it.effect("sanitizes CSV filenames and builds File payloads", () =>
    Effect.gen(function* () {
      const special = makeRecord("snap-1", { label: "Motor step: +12V / ch1.csv" });
      const blank = makeRecord("snap-2", { label: " /// ... " });
      const second = makeRecord("snap-3", { label: "Baseline" });

      expect(snapshotCsvFilename([special])).toBe("Motor-step-+12V-ch1.csv");
      expect(snapshotCsvFilename([blank])).toBe("snapshot.csv");
      expect(snapshotCsvFilename([special, second])).toBe("Motor-step-+12V-ch1-compare-2.csv");

      const file = snapshotCsvFile([{ record: special, samples: loaded([[1], [2]], 0.001) }]);
      expect(file.name).toBe("Motor-step-+12V-ch1.csv");
      expect(file.type).toBe("text/csv;charset=utf-8");
      expect(yield* HtmlFiles.readAsText(file)).toBe(
        ["time_from_trigger_s,voltage,current", "-0.002,1,2", ""].join("\r\n"),
      );
    }),
  );
});
