import {
  DEFAULT_SETTINGS,
  LiveViewSettings,
  NetworkSettings,
  PollingSettings,
  PersistentId,
  RuntimeActiveDevice,
  RuntimeAppDto,
  RuntimeApiError,
  RuntimeControlStatus,
  RuntimeDeviceConfigPayload,
  RuntimeFramePayload,
  RuntimePortInfo,
  RuntimeSettingsPatchRequest,
  SerialConfig,
  SerialParity,
  Settings,
  SnapshotSettings,
  SnapshotRecord,
  Theme,
  TriggerMode,
  errorReason,
} from "@vscope/shared";
import { Cause, Effect, Schema } from "effect";
import * as Command from "foldkit/command";
import type * as Update from "foldkit/update";
import { defineMessageUnion } from "foldkit/message";
import * as Navigation from "foldkit/navigation";
import { UrlRequest } from "foldkit/navigation";
import * as UrlModule from "foldkit/url";
import { Url } from "foldkit/url";

import { RuntimeClient, type RuntimeRpc } from "./client.ts";
import { Route, parseRoute, routeSnapshotIds } from "./route.ts";
import { loadSnapshotSamples, snapshotsCompatible } from "./snapshotplot.ts";

// Which popover or dialog is open. Ephemeral view state, but kept in the
// Model so open/close is explicit, testable, and survives a render.
export const MenuId = Schema.Literals([
  "ports",
  "timing",
  "trigger",
  "channels",
  "rt",
  "snapshots",
  "saveSnapshot",
  "activity",
  "settings",
]);
export type MenuId = Schema.Schema.Type<typeof MenuId>;

export const ControlAction = Schema.Literals([
  "refresh",
  "connect",
  "disconnect",
  "run",
  "stop",
  "trigger",
  "saveSnapshot",
  "setTiming",
  "setTrigger",
  "setChannelMap",
  "deleteSnapshot",
  "favoriteSnapshot",
  "clearActivity",
  "saveSettings",
]);
export type ControlAction = Schema.Schema.Type<typeof ControlAction>;

const BusyState = Schema.NullOr(ControlAction);

const SettingsTextField = Schema.Literals([
  "baudRate",
  "stateHz",
  "frameHz",
  "serialTimeoutMs",
  "retryAttempts",
  "retentionDays",
  "bufferDurationSeconds",
  "port",
]);
type SettingsTextField = Schema.Schema.Type<typeof SettingsTextField>;

export const SettingsDraft = Schema.Struct({
  theme: Theme,
  baudRate: Schema.String,
  dataBits: Schema.Literals([5, 6, 7, 8]),
  stopBits: Schema.Literals([1, 1.5, 2]),
  parity: SerialParity,
  dtr: Schema.Boolean,
  rts: Schema.Boolean,
  stateHz: Schema.String,
  frameHz: Schema.String,
  serialTimeoutMs: Schema.String,
  retryAttempts: Schema.String,
  retentionDays: Schema.String,
  bufferDurationSeconds: Schema.String,
  port: Schema.String,
});
export type SettingsDraft = Schema.Schema.Type<typeof SettingsDraft>;

// Load status per snapshot id on the viewer route. The decoded samples
// themselves live in the snapshotplot store, not the model.
export const SnapshotLoad = Schema.Struct({
  status: Schema.Literals(["loading", "loaded", "failed"]),
  message: Schema.NullOr(Schema.String),
});
export type SnapshotLoad = Schema.Schema.Type<typeof SnapshotLoad>;

export const Model = Schema.Struct({
  route: Route,
  app: Schema.NullOr(RuntimeAppDto),
  ports: Schema.Array(RuntimePortInfo),
  activeDevice: Schema.NullOr(RuntimeActiveDevice),
  config: Schema.NullOr(RuntimeDeviceConfigPayload),
  snapshots: Schema.Array(SnapshotRecord),
  status: Schema.NullOr(RuntimeControlStatus),
  frame: Schema.NullOr(RuntimeFramePayload),
  linkUp: Schema.Boolean,
  selectedPort: Schema.String,
  timingTotalSecondsDraft: Schema.String,
  timingPreTriggerSecondsDraft: Schema.String,
  triggerChannelDraft: Schema.String,
  triggerThresholdDraft: Schema.String,
  triggerModeDraft: TriggerMode,
  rtValueDrafts: Schema.Array(Schema.String),
  channelMapDraft: Schema.Array(Schema.String),
  snapshotLabelDraft: Schema.String,
  compareSelection: Schema.Array(Schema.String),
  snapshotDeleteCandidate: Schema.NullOr(PersistentId),
  snapshotLoads: Schema.Record(Schema.String, SnapshotLoad),
  systemDark: Schema.Boolean,
  settingsDraft: SettingsDraft,
  openMenu: Schema.NullOr(MenuId),
  busy: BusyState,
  error: Schema.NullOr(Schema.String),
});

export type Model = Schema.Schema.Type<typeof Model>;

export const resolvedTheme = (model: Model): "light" | "dark" => {
  const preference = model.app?.settings.theme ?? "system";
  return preference === "system" ? (model.systemDark ? "dark" : "light") : preference;
};

export const Message = defineMessageUnion({
  UrlRequested: { request: UrlRequest },
  RouteChanged: { url: Url },
  NavigationDone: {},
  SnapshotSamplesLoaded: { id: Schema.String },
  SnapshotSamplesFailed: { id: Schema.String, message: Schema.String },
  SnapshotCompareToggled: { id: Schema.String },
  SnapshotDeleteToggled: { id: PersistentId },
  SnapshotDeleteConfirmed: { id: PersistentId },
  SnapshotFavoriteChanged: { id: PersistentId, favorite: Schema.Boolean },
  AppChanged: { app: RuntimeAppDto },
  PortsLoaded: { ports: Schema.Array(RuntimePortInfo) },
  PortsRescanned: { ports: Schema.Array(RuntimePortInfo) },
  ActiveDeviceChanged: { device: Schema.NullOr(RuntimeActiveDevice) },
  DeviceConfigChanged: { config: Schema.NullOr(RuntimeDeviceConfigPayload) },
  SnapshotsChanged: { snapshots: Schema.Array(SnapshotRecord) },
  DeviceStatusReceived: { status: Schema.NullOr(RuntimeControlStatus) },
  FrameReceived: { frame: Schema.NullOr(RuntimeFramePayload) },
  LivePlotMounted: {},
  SnapshotPlotMounted: {},
  RuntimeLinkDown: {},
  SystemThemeChanged: { dark: Schema.Boolean },
  CommandSettled: {},
  RtWriteSettled: {},
  RtWriteFailed: { message: Schema.NullOr(Schema.String) },
  RefreshPortsFailed: { message: Schema.NullOr(Schema.String) },
  PortsRescanFailed: { message: Schema.NullOr(Schema.String) },
  RuntimeCommandFailed: { message: Schema.NullOr(Schema.String) },
  ActivityClearRequested: {},
  MenuToggled: { menu: MenuId },
  MenuClosed: {},
  SelectedPortChanged: { path: Schema.String },
  TimingTotalChanged: { value: Schema.String },
  TimingPreTriggerChanged: { value: Schema.String },
  TriggerChannelChanged: { value: Schema.String },
  TriggerThresholdChanged: { value: Schema.String },
  TriggerModeChanged: { mode: TriggerMode },
  RtValueChanged: { index: Schema.Int, value: Schema.String },
  RtValueCommitted: { index: Schema.Int, value: Schema.String },
  ChannelMapChanged: { channel: Schema.Int, value: Schema.String },
  SnapshotLabelChanged: { value: Schema.String },
  SettingsTextChanged: { field: SettingsTextField, value: Schema.String },
  SettingsThemeChanged: { theme: Theme },
  SettingsDataBitsChanged: { dataBits: Schema.Literals([5, 6, 7, 8]) },
  SettingsStopBitsChanged: { stopBits: Schema.Literals([1, 1.5, 2]) },
  SettingsParityChanged: { parity: SerialParity },
  SettingsDtrToggled: {},
  SettingsRtsToggled: {},
  SettingsApplyRequested: {},
  RefreshPortsRequested: {},
  ConnectRequested: {},
  DisconnectRequested: {},
  RunRequested: {},
  StopRequested: {},
  TriggerRequested: {},
  SaveSnapshotRequested: {},
  SetTimingRequested: {},
  SetTriggerRequested: {},
  SetChannelMapRequested: {},
});
export type Message = typeof Message.Type;

type RuntimeOperation<A> = (rpc: RuntimeRpc) => Effect.Effect<A, unknown, never>;
type UpdateResult = Update.Return<Model, Message, RuntimeClient>;

const runtimeCommand: <A>(
  run: RuntimeOperation<A>,
  onSuccess: (value: A) => Message,
  onFailure: (message: string | null) => Message,
) => Effect.Effect<Message, never, RuntimeClient> = Effect.fn("ui.runtimeCommand")(function* <A>(
  run: RuntimeOperation<A>,
  onSuccess: (value: A) => Message,
  onFailure: (message: string | null) => Message,
) {
  const rpc = yield* RuntimeClient;
  return yield* run(rpc).pipe(
    Effect.timeout("15 seconds"),
    Effect.matchCause({
      onFailure: (cause) => {
        const error = Cause.squash(cause);
        return onFailure(error instanceof RuntimeApiError ? null : errorReason(error));
      },
      onSuccess,
    }),
  );
});

const settledCommand = (run: RuntimeOperation<unknown>) =>
  runtimeCommand(
    run,
    () => Message.CommandSettled(),
    (message) => Message.RuntimeCommandFailed({ message }),
  );

const PushUrl = Command.define("PushUrl", {
  args: { url: Schema.String },
  messages: [Message],
  execute: ({ url }) => Navigation.pushUrl(url).pipe(Effect.as(Message.NavigationDone())),
});

const LoadPage = Command.define("LoadPage", {
  args: { href: Schema.String },
  messages: [Message],
  execute: ({ href }) => Navigation.load(href).pipe(Effect.as(Message.NavigationDone())),
});

const LoadSnapshotSamples = Command.define("LoadSnapshotSamples", {
  args: {
    id: Schema.String,
    durationSeconds: Schema.Finite,
    sampleRateHz: Schema.NullOr(Schema.Finite),
  },
  messages: [Message],
  execute: (payload) =>
    loadSnapshotSamples(payload).pipe(
      Effect.timeout("30 seconds"),
      Effect.matchCause({
        onFailure: (cause) =>
          Message.SnapshotSamplesFailed({
            id: payload.id,
            message: errorReason(Cause.squash(cause)),
          }),
        onSuccess: () => Message.SnapshotSamplesLoaded({ id: payload.id }),
      }),
    ),
});

const RefreshPorts = Command.define("RefreshPorts", {
  args: { foreground: Schema.Boolean },
  messages: [Message],
  execute: ({ foreground }) =>
    runtimeCommand(
      (rpc) => rpc["ports.list"](),
      (ports) => (foreground ? Message.PortsLoaded({ ports }) : Message.PortsRescanned({ ports })),
      (message) =>
        foreground
          ? Message.RefreshPortsFailed({ message })
          : Message.PortsRescanFailed({ message }),
    ),
});

const ConnectDevice = Command.define("ConnectDevice", {
  args: { path: Schema.String },
  messages: [Message],
  execute: ({ path }) => settledCommand((rpc) => rpc["device.connect"]({ path })),
});

const DisconnectDevice = Command.define("DisconnectDevice", {
  messages: [Message],
  execute: settledCommand((rpc) => rpc["device.disconnect"]()),
});

const RunDevice = Command.define("RunDevice", {
  messages: [Message],
  execute: settledCommand((rpc) => rpc["device.run"]()),
});

const StopDevice = Command.define("StopDevice", {
  messages: [Message],
  execute: settledCommand((rpc) => rpc["device.stop"]()),
});

const TriggerDevice = Command.define("TriggerDevice", {
  messages: [Message],
  execute: settledCommand((rpc) => rpc["device.trigger"]()),
});

const SaveSnapshot = Command.define("SaveSnapshot", {
  args: { label: Schema.String },
  messages: [Message],
  execute: ({ label }) =>
    settledCommand((rpc) => {
      const snapshotLabel = label.trim();
      return rpc["snapshots.capture"](snapshotLabel ? { label: snapshotLabel } : {});
    }),
});

const DeleteSnapshot = Command.define("DeleteSnapshot", {
  args: { id: PersistentId },
  messages: [Message],
  execute: ({ id }) => settledCommand((rpc) => rpc["snapshots.delete"]({ id })),
});

const SetSnapshotFavorite = Command.define("SetSnapshotFavorite", {
  args: { id: PersistentId, favorite: Schema.Boolean },
  messages: [Message],
  execute: (payload) => settledCommand((rpc) => rpc["snapshots.favorite"](payload)),
});

const SetTiming = Command.define("SetTiming", {
  args: {
    totalDurationSeconds: Schema.Finite,
    preTriggerSeconds: Schema.Finite,
  },
  messages: [Message],
  execute: (timing) => settledCommand((rpc) => rpc["device.setTiming"](timing)),
});

const SetTrigger = Command.define("SetTrigger", {
  args: {
    channel: Schema.Int,
    threshold: Schema.Finite,
    mode: TriggerMode,
  },
  messages: [Message],
  execute: (trigger) => settledCommand((rpc) => rpc["device.setTrigger"](trigger)),
});

// RT writes run without occupying the busy state so the dialog stays live
// while a write is in flight; they settle through their own messages so they
// never clear a concurrent command's busy marker.
const WriteRtValue = Command.define("WriteRtValue", {
  args: { index: Schema.Int, value: Schema.Finite },
  messages: [Message],
  execute: ({ index, value }) =>
    runtimeCommand(
      (rpc) => rpc["device.setRtValue"]({ index, value }),
      () => Message.RtWriteSettled(),
      (message) => Message.RtWriteFailed({ message }),
    ),
});

const ChannelMapWrite = Schema.Struct({
  channel: Schema.Int,
  variable: Schema.Int,
});

const SetChannelMap = Command.define("SetChannelMap", {
  args: { writes: Schema.Array(ChannelMapWrite) },
  messages: [Message],
  execute: ({ writes }) =>
    settledCommand((rpc) =>
      Effect.forEach(
        writes,
        ({ channel, variable }) => rpc["device.setChannelMap"]({ channel, variable }),
        { discard: true },
      ),
    ),
});

const PatchSettings = Command.define("PatchSettings", {
  args: { patch: RuntimeSettingsPatchRequest },
  messages: [Message],
  execute: ({ patch }) => settledCommand((rpc) => rpc["settings.patch"](patch)),
});

const ClearActivity = Command.define("ClearActivity", {
  messages: [Message],
  execute: settledCommand((rpc) => rpc["activity.clear"]()),
});

const settingsDraftFrom = (settings: Settings): SettingsDraft => ({
  theme: settings.theme,
  baudRate: String(settings.defaultSerialConfig.baudRate),
  dataBits: settings.defaultSerialConfig.dataBits,
  stopBits: settings.defaultSerialConfig.stopBits,
  parity: settings.defaultSerialConfig.parity,
  dtr: settings.defaultSerialConfig.dtr,
  rts: settings.defaultSerialConfig.rts,
  stateHz: String(settings.polling.stateHz),
  frameHz: String(settings.polling.frameHz),
  serialTimeoutMs: String(settings.polling.serialTimeoutMs),
  retryAttempts: String(settings.polling.retryAttempts),
  retentionDays: String(settings.snapshots.retentionDays),
  bufferDurationSeconds: String(settings.liveView.bufferDurationSeconds),
  port: String(settings.network.port),
});

export const init = (url: Url): UpdateResult => ({
  model: {
    route: parseRoute(url),
    app: null,
    ports: [],
    activeDevice: null,
    config: null,
    snapshots: [],
    status: null,
    frame: null,
    linkUp: false,
    selectedPort: "",
    timingTotalSecondsDraft: "",
    timingPreTriggerSecondsDraft: "",
    triggerChannelDraft: "",
    triggerThresholdDraft: "",
    triggerModeDraft: "disabled",
    rtValueDrafts: [],
    channelMapDraft: [],
    snapshotLabelDraft: "",
    compareSelection: [],
    snapshotDeleteCandidate: null,
    snapshotLoads: {},
    systemDark: false,
    settingsDraft: settingsDraftFrom(DEFAULT_SETTINGS),
    openMenu: null,
    busy: null,
    error: null,
  },
  commands: [RefreshPorts({ foreground: false })],
});

const nextSelectedPort = (
  current: string,
  activeDevice: RuntimeActiveDevice | null,
  lastDevicePath: string | null,
): string => activeDevice?.path ?? (current || lastDevicePath || "");

const seedRtValueDrafts = (
  config: RuntimeDeviceConfigPayload | null,
  rtCount: number,
): ReadonlyArray<string> => {
  if (!config) return [];
  const values = new Map(config.rtValues);
  const length = Math.max(rtCount, ...config.rtValues.map(([index]) => index + 1));
  return Array.from({ length }, (_, index) => {
    const value = values.get(index);
    return value === undefined ? "" : String(value);
  });
};

const modelWithConfig = (model: Model, config: RuntimeDeviceConfigPayload | null): Model => {
  const timing = config?.timing;
  const trigger = config?.trigger;
  const rtCount = model.activeDevice?.info?.rtCount ?? 0;
  // RT fields write on commit, so a config emission (e.g. the echo of a write
  // to another field) must not clobber an in-progress edit: reseed only the
  // drafts still matching their previous seed.
  const previousSeed = seedRtValueDrafts(model.config, rtCount);

  return {
    ...model,
    config,
    linkUp: true,
    timingTotalSecondsDraft: timing ? String(timing.totalDurationSeconds) : "",
    timingPreTriggerSecondsDraft: timing ? String(timing.preTriggerSeconds) : "",
    triggerChannelDraft: trigger ? String(trigger.channel) : "",
    triggerThresholdDraft: trigger ? String(trigger.threshold) : "",
    triggerModeDraft: trigger?.mode ?? "disabled",
    rtValueDrafts: seedRtValueDrafts(config, rtCount).map((seed, index) => {
      const draft = model.rtValueDrafts[index];
      return draft !== undefined && draft !== previousSeed[index] ? draft : seed;
    }),
    channelMapDraft: config?.channelMap.map(String) ?? [],
  };
};

// Number("") is 0, so blank drafts must be rejected before coercion.
const parseFinite = (value: string): number | null => {
  const trimmed = value.trim();
  if (trimmed === "") {
    return null;
  }
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
};

const parseNonNegativeInteger = (value: string): number | null => {
  const parsed = parseFinite(value);
  return parsed !== null && Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
};

const parseIntegerInRange = (value: string, minimum: number, maximum: number): number | null => {
  const parsed = parseFinite(value);
  return parsed !== null && Number.isInteger(parsed) && parsed >= minimum && parsed <= maximum
    ? parsed
    : null;
};

const parseNumberInRange = (value: string, minimum: number, maximum: number): number | null => {
  const parsed = parseFinite(value);
  return parsed !== null && parsed >= minimum && parsed <= maximum ? parsed : null;
};

const updateSettingsText = (
  draft: SettingsDraft,
  field: SettingsTextField,
  value: string,
): SettingsDraft => {
  switch (field) {
    case "baudRate":
      return { ...draft, baudRate: value };
    case "stateHz":
      return { ...draft, stateHz: value };
    case "frameHz":
      return { ...draft, frameHz: value };
    case "serialTimeoutMs":
      return { ...draft, serialTimeoutMs: value };
    case "retryAttempts":
      return { ...draft, retryAttempts: value };
    case "retentionDays":
      return { ...draft, retentionDays: value };
    case "bufferDurationSeconds":
      return { ...draft, bufferDurationSeconds: value };
    case "port":
      return { ...draft, port: value };
  }
};

const settingsPatchFrom = (
  draft: SettingsDraft,
): { readonly patch: RuntimeSettingsPatchRequest } | { readonly error: string } => {
  const baudRate = parseIntegerInRange(draft.baudRate, 1, Number.MAX_SAFE_INTEGER);
  if (baudRate === null) return { error: "Baud rate must be a positive integer." };
  const stateHz = parseNumberInRange(draft.stateHz, 0.1, 50);
  if (stateHz === null) return { error: "State polling must be between 0.1 and 50 Hz." };
  const frameHz = parseNumberInRange(draft.frameHz, 0.1, 100);
  if (frameHz === null) return { error: "Frame polling must be between 0.1 and 100 Hz." };
  const serialTimeoutMs = parseIntegerInRange(draft.serialTimeoutMs, 1, Number.MAX_SAFE_INTEGER);
  if (serialTimeoutMs === null) return { error: "Serial timeout must be a positive integer." };
  const retryAttempts = parseIntegerInRange(draft.retryAttempts, 0, Number.MAX_SAFE_INTEGER);
  if (retryAttempts === null) return { error: "Retry attempts must be zero or greater." };
  const retentionDays =
    draft.retentionDays.trim() === "never"
      ? "never"
      : parseIntegerInRange(draft.retentionDays, 1, 3650);
  if (retentionDays === null) return { error: "Retention must be ‘never’ or 1–3650 days." };
  const bufferDurationSeconds = parseNumberInRange(draft.bufferDurationSeconds, 1, 3600);
  if (bufferDurationSeconds === null) {
    return { error: "Live buffer duration must be between 1 and 3600 seconds." };
  }
  const port = parseIntegerInRange(draft.port, 1, 65535);
  if (port === null) return { error: "Network port must be between 1 and 65535." };

  return {
    patch: RuntimeSettingsPatchRequest.make({
      theme: draft.theme,
      defaultSerialConfig: SerialConfig.make({
        baudRate,
        dataBits: draft.dataBits,
        stopBits: draft.stopBits,
        parity: draft.parity,
        dtr: draft.dtr,
        rts: draft.rts,
      }),
      polling: PollingSettings.make({ stateHz, frameHz, serialTimeoutMs, retryAttempts }),
      snapshots: SnapshotSettings.make({ retentionDays }),
      liveView: LiveViewSettings.make({ bufferDurationSeconds }),
      network: NetworkSettings.make({ port }),
    }),
  };
};

const failLocal = (model: Model, message: string): UpdateResult => ({
  model: { ...model, busy: null, error: message },
});

// A sample download starts once the route names an id and its record is
// known; the route and the snapshots facet can arrive in either order.
const withSampleLoads = (model: Model): UpdateResult => {
  if (model.route._tag !== "SnapshotsRoute") return { model };
  const pending = routeSnapshotIds(model.route).flatMap((id) => {
    if (model.snapshotLoads[id] !== undefined) return [];
    const record = model.snapshots.find((snapshot) => snapshot.id === id);
    return record ? [{ id, record }] : [];
  });
  if (pending.length === 0) return { model };
  const snapshotLoads = { ...model.snapshotLoads };
  for (const { id } of pending) snapshotLoads[id] = { status: "loading", message: null };
  return {
    model: { ...model, snapshotLoads },
    commands: pending.map(({ id, record }) =>
      LoadSnapshotSamples({
        id,
        durationSeconds: record.totalDurationSeconds,
        sampleRateHz: record.sampleRateHz,
      }),
    ),
  };
};

// A viewer owns samples after its one successful download. Keep the matching
// metadata in that tab if the live index later reports deletion; a fresh tab
// has no loaded entry and therefore renders the id as missing.
const withLoadedViewerSnapshots = (
  model: Model,
  snapshots: ReadonlyArray<SnapshotRecord>,
): ReadonlyArray<SnapshotRecord> => {
  if (model.route._tag !== "SnapshotsRoute") return snapshots;
  const routeIds = new Set(routeSnapshotIds(model.route));
  const retained = model.snapshots.filter(
    (snapshot) =>
      routeIds.has(snapshot.id) &&
      model.snapshotLoads[snapshot.id]?.status === "loaded" &&
      !snapshots.some((current) => current.id === snapshot.id),
  );
  return [...snapshots, ...retained];
};

const changedChannelMap = (
  model: Model,
):
  | { readonly writes: ReadonlyArray<{ readonly channel: number; readonly variable: number }> }
  | {
      readonly error: string;
    } => {
  const current = model.config?.channelMap ?? [];
  const variableCount = model.activeDevice?.variables.length ?? 0;
  const writes: Array<{ readonly channel: number; readonly variable: number }> = [];
  for (const [channel, draft] of model.channelMapDraft.entries()) {
    const variable = parseNonNegativeInteger(draft);
    if (variable === null || variable >= variableCount) {
      return { error: `Channel ${channel + 1} must select a valid variable.` };
    }
    if (current[channel] !== variable) writes.push({ channel, variable });
  }
  return { writes };
};

export const update = (model: Model, message: Message): UpdateResult =>
  Message.match<UpdateResult>(message, {
    UrlRequested: ({ request }) =>
      request._tag === "Internal"
        ? { model, commands: [PushUrl({ url: UrlModule.toString(request.url) })] }
        : { model, commands: [LoadPage({ href: request.href })] },
    RouteChanged: ({ url }) => withSampleLoads({ ...model, route: parseRoute(url) }),
    NavigationDone: () => ({ model }),
    SnapshotSamplesLoaded: ({ id }) => ({
      model: {
        ...model,
        snapshotLoads: { ...model.snapshotLoads, [id]: { status: "loaded", message: null } },
      },
    }),
    SnapshotSamplesFailed: ({ id, message }) => ({
      model: {
        ...model,
        snapshotLoads: { ...model.snapshotLoads, [id]: { status: "failed", message } },
      },
    }),
    SnapshotCompareToggled: ({ id }) => {
      if (model.compareSelection.includes(id)) {
        return {
          model: {
            ...model,
            compareSelection: model.compareSelection.filter((entry) => entry !== id),
          },
        };
      }
      // The view disables incompatible checkboxes, so this guard only holds
      // the invariant; an incompatible id is a no-op rather than an error.
      const candidate = model.snapshots.find((snapshot) => snapshot.id === id);
      const anchor = model.snapshots.find((snapshot) => snapshot.id === model.compareSelection[0]);
      return !candidate || (anchor && !snapshotsCompatible(anchor, candidate))
        ? { model }
        : { model: { ...model, compareSelection: [...model.compareSelection, id] } };
    },
    SnapshotDeleteToggled: ({ id }) => ({
      model: {
        ...model,
        snapshotDeleteCandidate: model.snapshotDeleteCandidate === id ? null : id,
      },
    }),
    SnapshotDeleteConfirmed: ({ id }) => ({
      model: {
        ...model,
        snapshotDeleteCandidate: null,
        busy: "deleteSnapshot",
        error: null,
      },
      commands: [DeleteSnapshot({ id })],
    }),
    SnapshotFavoriteChanged: ({ id, favorite }) => ({
      model: { ...model, busy: "favoriteSnapshot", error: null },
      commands: [SetSnapshotFavorite({ id, favorite })],
    }),
    AppChanged: ({ app }) => ({
      model: {
        ...model,
        app,
        selectedPort: nextSelectedPort(
          model.selectedPort,
          model.activeDevice,
          app.settings.lastDevicePath,
        ),
        linkUp: true,
        settingsDraft:
          model.openMenu === "settings" ? model.settingsDraft : settingsDraftFrom(app.settings),
      },
    }),
    PortsLoaded: ({ ports }) => {
      const refreshSettled = model.busy === "refresh";
      return {
        model: {
          ...model,
          ports,
          selectedPort: nextSelectedPort(
            model.selectedPort,
            model.activeDevice,
            model.app?.settings.lastDevicePath ?? null,
          ),
          linkUp: true,
          busy: refreshSettled ? null : model.busy,
          error: refreshSettled ? null : model.error,
        },
      };
    },
    PortsRescanned: ({ ports }) => ({
      model: {
        ...model,
        ports,
        selectedPort: nextSelectedPort(
          model.selectedPort,
          model.activeDevice,
          model.app?.settings.lastDevicePath ?? null,
        ),
        linkUp: true,
      },
    }),
    ActiveDeviceChanged: ({ device }) => {
      const connectionLost = model.activeDevice?.connected === true && device?.connected !== true;
      const nextModel = {
        ...model,
        activeDevice: device,
        selectedPort: device?.path ?? model.selectedPort,
        status: connectionLost ? null : model.status,
        frame: connectionLost ? null : model.frame,
        linkUp: true,
      };
      return connectionLost
        ? { model: nextModel, commands: [RefreshPorts({ foreground: false })] }
        : { model: nextModel };
    },
    DeviceConfigChanged: ({ config }) => ({ model: modelWithConfig(model, config) }),
    SnapshotsChanged: ({ snapshots }) => {
      const visibleSnapshots = withLoadedViewerSnapshots(model, snapshots);
      return withSampleLoads({
        ...model,
        snapshots: visibleSnapshots,
        linkUp: true,
        compareSelection: model.compareSelection.filter((id) =>
          visibleSnapshots.some((snapshot) => snapshot.id === id),
        ),
        snapshotDeleteCandidate: visibleSnapshots.some(
          (snapshot) => snapshot.id === model.snapshotDeleteCandidate,
        )
          ? model.snapshotDeleteCandidate
          : null,
      });
    },
    DeviceStatusReceived: ({ status }) => ({ model: { ...model, status, linkUp: true } }),
    FrameReceived: ({ frame }) => ({ model: { ...model, frame } }),
    LivePlotMounted: () => ({ model }),
    SnapshotPlotMounted: () => ({ model }),
    RuntimeLinkDown: () => ({ model: { ...model, linkUp: false } }),
    SystemThemeChanged: ({ dark }) => ({ model: { ...model, systemDark: dark } }),
    CommandSettled: () => ({ model: { ...model, busy: null, error: null } }),
    RtWriteSettled: () => ({ model: { ...model, error: null } }),
    RtWriteFailed: ({ message }) => ({ model: { ...model, error: message } }),
    RefreshPortsFailed: ({ message }) =>
      model.busy === "refresh" ? { model: { ...model, busy: null, error: message } } : { model },
    PortsRescanFailed: ({ message }) =>
      model.busy === null ? { model: { ...model, error: message } } : { model },
    RuntimeCommandFailed: ({ message }) => ({ model: { ...model, busy: null, error: message } }),
    ActivityClearRequested: () => ({
      model: { ...model, busy: "clearActivity", error: null },
      commands: [ClearActivity()],
    }),
    MenuToggled: ({ menu }) => {
      const opening = model.openMenu !== menu;
      const nextModel: Model = {
        ...model,
        openMenu: opening ? menu : null,
        snapshotLabelDraft: opening && menu === "saveSnapshot" ? "" : model.snapshotLabelDraft,
        settingsDraft:
          opening && menu === "settings" && model.app
            ? settingsDraftFrom(model.app.settings)
            : model.settingsDraft,
      };
      return opening && menu === "ports"
        ? { model: nextModel, commands: [RefreshPorts({ foreground: false })] }
        : { model: nextModel };
    },
    MenuClosed: () => ({ model: { ...model, openMenu: null, snapshotDeleteCandidate: null } }),
    SelectedPortChanged: ({ path }) =>
      model.activeDevice?.connected === true && model.activeDevice.path !== path
        ? {
            model: { ...model, selectedPort: path, openMenu: null, busy: "connect", error: null },
            commands: [ConnectDevice({ path })],
          }
        : { model: { ...model, selectedPort: path, openMenu: null } },
    TimingTotalChanged: ({ value }) => ({ model: { ...model, timingTotalSecondsDraft: value } }),
    TimingPreTriggerChanged: ({ value }) => ({
      model: { ...model, timingPreTriggerSecondsDraft: value },
    }),
    TriggerChannelChanged: ({ value }) => ({ model: { ...model, triggerChannelDraft: value } }),
    TriggerThresholdChanged: ({ value }) => ({
      model: { ...model, triggerThresholdDraft: value },
    }),
    TriggerModeChanged: ({ mode }) => ({ model: { ...model, triggerModeDraft: mode } }),
    RtValueChanged: ({ index, value }) => ({
      model: {
        ...model,
        rtValueDrafts: model.rtValueDrafts.map((draft, entry) => (entry === index ? value : draft)),
      },
    }),
    RtValueCommitted: ({ index, value }) => {
      const seed = String(new Map(model.config?.rtValues ?? []).get(index) ?? "");
      const withDraft = (draft: string): Model => ({
        ...model,
        rtValueDrafts: model.rtValueDrafts.map((entry, position) =>
          position === index ? draft : entry,
        ),
      });
      if (value.trim() === "") return { model: withDraft(seed) };
      const parsed = parseFinite(value);
      if (parsed === null)
        return { model: { ...model, error: `RT ${index + 1} must be a number.` } };
      const normalized = withDraft(String(parsed));
      return String(parsed) === seed
        ? { model: normalized }
        : {
            model: { ...normalized, error: null },
            commands: [WriteRtValue({ index, value: parsed })],
          };
    },
    ChannelMapChanged: ({ channel, value }) => ({
      model: {
        ...model,
        channelMapDraft: model.channelMapDraft.map((draft, entry) =>
          entry === channel ? value : draft,
        ),
      },
    }),
    SnapshotLabelChanged: ({ value }) => ({ model: { ...model, snapshotLabelDraft: value } }),
    SettingsTextChanged: ({ field, value }) => ({
      model: { ...model, settingsDraft: updateSettingsText(model.settingsDraft, field, value) },
    }),
    SettingsThemeChanged: ({ theme }) => ({
      model: { ...model, settingsDraft: { ...model.settingsDraft, theme } },
    }),
    SettingsDataBitsChanged: ({ dataBits }) => ({
      model: { ...model, settingsDraft: { ...model.settingsDraft, dataBits } },
    }),
    SettingsStopBitsChanged: ({ stopBits }) => ({
      model: { ...model, settingsDraft: { ...model.settingsDraft, stopBits } },
    }),
    SettingsParityChanged: ({ parity }) => ({
      model: { ...model, settingsDraft: { ...model.settingsDraft, parity } },
    }),
    SettingsDtrToggled: () => ({
      model: {
        ...model,
        settingsDraft: { ...model.settingsDraft, dtr: !model.settingsDraft.dtr },
      },
    }),
    SettingsRtsToggled: () => ({
      model: {
        ...model,
        settingsDraft: { ...model.settingsDraft, rts: !model.settingsDraft.rts },
      },
    }),
    SettingsApplyRequested: () => {
      const result = settingsPatchFrom(model.settingsDraft);
      return "error" in result
        ? failLocal(model, result.error)
        : {
            model: { ...model, openMenu: null, busy: "saveSettings", error: null },
            commands: [PatchSettings({ patch: result.patch })],
          };
    },
    RefreshPortsRequested: () => ({
      model: { ...model, busy: "refresh", error: null },
      commands: [RefreshPorts({ foreground: true })],
    }),
    ConnectRequested: () =>
      model.selectedPort
        ? {
            model: { ...model, openMenu: null, busy: "connect", error: null },
            commands: [ConnectDevice({ path: model.selectedPort })],
          }
        : failLocal(model, "Select a serial port before connecting."),
    DisconnectRequested: () => ({
      model: { ...model, busy: "disconnect", error: null },
      commands: [DisconnectDevice()],
    }),
    RunRequested: () => ({
      model: { ...model, busy: "run", error: null },
      commands: [RunDevice()],
    }),
    StopRequested: () => ({
      model: { ...model, busy: "stop", error: null },
      commands: [StopDevice()],
    }),
    TriggerRequested: () => ({
      model: { ...model, busy: "trigger", error: null },
      commands: [TriggerDevice()],
    }),
    SaveSnapshotRequested: () =>
      model.snapshotLabelDraft.trim() === ""
        ? failLocal(model, "Enter a snapshot name.")
        : {
            model: {
              ...model,
              openMenu: null,
              snapshotLabelDraft: "",
              busy: "saveSnapshot",
              error: null,
            },
            commands: [SaveSnapshot({ label: model.snapshotLabelDraft })],
          },
    SetTimingRequested: () => {
      const totalDurationSeconds = parseFinite(model.timingTotalSecondsDraft);
      const preTriggerSeconds = parseFinite(model.timingPreTriggerSecondsDraft);
      if (totalDurationSeconds === null || totalDurationSeconds <= 0) {
        return failLocal(model, "Total duration must be a positive number.");
      }
      if (preTriggerSeconds === null || preTriggerSeconds < 0) {
        return failLocal(model, "Pre-trigger must be zero or greater.");
      }
      return {
        model: { ...model, openMenu: null, busy: "setTiming", error: null },
        commands: [SetTiming({ totalDurationSeconds, preTriggerSeconds })],
      };
    },
    SetTriggerRequested: () => {
      const channel = parseNonNegativeInteger(model.triggerChannelDraft);
      const threshold = parseFinite(model.triggerThresholdDraft);
      if (channel === null) {
        return failLocal(model, "Trigger channel must be a non-negative integer.");
      }
      if (threshold === null) {
        return failLocal(model, "Trigger threshold must be a number.");
      }
      return {
        model: { ...model, openMenu: null, busy: "setTrigger", error: null },
        commands: [SetTrigger({ channel, threshold, mode: model.triggerModeDraft })],
      };
    },
    SetChannelMapRequested: () => {
      const result = changedChannelMap(model);
      if ("error" in result) return failLocal(model, result.error);
      if (result.writes.length === 0) return { model: { ...model, openMenu: null, error: null } };
      return {
        model: { ...model, openMenu: null, busy: "setChannelMap", error: null },
        commands: [SetChannelMap({ writes: result.writes })],
      };
    },
  });
