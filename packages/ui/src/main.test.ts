import {
  DEFAULT_SETTINGS,
  PersistentId,
  RuntimeActiveDevice,
  RuntimeControlStatus,
  RuntimeDeviceConfigPayload,
  RuntimeFramePayload,
  RuntimePortInfo,
  RuntimeAppDto,
  RuntimeSetTimingRequest,
  RuntimeSetTriggerRequest,
  SnapshotRecord,
  Timestamp,
  noRecovery,
} from "@vscope/shared";
import { describe, expect, it } from "@effect/vitest";
import { Option } from "effect";
import * as Url from "foldkit/url";

import { Message, init, resolvedTheme, update } from "./model.ts";

const testUrl = Option.getOrThrow(Url.fromString("http://127.0.0.1:5173/"));

const activeDevice = (connected: boolean) =>
  RuntimeActiveDevice.make({
    path: "/dev/tty.test",
    deviceName: "test-device",
    connected,
    info: null,
    variables: ["a", "b", "c"],
    rtLabels: [],
    error: null,
  });

const comparisonSnapshot = (
  id: string,
  options: {
    readonly totalDurationSeconds?: number;
    readonly variables?: ReadonlyArray<string>;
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
    favorite: false,
    createdAt: Timestamp.make("2026-07-12T00:00:00.000Z"),
    updatedAt: Timestamp.make("2026-07-12T00:00:00.000Z"),
  });

describe("@vscope/ui model", () => {
  it("starts offline and scans ports without marking the UI busy", () => {
    const init_ = init(testUrl);

    expect(init_.model.linkUp).toBe(false);
    expect(init_.model.busy).toBeNull();
    expect(init_.model.ports).toHaveLength(0);
    expect((init_.commands ?? []).map((command) => command.name)).toEqual(["RefreshPorts"]);
  });

  it("keeps recorded failures in Activity and surfaces client-side command failures", () => {
    const init_ = init(testUrl);
    const app = RuntimeAppDto.make({
      bootedAt: "2026-07-12T00:00:00.000Z",
      updatedAt: "2026-07-12T00:00:01.000Z",
      status: "degraded",
      settings: DEFAULT_SETTINGS,
      settingsRecovery: noRecovery,
      activity: [
        {
          id: "activity:1",
          level: "error",
          message: "devices/connect: timed out",
          createdAt: "2026-07-12T00:00:01.000Z",
        },
      ],
      logs: [],
    });
    const withActivity = update(init_.model, Message.AppChanged({ app }));
    const opened = update(withActivity.model, Message.MenuToggled({ menu: "activity" }));
    const clearing = update(opened.model, Message.ActivityClearRequested());
    const recordedFailure = update(clearing.model, Message.RuntimeCommandFailed({ message: null }));
    const clientFailure = update(
      clearing.model,
      Message.RuntimeCommandFailed({ message: "activity clear request timed out" }),
    );

    expect(opened.model.openMenu).toBe("activity");
    expect(opened.model.app?.activity).toHaveLength(1);
    expect(clearing.model.busy).toBe("clearActivity");
    expect((clearing.commands ?? []).map((command) => command.name)).toEqual(["ClearActivity"]);
    expect(recordedFailure.model.busy).toBeNull();
    expect(recordedFailure.model.error).toBeNull();
    expect(clientFailure.model.busy).toBeNull();
    expect(clientFailure.model.error).toBe("activity clear request timed out");
  });

  it("folds facet values independently and keeps stale data on link loss", () => {
    const init_ = init(testUrl);
    const port = RuntimePortInfo.make({ path: "/dev/tty.test" });
    const refreshing = update(init_.model, Message.RefreshPortsRequested());
    const backgroundFailed = update(
      refreshing.model,
      Message.PortsRescanFailed({ message: "background scan failed" }),
    );
    const withPorts = update(backgroundFailed.model, Message.PortsLoaded({ ports: [port] }));
    const withStatus = update(
      withPorts.model,
      Message.DeviceStatusReceived({
        status: RuntimeControlStatus.make({ state: "running", snapshotValid: false }),
      }),
    );
    const offline = update(withStatus.model, Message.RuntimeLinkDown());

    expect(withPorts.model.selectedPort).toBe("");
    expect(backgroundFailed.model.busy).toBe("refresh");
    expect(backgroundFailed.model.error).toBeNull();
    expect(withPorts.model.busy).toBeNull();
    expect(withStatus.model.status?.state).toBe("running");
    expect(withStatus.model.linkUp).toBe(true);
    expect(offline.model.linkUp).toBe(false);
    expect(offline.model.status?.state).toBe("running");
    expect(offline.model.ports).toEqual([port]);
  });

  it("selects the last successful path and switches a connected device on selection", () => {
    const init_ = init(testUrl);
    const remembered = RuntimeAppDto.make({
      bootedAt: "2026-07-12T00:00:00.000Z",
      updatedAt: "2026-07-12T00:00:00.000Z",
      status: "ready",
      settings: { ...DEFAULT_SETTINGS, lastDevicePath: "/dev/tty.remembered" },
      settingsRecovery: noRecovery,
      activity: [],
      logs: [],
    });
    const withRemembered = update(init_.model, Message.AppChanged({ app: remembered }));
    const connecting = update(withRemembered.model, Message.ConnectRequested());
    const connected = update(
      connecting.model,
      Message.ActiveDeviceChanged({ device: activeDevice(true) }),
    );
    const switching = update(
      connected.model,
      Message.SelectedPortChanged({ path: "/dev/tty.second" }),
    );

    expect(withRemembered.model.selectedPort).toBe("/dev/tty.remembered");
    expect((connecting.commands ?? []).map((command) => command.name)).toEqual(["ConnectDevice"]);
    expect(switching.model.selectedPort).toBe("/dev/tty.second");
    expect(switching.model.busy).toBe("connect");
    expect((switching.commands ?? []).map((command) => command.name)).toEqual(["ConnectDevice"]);
  });

  it("rescans ports and clears status when a connected device disappears", () => {
    const init_ = init(testUrl);
    const connected = update(
      init_.model,
      Message.ActiveDeviceChanged({ device: activeDevice(true) }),
    );
    const running = update(
      connected.model,
      Message.DeviceStatusReceived({
        status: RuntimeControlStatus.make({ state: "running", snapshotValid: false }),
      }),
    );
    const named = update(running.model, Message.SnapshotLabelChanged({ value: "capture" }));
    const capturing = update(named.model, Message.SaveSnapshotRequested());
    const disconnected = update(
      capturing.model,
      Message.ActiveDeviceChanged({ device: activeDevice(false) }),
    );
    const rescanned = update(disconnected.model, Message.PortsRescanned({ ports: [] }));
    const failedRescan = update(
      disconnected.model,
      Message.PortsRescanFailed({ message: "port scan failed" }),
    );

    expect(disconnected.model.activeDevice?.connected).toBe(false);
    expect(disconnected.model.status).toBeNull();
    expect((disconnected.commands ?? []).map((command) => command.name)).toEqual(["RefreshPorts"]);
    expect(rescanned.model.busy).toBe("saveSnapshot");
    expect(failedRescan.model.busy).toBe("saveSnapshot");
    expect(failedRescan.model.error).toBeNull();
  });

  it("reseeds drafts only when the device config facet changes", () => {
    const init_ = init(testUrl);
    const editing = update(init_.model, Message.TimingTotalChanged({ value: "edited" }));
    const config = RuntimeDeviceConfigPayload.make({
      timing: RuntimeSetTimingRequest.make({
        totalDurationSeconds: 2.5,
        preTriggerSeconds: 0.5,
      }),
      trigger: RuntimeSetTriggerRequest.make({
        channel: 3,
        threshold: 1.25,
        mode: "rising",
      }),
      channelMap: [0, 2],
      rtValues: [
        [0, 1],
        [1, 2],
      ],
    });
    const configured = update(editing.model, Message.DeviceConfigChanged({ config }));

    expect(configured.model.timingTotalSecondsDraft).toBe("2.5");
    expect(configured.model.timingPreTriggerSecondsDraft).toBe("0.5");
    expect(configured.model.triggerChannelDraft).toBe("3");
    expect(configured.model.triggerThresholdDraft).toBe("1.25");
    expect(configured.model.triggerModeDraft).toBe("rising");
    expect(configured.model.channelMapDraft).toEqual(["0", "2"]);
    expect(configured.model.rtValueDrafts).toEqual(["1", "2"]);
  });

  it("creates batched commands for changed channel mappings", () => {
    const init_ = init(testUrl);
    const connected = update(
      init_.model,
      Message.ActiveDeviceChanged({ device: activeDevice(true) }),
    );
    const config = RuntimeDeviceConfigPayload.make({
      timing: null,
      trigger: null,
      channelMap: [0, 1],
      rtValues: [
        [0, 1],
        [1, 2],
      ],
    });
    const configured = update(connected.model, Message.DeviceConfigChanged({ config }));
    const mapEdited = update(
      configured.model,
      Message.ChannelMapChanged({ channel: 1, value: "2" }),
    );
    const mapSaving = update(mapEdited.model, Message.SetChannelMapRequested());

    expect(mapSaving.model.busy).toBe("setChannelMap");
    expect((mapSaving.commands ?? []).map((command) => command.name)).toEqual(["SetChannelMap"]);
  });

  it("writes RT values individually on commit, skipping unchanged and blank fields", () => {
    const init_ = init(testUrl);
    const connected = update(
      init_.model,
      Message.ActiveDeviceChanged({ device: activeDevice(true) }),
    );
    const config = RuntimeDeviceConfigPayload.make({
      timing: null,
      trigger: null,
      channelMap: [0],
      rtValues: [
        [0, 1],
        [1, 2],
      ],
    });
    const configured = update(connected.model, Message.DeviceConfigChanged({ config }));
    const edited = update(configured.model, Message.RtValueChanged({ index: 1, value: "2.50" }));
    const committed = update(edited.model, Message.RtValueCommitted({ index: 1, value: "2.50" }));
    const unchanged = update(configured.model, Message.RtValueCommitted({ index: 0, value: "1" }));
    const blank = update(configured.model, Message.RtValueCommitted({ index: 0, value: "  " }));
    const invalid = update(configured.model, Message.RtValueCommitted({ index: 0, value: "abc" }));

    expect(committed.model.busy).toBeNull();
    expect(committed.model.rtValueDrafts).toEqual(["1", "2.5"]);
    expect((committed.commands ?? []).map((command) => command.name)).toEqual(["WriteRtValue"]);
    expect(unchanged.model.rtValueDrafts).toEqual(["1", "2"]);
    expect(unchanged.commands ?? []).toHaveLength(0);
    expect(blank.model.rtValueDrafts).toEqual(["1", "2"]);
    expect(blank.commands ?? []).toHaveLength(0);
    expect(invalid.model.error).toBe("RT 1 must be a number.");
    expect(invalid.commands ?? []).toHaveLength(0);
  });

  it("keeps dirty RT drafts when a config emission reseeds the rest", () => {
    const init_ = init(testUrl);
    const connected = update(
      init_.model,
      Message.ActiveDeviceChanged({ device: activeDevice(true) }),
    );
    const config = RuntimeDeviceConfigPayload.make({
      timing: null,
      trigger: null,
      channelMap: [0],
      rtValues: [
        [0, 1],
        [1, 2],
      ],
    });
    const configured = update(connected.model, Message.DeviceConfigChanged({ config }));
    const editing = update(configured.model, Message.RtValueChanged({ index: 1, value: "9" }));
    const echo = RuntimeDeviceConfigPayload.make({
      timing: null,
      trigger: null,
      channelMap: [0],
      rtValues: [
        [0, 5],
        [1, 2],
      ],
    });
    const reseeded = update(editing.model, Message.DeviceConfigChanged({ config: echo }));

    expect(reseeded.model.rtValueDrafts).toEqual(["5", "9"]);
  });

  it("retains the latest throttled live frame for channel readouts", () => {
    const init_ = init(testUrl);
    const frame = RuntimeFramePayload.make({ values: [1.25, -0.5] });
    const withFrame = update(init_.model, Message.FrameReceived({ frame }));

    expect(withFrame.model.frame).toEqual(frame);
    expect(withFrame.model.linkUp).toBe(false);
    expect(withFrame.commands ?? []).toHaveLength(0);
  });

  it("rejects blank numeric drafts before creating runtime commands", () => {
    const init_ = init(testUrl);
    const invalidTiming = update(init_.model, Message.SetTimingRequested());
    const withChannel = update(init_.model, Message.TriggerChannelChanged({ value: "0" }));
    const thresholdCleared = update(
      withChannel.model,
      Message.TriggerThresholdChanged({ value: "   " }),
    );
    const invalidTrigger = update(thresholdCleared.model, Message.SetTriggerRequested());

    expect(invalidTiming.model.error).toBe("Total duration must be a positive number.");
    expect(invalidTiming.commands ?? []).toHaveLength(0);
    expect(invalidTrigger.model.error).toBe("Trigger threshold must be a number.");
    expect(invalidTrigger.commands ?? []).toHaveLength(0);
  });

  it("validates and applies the complete settings draft through one RPC command", () => {
    const init_ = init(testUrl);
    const app = RuntimeAppDto.make({
      bootedAt: "2026-07-12T00:00:00.000Z",
      updatedAt: "2026-07-12T00:00:00.000Z",
      status: "ready",
      settings: DEFAULT_SETTINGS,
      settingsRecovery: noRecovery,
      activity: [],
      logs: [],
    });
    const withApp = update(init_.model, Message.AppChanged({ app }));
    const opened = update(withApp.model, Message.MenuToggled({ menu: "settings" }));
    const dark = update(opened.model, Message.SettingsThemeChanged({ theme: "dark" }));
    const invalidDraft = update(
      dark.model,
      Message.SettingsTextChanged({ field: "port", value: "70000" }),
    );
    const invalid = update(invalidDraft.model, Message.SettingsApplyRequested());
    const validDraft = update(
      invalidDraft.model,
      Message.SettingsTextChanged({ field: "port", value: "6000" }),
    );
    const saving = update(validDraft.model, Message.SettingsApplyRequested());

    expect(opened.model.settingsDraft.port).toBe("5174");
    expect(invalid.model.error).toBe("Network port must be between 1 and 65535.");
    expect(invalid.commands ?? []).toHaveLength(0);
    expect(saving.model.busy).toBe("saveSettings");
    expect(saving.model.openMenu).toBeNull();
    expect((saving.commands ?? []).map((command) => command.name)).toEqual(["PatchSettings"]);
  });

  it("resolves system theme changes while explicit preferences stay fixed", () => {
    const init_ = init(testUrl);
    const systemDark = update(init_.model, Message.SystemThemeChanged({ dark: true }));
    const app = RuntimeAppDto.make({
      bootedAt: "2026-07-12T00:00:00.000Z",
      updatedAt: "2026-07-12T00:00:00.000Z",
      status: "ready",
      settings: { ...DEFAULT_SETTINGS, theme: "light" },
      settingsRecovery: noRecovery,
      activity: [],
      logs: [],
    });
    const explicitLight = update(systemDark.model, Message.AppChanged({ app }));

    expect(resolvedTheme(init_.model)).toBe("light");
    expect(resolvedTheme(systemDark.model)).toBe("dark");
    expect(resolvedTheme(explicitLight.model)).toBe("light");
  });

  it("starts sample downloads when the viewer route and records are both known", () => {
    const viewerUrl = Option.getOrThrow(
      Url.fromString("http://127.0.0.1:5173/snapshots?ids=snap-1,snap-2"),
    );
    const init_ = init(viewerUrl);
    expect(init_.model.route._tag).toBe("SnapshotsRoute");

    const snapshot = SnapshotRecord.make({
      id: PersistentId.make("snap-1"),
      label: "capture",
      device: { name: "test-device" },
      sample: {
        format: "f32le-interleaved-v1",
        channelCount: 2,
        sampleCount: 4,
        byteLength: 32,
        stored: true,
      },
      sampleRateHz: 1000,
      totalDurationSeconds: 0.004,
      preTriggerSeconds: 0,
      channelMap: [0, 1],
      trigger: { threshold: 0, channel: 0, mode: "rising" },
      rtValues: [],
      metadata: { variables: ["a", "b"] },
      favorite: false,
      createdAt: Timestamp.make("2026-07-12T00:00:00.000Z"),
      updatedAt: Timestamp.make("2026-07-12T00:00:00.000Z"),
    });
    const loading = update(init_.model, Message.SnapshotsChanged({ snapshots: [snapshot] }));

    expect((loading.commands ?? []).map((command) => command.name)).toEqual([
      "LoadSnapshotSamples",
    ]);
    expect(loading.model.snapshotLoads["snap-1"]?.status).toBe("loading");
    expect(loading.model.snapshotLoads["snap-2"]).toBeUndefined();

    const loaded = update(loading.model, Message.SnapshotSamplesLoaded({ id: "snap-1" }));
    const again = update(loaded.model, Message.SnapshotsChanged({ snapshots: [snapshot] }));
    const afterDeletion = update(loaded.model, Message.SnapshotsChanged({ snapshots: [] }));
    expect(loaded.model.snapshotLoads["snap-1"]?.status).toBe("loaded");
    expect(again.commands ?? []).toHaveLength(0);
    expect(again.model.snapshotLoads["snap-1"]?.status).toBe("loaded");
    expect(afterDeletion.model.snapshots).toEqual([snapshot]);
    expect(afterDeletion.commands ?? []).toHaveLength(0);
  });

  it("requires a snapshot name before starting a save", () => {
    const init_ = init(testUrl);
    const blank = update(init_.model, Message.SaveSnapshotRequested());
    const named = update(init_.model, Message.SnapshotLabelChanged({ value: "capture" }));
    const saving = update(named.model, Message.SaveSnapshotRequested());

    expect(blank.model.error).toBe("Enter a snapshot name.");
    expect(blank.commands ?? []).toHaveLength(0);
    expect(saving.model.busy).toBe("saveSnapshot");
    expect((saving.commands ?? []).map((command) => command.name)).toEqual(["SaveSnapshot"]);
  });

  it("allows only snapshots with matching timing and channel labels into a comparison", () => {
    const init_ = init(testUrl);
    const first = comparisonSnapshot("first");
    const compatible = comparisonSnapshot("compatible");
    const wrongTiming = comparisonSnapshot("wrong-timing", { totalDurationSeconds: 0.2 });
    const wrongChannels = comparisonSnapshot("wrong-channels", {
      variables: ["voltage", "temperature"],
    });
    const withSnapshots = update(
      init_.model,
      Message.SnapshotsChanged({ snapshots: [first, compatible, wrongTiming, wrongChannels] }),
    );
    const selectedFirst = update(
      withSnapshots.model,
      Message.SnapshotCompareToggled({ id: first.id }),
    );
    const selectedPair = update(
      selectedFirst.model,
      Message.SnapshotCompareToggled({ id: compatible.id }),
    );
    const timingRejected = update(
      selectedPair.model,
      Message.SnapshotCompareToggled({ id: wrongTiming.id }),
    );
    const channelsRejected = update(
      selectedPair.model,
      Message.SnapshotCompareToggled({ id: wrongChannels.id }),
    );

    expect(selectedPair.model.compareSelection).toEqual([first.id, compatible.id]);
    expect(timingRejected.model.compareSelection).toEqual(selectedPair.model.compareSelection);
    expect(channelsRejected.model.compareSelection).toEqual(selectedPair.model.compareSelection);
  });

  it("confirms deletion and toggles favorites through runtime commands", () => {
    const init_ = init(testUrl);
    const id = PersistentId.make("snapshot:test");
    const confirming = update(init_.model, Message.SnapshotDeleteToggled({ id }));
    const deleting = update(confirming.model, Message.SnapshotDeleteConfirmed({ id }));
    const favoriting = update(init_.model, Message.SnapshotFavoriteChanged({ id, favorite: true }));

    expect(confirming.model.snapshotDeleteCandidate).toBe(id);
    expect(deleting.model.snapshotDeleteCandidate).toBeNull();
    expect(deleting.model.busy).toBe("deleteSnapshot");
    expect((deleting.commands ?? []).map((command) => command.name)).toEqual(["DeleteSnapshot"]);
    expect(favoriting.model.busy).toBe("favoriteSnapshot");
    expect((favoriting.commands ?? []).map((command) => command.name)).toEqual([
      "SetSnapshotFavorite",
    ]);
  });
});
