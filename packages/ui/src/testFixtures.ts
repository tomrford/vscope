// Shared values for the component tests. Not imported by the app.
import {
  DEFAULT_SETTINGS,
  PersistentId,
  RuntimeActiveDevice,
  RuntimeAppDto,
  RuntimeControlStatus,
  RuntimeDeviceConfigPayload,
  RuntimeDeviceInfo,
  RuntimeSetTimingRequest,
  RuntimeSetTriggerRequest,
  SnapshotRecord,
  Timestamp,
  noRecovery,
  type RuntimeActivityEntryDto,
  type RuntimeDeviceState,
  type Settings,
} from "@vscope/shared";

export const runtimeApp = (
  options: {
    readonly settings?: Settings;
    readonly activity?: ReadonlyArray<RuntimeActivityEntryDto>;
  } = {},
) =>
  RuntimeAppDto.make({
    bootedAt: "2026-07-12T00:00:00.000Z",
    updatedAt: "2026-07-12T00:00:00.000Z",
    status: "ready",
    settings: options.settings ?? DEFAULT_SETTINGS,
    settingsRecovery: noRecovery,
    activity: options.activity ?? [],
    logs: [],
  });

export const device = (
  connected: boolean,
  options: { readonly path?: string; readonly rtCount?: number } = {},
) =>
  RuntimeActiveDevice.make({
    path: options.path ?? "/dev/tty.test",
    deviceName: "test-device",
    connected,
    info: RuntimeDeviceInfo.make({
      channelCount: 2,
      bufferSize: 1000,
      isrKHz: 10,
      variableCount: 3,
      rtCount: options.rtCount ?? 2,
      nameLength: 16,
      endianness: 0,
      deviceName: "test-device",
    }),
    variables: ["a", "b", "c"],
    rtLabels: [],
    error: null,
  });

export const status = (state: RuntimeDeviceState, snapshotValid = false) =>
  RuntimeControlStatus.make({ state, snapshotValid });

export const config = (
  options: {
    readonly rtValues?: ReadonlyArray<readonly [number, number]>;
    readonly channelMap?: ReadonlyArray<number>;
  } = {},
) =>
  RuntimeDeviceConfigPayload.make({
    timing: RuntimeSetTimingRequest.make({ totalDurationSeconds: 2.5, preTriggerSeconds: 0.5 }),
    trigger: RuntimeSetTriggerRequest.make({ channel: 1, threshold: 1.25, mode: "rising" }),
    channelMap: options.channelMap ?? [0, 1],
    rtValues: options.rtValues ?? [
      [0, 1],
      [1, 2],
    ],
  });

export const snapshot = (
  id: string,
  options: {
    readonly totalDurationSeconds?: number;
    readonly variables?: ReadonlyArray<string>;
    readonly favorite?: boolean;
  } = {},
) =>
  SnapshotRecord.make({
    id: PersistentId.make(id),
    label: id,
    device: { name: "test-device" },
    sample: {
      format: "f32le-interleaved-v1",
      channelCount: 2,
      sampleCount: 1000,
      byteLength: 8000,
      stored: true,
    },
    sampleRateHz: 10_000,
    totalDurationSeconds: options.totalDurationSeconds ?? 0.1,
    preTriggerSeconds: 0.025,
    channelMap: [0, 1],
    trigger: { threshold: 0.5, channel: 0, mode: "rising" },
    rtValues: [],
    metadata: { variables: options.variables ?? ["voltage", "current"] },
    favorite: options.favorite ?? false,
    createdAt: Timestamp.make("2026-07-12T00:00:00.000Z"),
    updatedAt: Timestamp.make("2026-07-12T00:00:00.000Z"),
  });
