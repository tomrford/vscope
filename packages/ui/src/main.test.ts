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
import { AsyncResult } from "effect/reactivity";
import { type Steps, Story } from "effect/ui/testing";

import {
  AppLogic,
  ClearActivity,
  ConnectDevice,
  DeleteSnapshot,
  Message,
  PatchSettings,
  RefreshPorts,
  SaveSnapshot,
  SetChannelMap,
  SetSnapshotFavorite,
  WriteRtValue,
  daemonState,
  deviceState,
  resolvedTheme,
  restoreModel,
  runtimeLink,
  viewerSnapshots,
  type Model,
} from "./model.ts";
import { RuntimeLinkLost, SnapshotUnknown } from "./queries.ts";
import { AppRoute } from "./route.ts";

const liveRoute = Option.getOrThrow(AppRoute.parse("/"));

const runtimeApp = (settings = DEFAULT_SETTINGS) =>
  RuntimeAppDto.make({
    bootedAt: "2026-07-12T00:00:00.000Z",
    updatedAt: "2026-07-12T00:00:00.000Z",
    status: "ready",
    settings,
    settingsRecovery: noRecovery,
    activity: [],
    logs: [],
  });

// Every facet holding a value: the daemon is reachable, with no device.
type Facets = Steps.Given<typeof AppLogic>;
const facets: Facets = {
  app: runtimeApp(),
  activeDevice: null,
  config: null,
  status: null,
  snapshots: [],
};

// A story from `start`, or from `init` on the live route, with every facet
// loaded (overridden by `results`) and init's port scan dropped, so each test
// accounts only for the Commands it causes.
const story = (start?: Model, results?: Facets) =>
  Story.make(AppLogic, { route: start?.route ?? liveRoute }).pipe(
    Effect.map((s) => s.given((model) => start ?? model, { ...facets, ...results })),
  );

const linkLost = new RuntimeLinkLost({ reason: "socket closed" });

// The facets that open with the App, still waiting for their first value.
const facetsLoading = <S extends Steps.Steps<typeof AppLogic>>(s: S): S =>
  s
    .keepPending("app")
    .keepPending("activeDevice")
    .keepPending("config")
    .keepPending("status")
    .keepPending("snapshots");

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

      // Every facet is watched from the start and has no value yet.
      expect(s.queryInfo.map(({ name }) => name)).toEqual([
        "app",
        "activeDevice",
        "config",
        "status",
        "snapshots",
        "samples",
      ]);
      expect(AsyncResult.isInitial(runtimeLink(s.queries))).toBe(true);
      expect(daemonState(s.queries).linkUp).toBe(false);
      expect(s.model.busy).toBeNull();
      expect(s.model.ports).toHaveLength(0);
      s.expectExact(RefreshPorts.make({ foreground: false }));
      // A restored Model already holds the scanned ports.
      expect(s.pending[0]?.command.skipOnRestore).toBe(true);

      facetsLoading(s).resolve(RefreshPorts, Message.PortsRescanned({ ports: [] }));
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
      s.loaded("app", app).send(Message.MenuToggled({ menu: "activity" }));
      expect(s.model.openMenu).toBe("activity");
      expect(daemonState(s.queries).app?.activity).toHaveLength(1);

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

      s.loaded("status", RuntimeControlStatus.make({ state: "running", snapshotValid: false }));
      expect(daemonState(s.queries).status?.state).toBe("running");
      expect(daemonState(s.queries).linkUp).toBe(true);

      // A lost link is the facet's failure, over its last value.
      s.loadFailed("status", linkLost);
      expect(AsyncResult.isFailure(runtimeLink(s.queries))).toBe(true);
      expect(daemonState(s.queries).linkUp).toBe(false);
      expect(daemonState(s.queries).status?.state).toBe("running");
      expect(s.model.ports).toEqual([port]);

      // The reopened stream delivers again.
      s.loaded("status", RuntimeControlStatus.make({ state: "halted", snapshotValid: false }));
      expect(daemonState(s.queries).linkUp).toBe(true);
    }),
  );

  it.effect("selects the last successful path and switches a connected device on selection", () =>
    Effect.gen(function* () {
      const remembered = runtimeApp({ ...DEFAULT_SETTINGS, lastDevicePath: "/dev/tty.remembered" });
      const s = yield* story();
      s.loaded("app", remembered);
      expect(s.model.selectedPort).toBe("/dev/tty.remembered");

      s.send(Message.ConnectRequested())
        .expectExact(ConnectDevice.make({ path: "/dev/tty.remembered" }))
        // The device reports itself connected before the command settles.
        .keepPending(ConnectDevice)
        .loaded("activeDevice", activeDevice(true))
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
          .loaded("activeDevice", activeDevice(true))
          .loaded("status", RuntimeControlStatus.make({ state: "running", snapshotValid: false }))
          .send(Message.FrameReceived({ frame: RuntimeFramePayload.make({ values: [1] }) }))
          .send(Message.SnapshotLabelChanged({ value: "capture" }))
          .send(Message.SaveSnapshotRequested())
          .expectExact(SaveSnapshot)
          .keepPending(SaveSnapshot)
          .loaded("activeDevice", activeDevice(false));

      const s = disconnectWhileSaving(yield* story());
      expect(daemonState(s.queries).activeDevice?.connected).toBe(false);
      // The status facet still holds the last run state; nothing reads it
      // while the device is disconnected.
      expect(deviceState(daemonState(s.queries))).toBeNull();
      expect(s.model.frame).toBeNull();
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
      s.send(Message.TimingTotalChanged({ value: "edited" })).loaded("config", config);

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
      s.loaded("activeDevice", activeDevice(true))
        .loaded("config", config)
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
      s.loaded("activeDevice", activeDevice(true)).loaded("config", config);
      const configured = s.model;
      const configuredFacets: Facets = { activeDevice: activeDevice(true), config };

      s.send(Message.RtValueChanged({ index: 1, value: "2.50" })).send(
        Message.RtValueCommitted({ index: 1, value: "2.50" }),
      );
      expect(s.model.busy).toBeNull();
      expect(s.model.rtValueDrafts).toEqual(["1", "2.5"]);
      s.expectExact(WriteRtValue.make({ index: 1, value: 2.5 }));
      s.resolve(WriteRtValue, Message.RtWriteSettled());

      const unchanged = yield* story(configured, configuredFacets);
      unchanged.send(Message.RtValueCommitted({ index: 0, value: "1" }));
      expect(unchanged.model.rtValueDrafts).toEqual(["1", "2"]);
      unchanged.expectNone();

      const blank = yield* story(configured, configuredFacets);
      blank.send(Message.RtValueCommitted({ index: 0, value: "  " }));
      expect(blank.model.rtValueDrafts).toEqual(["1", "2"]);
      blank.expectNone();

      const invalid = yield* story(configured, configuredFacets);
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
      s.loaded("activeDevice", activeDevice(true))
        .loaded("config", config)
        .send(Message.RtValueChanged({ index: 1, value: "9" }))
        .loaded("config", echo);

      expect(s.model.rtValueDrafts).toEqual(["5", "9"]);
    }),
  );

  it.effect("retains the latest throttled live frame for channel readouts", () =>
    Effect.gen(function* () {
      const frame = RuntimeFramePayload.make({ values: [1.25, -0.5] });
      // A frame says nothing about the facets: the link stays as they left it.
      const s = facetsLoading(yield* Story.make(AppLogic, { route: liveRoute }))
        .resolve(RefreshPorts, Message.PortsRescanned({ ports: [] }))
        .send(Message.FrameReceived({ frame }));

      expect(s.model.frame).toEqual(frame);
      expect(daemonState(s.queries).linkUp).toBe(false);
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
      const s = yield* story();
      s.loaded("app", runtimeApp()).send(Message.MenuToggled({ menu: "settings" }));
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
      const app = runtimeApp({ ...DEFAULT_SETTINGS, theme: "light" });
      const s = yield* story();
      const theme = () => resolvedTheme(s.model, daemonState(s.queries).app);
      expect(theme()).toBe("light");

      s.send(Message.SystemThemeChanged({ dark: true }));
      expect(theme()).toBe("dark");

      s.loaded("app", app);
      expect(theme()).toBe("light");
    }),
  );

  it.effect("loads samples for every id the viewer route names, and keeps loaded records", () =>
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
      const samples = {
        channels: [[{ time: 0, value: 1 }], [{ time: 0, value: 2 }]],
        durationSeconds: 0.004,
      };
      const viewed = (s: Story.Steps<typeof AppLogic>) =>
        viewerSnapshots(s.model.route, daemonState(s.queries).snapshots, s.queries.samples);

      const s = yield* Story.make(AppLogic, { route: viewerRoute });
      expect(s.model.route._tag).toBe("Snapshots");
      // One samples entry per routed id. Each download waits for the index to
      // know its record, so neither starts from here.
      expect(s.queryInfo.find(({ name }) => name === "samples")?.args).toEqual([
        { id: "snap-1" },
        { id: "snap-2" },
      ]);
      facetsLoading(s).keepPending("samples");
      s.resolve(RefreshPorts, Message.PortsRescanned({ ports: [] }));

      s.loaded("snapshots", [snapshot]);
      s.expectNone();
      expect(viewed(s).map(({ record }) => record)).toEqual([snapshot, null]);
      expect(AsyncResult.isInitial(s.queries.samples[0]?.result ?? AsyncResult.success(0))).toBe(
        true,
      );

      s.loaded("samples", { id: "snap-1" }, { record: snapshot, samples }).loadFailed(
        "samples",
        { id: "snap-2" },
        new SnapshotUnknown({ id: "snap-2" }),
      );
      expect(AsyncResult.isSuccess(viewed(s)[0]?.samples ?? AsyncResult.initial())).toBe(true);
      const loaded = s.model;

      // Another index value starts nothing: the loaded entry is cached.
      s.loaded("snapshots", [snapshot]);
      s.expectNone();

      // The live index deletes the capture: the viewer keeps the record its
      // samples were loaded with.
      s.loaded("snapshots", []);
      expect(viewed(s)[0]?.record).toEqual(snapshot);
      s.expectNone();

      // A fresh tab never loaded it, so the id has no record.
      const fresh = yield* story(loaded, {
        snapshots: [],
        samples: [{ args: { id: "snap-1" }, error: new SnapshotUnknown({ id: "snap-1" }) }],
      });
      fresh.loadFailed("samples", { id: "snap-2" }, new SnapshotUnknown({ id: "snap-2" }));
      expect(viewed(fresh).map(({ record }) => record)).toEqual([null, null]);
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
      s.loaded("snapshots", [first, compatible, wrongTiming, wrongChannels])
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

  it.effect("drops a comparison pick or pending deletion the index no longer holds", () =>
    Effect.gen(function* () {
      const first = comparisonSnapshot("first");
      const second = comparisonSnapshot("second");
      const s = yield* story(undefined, { snapshots: [first, second] });
      s.send(Message.SnapshotCompareToggled({ id: first.id }))
        .send(Message.SnapshotCompareToggled({ id: second.id }))
        .send(Message.SnapshotDeleteToggled({ id: second.id }));

      s.loaded("snapshots", [first]);
      expect(s.model.compareSelection).toEqual([first.id]);
      expect(s.model.snapshotDeleteCandidate).toBeNull();

      // A lost link isn't a deletion: the picks stay.
      s.send(Message.SnapshotCompareToggled({ id: first.id }))
        .send(Message.SnapshotCompareToggled({ id: first.id }))
        .loadFailed("snapshots", linkLost);
      expect(s.model.compareSelection).toEqual([first.id]);
    }),
  );

  it.effect("restores without in-flight state, open menus or the stale frame", () =>
    Effect.gen(function* () {
      const snapshot = comparisonSnapshot("first");
      const id = snapshot.id;
      const s = yield* story(undefined, { snapshots: [snapshot] });
      s.loaded("activeDevice", activeDevice(true))
        .send(Message.FrameReceived({ frame: RuntimeFramePayload.make({ values: [1] }) }))
        .send(Message.SnapshotCompareToggled({ id }))
        .send(Message.TimingTotalChanged({ value: "4" }))
        .send(Message.SnapshotDeleteToggled({ id }))
        .send(Message.SettingsThemeChanged({ theme: "dark" }))
        .send(Message.MenuToggled({ menu: "settings" }))
        .send(Message.SettingsApplyRequested())
        .expectExact(PatchSettings);
      const saving = { ...s.model, openMenu: "snapshots" as const, error: "timed out" };
      expect(saving.busy).toBe("saveSettings");

      const restored = restoreModel(saving);
      // The PatchSettings run isn't replayed, so nothing may wait on it.
      expect(restored.busy).toBeNull();
      expect(restored.error).toBeNull();
      expect(restored.openMenu).toBeNull();
      expect(restored.snapshotDeleteCandidate).toBeNull();
      expect(restored.frame).toBeNull();
      // What the user chose or typed comes back.
      expect(restored).toEqual({
        ...saving,
        busy: null,
        error: null,
        openMenu: null,
        snapshotDeleteCandidate: null,
        frame: null,
      });
      expect(restored.compareSelection).toEqual([id]);
      expect(restored.timingTotalSecondsDraft).toBe("4");
      expect(restored.deviceConnected).toBe(true);
      expect(AppLogic.definition.restore).toBe(restoreModel);

      s.resolve(PatchSettings, Message.CommandSettled());
    }),
  );
});
