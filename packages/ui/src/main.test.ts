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
import { Effect, Option } from "effect";
import { Story } from "effect/ui/testing";

import {
  AppLogic,
  ClearActivity,
  ConnectDevice,
  DeleteSnapshot,
  LoadSnapshotSamples,
  Message,
  PatchSettings,
  RefreshPorts,
  SaveSnapshot,
  SetChannelMap,
  SetSnapshotFavorite,
  WriteRtValue,
  resolvedTheme,
  type Model,
} from "./model.ts";
import { AppRoute } from "./route.ts";

const liveRoute = Option.getOrThrow(AppRoute.parse("/"));

// A story from `start`, or from `init` on the live route, with init's port
// scan dropped so each test accounts only for the Commands it causes.
const story = (start?: Model) =>
  Story.make(AppLogic, { route: start?.route ?? liveRoute }).pipe(
    Effect.map((s) => s.given((model) => start ?? model)),
  );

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
  it.effect("starts offline and scans ports without marking the UI busy", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(AppLogic, { route: liveRoute });

      expect(s.model.linkUp).toBe(false);
      expect(s.model.busy).toBeNull();
      expect(s.model.ports).toHaveLength(0);
      s.expectExact(RefreshPorts.make({ foreground: false }));

      s.resolve(RefreshPorts, Message.PortsRescanned({ ports: [] }));
    }),
  );

  it.effect("keeps recorded failures in Activity and surfaces client-side command failures", () =>
    Effect.gen(function* () {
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
      const s = yield* story();
      s.send(Message.AppChanged({ app })).send(Message.MenuToggled({ menu: "activity" }));
      expect(s.model.openMenu).toBe("activity");
      expect(s.model.app?.activity).toHaveLength(1);

      s.send(Message.ActivityClearRequested()).expectExact(ClearActivity);
      expect(s.model.busy).toBe("clearActivity");
      const clearing = s.model;

      // A failure the daemon recorded is shown in Activity, not as an error.
      s.resolve(ClearActivity, Message.RuntimeCommandFailed({ message: null }));
      expect(s.model.busy).toBeNull();
      expect(s.model.error).toBeNull();

      const client = yield* story(clearing);
      client.send(Message.RuntimeCommandFailed({ message: "activity clear request timed out" }));
      expect(client.model.busy).toBeNull();
      expect(client.model.error).toBe("activity clear request timed out");
    }),
  );

  it.effect("folds facet values independently and keeps stale data on link loss", () =>
    Effect.gen(function* () {
      const port = RuntimePortInfo.make({ path: "/dev/tty.test" });
      const s = yield* story();
      s.send(Message.RefreshPortsRequested())
        .expectExact(RefreshPorts.make({ foreground: true }))
        // A background scan fails while the foreground refresh is in flight.
        .keepPending(RefreshPorts)
        .send(Message.PortsRescanFailed({ message: "background scan failed" }));
      expect(s.model.busy).toBe("refresh");
      expect(s.model.error).toBeNull();

      s.resolve(RefreshPorts, Message.PortsLoaded({ ports: [port] }));
      expect(s.model.selectedPort).toBe("");
      expect(s.model.busy).toBeNull();

      s.send(
        Message.DeviceStatusReceived({
          status: RuntimeControlStatus.make({ state: "running", snapshotValid: false }),
        }),
      );
      expect(s.model.status?.state).toBe("running");
      expect(s.model.linkUp).toBe(true);

      s.send(Message.RuntimeLinkDown());
      expect(s.model.linkUp).toBe(false);
      expect(s.model.status?.state).toBe("running");
      expect(s.model.ports).toEqual([port]);
    }),
  );

  it.effect("selects the last successful path and switches a connected device on selection", () =>
    Effect.gen(function* () {
      const remembered = RuntimeAppDto.make({
        bootedAt: "2026-07-12T00:00:00.000Z",
        updatedAt: "2026-07-12T00:00:00.000Z",
        status: "ready",
        settings: { ...DEFAULT_SETTINGS, lastDevicePath: "/dev/tty.remembered" },
        settingsRecovery: noRecovery,
        activity: [],
        logs: [],
      });
      const s = yield* story();
      s.send(Message.AppChanged({ app: remembered }));
      expect(s.model.selectedPort).toBe("/dev/tty.remembered");

      s.send(Message.ConnectRequested())
        .expectExact(ConnectDevice.make({ path: "/dev/tty.remembered" }))
        // The device reports itself connected before the command settles.
        .keepPending(ConnectDevice)
        .send(Message.ActiveDeviceChanged({ device: activeDevice(true) }))
        .send(Message.SelectedPortChanged({ path: "/dev/tty.second" }));
      expect(s.model.selectedPort).toBe("/dev/tty.second");
      expect(s.model.busy).toBe("connect");
      s.expectExact(
        ConnectDevice.make({ path: "/dev/tty.remembered" }),
        ConnectDevice.make({ path: "/dev/tty.second" }),
      );

      s.resolve(ConnectDevice, Message.CommandSettled()).resolve(
        ConnectDevice,
        Message.CommandSettled(),
      );
    }),
  );

  it.effect("rescans ports and clears status when a connected device disappears", () =>
    Effect.gen(function* () {
      // Saving a snapshot when the device drops: its command is still running.
      const disconnectWhileSaving = (s: Story.Steps<typeof AppLogic>) =>
        s
          .send(Message.ActiveDeviceChanged({ device: activeDevice(true) }))
          .send(
            Message.DeviceStatusReceived({
              status: RuntimeControlStatus.make({ state: "running", snapshotValid: false }),
            }),
          )
          .send(Message.SnapshotLabelChanged({ value: "capture" }))
          .send(Message.SaveSnapshotRequested())
          .expectExact(SaveSnapshot)
          .keepPending(SaveSnapshot)
          .send(Message.ActiveDeviceChanged({ device: activeDevice(false) }));

      const s = disconnectWhileSaving(yield* story());
      expect(s.model.activeDevice?.connected).toBe(false);
      expect(s.model.status).toBeNull();
      s.expectExact(SaveSnapshot, RefreshPorts.make({ foreground: false }));

      s.resolve(RefreshPorts, Message.PortsRescanned({ ports: [] }));
      expect(s.model.busy).toBe("saveSnapshot");
      s.resolve(SaveSnapshot, Message.CommandSettled());

      const failed = disconnectWhileSaving(yield* story());
      failed.resolve(RefreshPorts, Message.PortsRescanFailed({ message: "port scan failed" }));
      expect(failed.model.busy).toBe("saveSnapshot");
      expect(failed.model.error).toBeNull();
      failed.resolve(SaveSnapshot, Message.CommandSettled());
    }),
  );

  it.effect("reseeds drafts only when the device config facet changes", () =>
    Effect.gen(function* () {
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
      const s = yield* story();
      s.send(Message.TimingTotalChanged({ value: "edited" })).send(
        Message.DeviceConfigChanged({ config }),
      );

      expect(s.model.timingTotalSecondsDraft).toBe("2.5");
      expect(s.model.timingPreTriggerSecondsDraft).toBe("0.5");
      expect(s.model.triggerChannelDraft).toBe("3");
      expect(s.model.triggerThresholdDraft).toBe("1.25");
      expect(s.model.triggerModeDraft).toBe("rising");
      expect(s.model.channelMapDraft).toEqual(["0", "2"]);
      expect(s.model.rtValueDrafts).toEqual(["1", "2"]);
    }),
  );

  it.effect("creates batched commands for changed channel mappings", () =>
    Effect.gen(function* () {
      const config = RuntimeDeviceConfigPayload.make({
        timing: null,
        trigger: null,
        channelMap: [0, 1],
        rtValues: [
          [0, 1],
          [1, 2],
        ],
      });
      const s = yield* story();
      s.send(Message.ActiveDeviceChanged({ device: activeDevice(true) }))
        .send(Message.DeviceConfigChanged({ config }))
        .send(Message.ChannelMapChanged({ channel: 1, value: "2" }))
        .send(Message.SetChannelMapRequested());

      expect(s.model.busy).toBe("setChannelMap");
      s.expectExact(SetChannelMap.make({ writes: [{ channel: 1, variable: 2 }] }));
      s.resolve(SetChannelMap, Message.CommandSettled());
    }),
  );

  it.effect("writes RT values individually on commit, skipping unchanged and blank fields", () =>
    Effect.gen(function* () {
      const config = RuntimeDeviceConfigPayload.make({
        timing: null,
        trigger: null,
        channelMap: [0],
        rtValues: [
          [0, 1],
          [1, 2],
        ],
      });
      const s = yield* story();
      s.send(Message.ActiveDeviceChanged({ device: activeDevice(true) })).send(
        Message.DeviceConfigChanged({ config }),
      );
      const configured = s.model;

      s.send(Message.RtValueChanged({ index: 1, value: "2.50" })).send(
        Message.RtValueCommitted({ index: 1, value: "2.50" }),
      );
      expect(s.model.busy).toBeNull();
      expect(s.model.rtValueDrafts).toEqual(["1", "2.5"]);
      s.expectExact(WriteRtValue.make({ index: 1, value: 2.5 }));
      s.resolve(WriteRtValue, Message.RtWriteSettled());

      const unchanged = yield* story(configured);
      unchanged.send(Message.RtValueCommitted({ index: 0, value: "1" }));
      expect(unchanged.model.rtValueDrafts).toEqual(["1", "2"]);
      unchanged.expectNone();

      const blank = yield* story(configured);
      blank.send(Message.RtValueCommitted({ index: 0, value: "  " }));
      expect(blank.model.rtValueDrafts).toEqual(["1", "2"]);
      blank.expectNone();

      const invalid = yield* story(configured);
      invalid.send(Message.RtValueCommitted({ index: 0, value: "abc" }));
      expect(invalid.model.error).toBe("RT 1 must be a number.");
      invalid.expectNone();
    }),
  );

  it.effect("keeps dirty RT drafts when a config emission reseeds the rest", () =>
    Effect.gen(function* () {
      const config = RuntimeDeviceConfigPayload.make({
        timing: null,
        trigger: null,
        channelMap: [0],
        rtValues: [
          [0, 1],
          [1, 2],
        ],
      });
      const echo = RuntimeDeviceConfigPayload.make({
        timing: null,
        trigger: null,
        channelMap: [0],
        rtValues: [
          [0, 5],
          [1, 2],
        ],
      });
      const s = yield* story();
      s.send(Message.ActiveDeviceChanged({ device: activeDevice(true) }))
        .send(Message.DeviceConfigChanged({ config }))
        .send(Message.RtValueChanged({ index: 1, value: "9" }))
        .send(Message.DeviceConfigChanged({ config: echo }));

      expect(s.model.rtValueDrafts).toEqual(["5", "9"]);
    }),
  );

  it.effect("retains the latest throttled live frame for channel readouts", () =>
    Effect.gen(function* () {
      const frame = RuntimeFramePayload.make({ values: [1.25, -0.5] });
      const s = yield* story();
      s.send(Message.FrameReceived({ frame }));

      expect(s.model.frame).toEqual(frame);
      expect(s.model.linkUp).toBe(false);
      s.expectNone();
    }),
  );

  it.effect("rejects blank numeric drafts before creating runtime commands", () =>
    Effect.gen(function* () {
      const timing = yield* story();
      timing.send(Message.SetTimingRequested());
      expect(timing.model.error).toBe("Total duration must be a positive number.");
      timing.expectNone();

      const trigger = yield* story();
      trigger
        .send(Message.TriggerChannelChanged({ value: "0" }))
        .send(Message.TriggerThresholdChanged({ value: "   " }))
        .send(Message.SetTriggerRequested());
      expect(trigger.model.error).toBe("Trigger threshold must be a number.");
      trigger.expectNone();
    }),
  );

  it.effect("validates and applies the complete settings draft through one RPC command", () =>
    Effect.gen(function* () {
      const app = RuntimeAppDto.make({
        bootedAt: "2026-07-12T00:00:00.000Z",
        updatedAt: "2026-07-12T00:00:00.000Z",
        status: "ready",
        settings: DEFAULT_SETTINGS,
        settingsRecovery: noRecovery,
        activity: [],
        logs: [],
      });
      const s = yield* story();
      s.send(Message.AppChanged({ app })).send(Message.MenuToggled({ menu: "settings" }));
      expect(s.model.settingsDraft.port).toBe("5174");

      s.send(Message.SettingsThemeChanged({ theme: "dark" })).send(
        Message.SettingsTextChanged({ field: "port", value: "70000" }),
      );
      const invalidDraft = s.model;
      s.send(Message.SettingsApplyRequested());
      expect(s.model.error).toBe("Network port must be between 1 and 65535.");
      s.expectNone();

      const saving = yield* story(invalidDraft);
      saving
        .send(Message.SettingsTextChanged({ field: "port", value: "6000" }))
        .send(Message.SettingsApplyRequested());
      expect(saving.model.busy).toBe("saveSettings");
      expect(saving.model.openMenu).toBeNull();
      saving.expectExact(PatchSettings);
      saving.resolve(PatchSettings, Message.CommandSettled());
    }),
  );

  it.effect("resolves system theme changes while explicit preferences stay fixed", () =>
    Effect.gen(function* () {
      const app = RuntimeAppDto.make({
        bootedAt: "2026-07-12T00:00:00.000Z",
        updatedAt: "2026-07-12T00:00:00.000Z",
        status: "ready",
        settings: { ...DEFAULT_SETTINGS, theme: "light" },
        settingsRecovery: noRecovery,
        activity: [],
        logs: [],
      });
      const s = yield* story();
      expect(resolvedTheme(s.model)).toBe("light");

      s.send(Message.SystemThemeChanged({ dark: true }));
      expect(resolvedTheme(s.model)).toBe("dark");

      s.send(Message.AppChanged({ app }));
      expect(resolvedTheme(s.model)).toBe("light");
    }),
  );

  it.effect("starts sample downloads when the viewer route and records are both known", () =>
    Effect.gen(function* () {
      const viewerRoute = Option.getOrThrow(AppRoute.parse("/snapshots?ids=snap-1,snap-2"));
      expect(viewerRoute._tag).toBe("Snapshots");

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
      const s = yield* Story.make(AppLogic, { route: viewerRoute });
      expect(s.model.route._tag).toBe("Snapshots");
      s.resolve(RefreshPorts, Message.PortsRescanned({ ports: [] }));

      s.send(Message.SnapshotsChanged({ snapshots: [snapshot] }));
      s.expectExact(
        LoadSnapshotSamples.make({ id: "snap-1", durationSeconds: 0.004, sampleRateHz: 1000 }),
      );
      expect(s.model.snapshotLoads["snap-1"]?.status).toBe("loading");
      expect(s.model.snapshotLoads["snap-2"]).toBeUndefined();

      s.resolve(LoadSnapshotSamples, Message.SnapshotSamplesLoaded({ id: "snap-1" }));
      expect(s.model.snapshotLoads["snap-1"]?.status).toBe("loaded");
      const loaded = s.model;

      s.send(Message.SnapshotsChanged({ snapshots: [snapshot] }));
      s.expectNone();
      expect(s.model.snapshotLoads["snap-1"]?.status).toBe("loaded");

      const deleted = yield* story(loaded);
      deleted.send(Message.SnapshotsChanged({ snapshots: [] }));
      expect(deleted.model.snapshots).toEqual([snapshot]);
      deleted.expectNone();
    }),
  );

  it.effect("requires a snapshot name before starting a save", () =>
    Effect.gen(function* () {
      const blank = yield* story();
      blank.send(Message.SaveSnapshotRequested());
      expect(blank.model.error).toBe("Enter a snapshot name.");
      blank.expectNone();

      const named = yield* story();
      named
        .send(Message.SnapshotLabelChanged({ value: "capture" }))
        .send(Message.SaveSnapshotRequested());
      expect(named.model.busy).toBe("saveSnapshot");
      named.expectExact(SaveSnapshot.make({ label: "capture" }));
      named.resolve(SaveSnapshot, Message.CommandSettled());
    }),
  );

  it.effect("allows only snapshots with matching timing and channel labels into a comparison", () =>
    Effect.gen(function* () {
      const first = comparisonSnapshot("first");
      const compatible = comparisonSnapshot("compatible");
      const wrongTiming = comparisonSnapshot("wrong-timing", { totalDurationSeconds: 0.2 });
      const wrongChannels = comparisonSnapshot("wrong-channels", {
        variables: ["voltage", "temperature"],
      });
      const s = yield* story();
      s.send(
        Message.SnapshotsChanged({ snapshots: [first, compatible, wrongTiming, wrongChannels] }),
      )
        .send(Message.SnapshotCompareToggled({ id: first.id }))
        .send(Message.SnapshotCompareToggled({ id: compatible.id }));
      const selectedPair = s.model.compareSelection;
      expect(selectedPair).toEqual([first.id, compatible.id]);

      s.send(Message.SnapshotCompareToggled({ id: wrongTiming.id }));
      expect(s.model.compareSelection).toEqual(selectedPair);

      s.send(Message.SnapshotCompareToggled({ id: wrongChannels.id }));
      expect(s.model.compareSelection).toEqual(selectedPair);
    }),
  );

  it.effect("confirms deletion and toggles favorites through runtime commands", () =>
    Effect.gen(function* () {
      const id = PersistentId.make("snapshot:test");
      const deleting = yield* story();
      deleting.send(Message.SnapshotDeleteToggled({ id }));
      expect(deleting.model.snapshotDeleteCandidate).toBe(id);

      deleting.send(Message.SnapshotDeleteConfirmed({ id }));
      expect(deleting.model.snapshotDeleteCandidate).toBeNull();
      expect(deleting.model.busy).toBe("deleteSnapshot");
      deleting.expectExact(DeleteSnapshot.make({ id }));
      deleting.resolve(DeleteSnapshot, Message.CommandSettled());

      const favoriting = yield* story();
      favoriting.send(Message.SnapshotFavoriteChanged({ id, favorite: true }));
      expect(favoriting.model.busy).toBe("favoriteSnapshot");
      favoriting.expectExact(SetSnapshotFavorite.make({ id, favorite: true }));
      favoriting.resolve(SetSnapshotFavorite, Message.CommandSettled());
    }),
  );
});
