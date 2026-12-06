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
import { Cause, Effect, Layer, Schema } from "effect";
import { Command, Component, Head, UiSchema } from "effect/ui";

import { RuntimeClient, type RuntimeRpc } from "./client.ts";
import { AppRoute, routeSnapshotIds } from "./route.ts";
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

export const SettingsTextField = Schema.Literals([
  "baudRate",
  "stateHz",
  "frameHz",
  "serialTimeoutMs",
  "retryAttempts",
  "retentionDays",
  "bufferDurationSeconds",
  "port",
]);
export type SettingsTextField = Schema.Schema.Type<typeof SettingsTextField>;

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
  route: AppRoute,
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

export const Message = UiSchema.TaggedEnum({
  RouteChanged: { route: AppRoute },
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

// --- commands -------------------------------------------------------------
//
// Every RPC goes through a `Command.Service` whose Layer captures the shared
// RuntimeClient, so the component requires only the Commands and a story can
// resolve them by hand.

type RuntimeOperation<A> = (rpc: RuntimeRpc) => Effect.Effect<A, unknown, never>;

const runtimeCommand = <A>(
  rpc: RuntimeRpc,
  run: RuntimeOperation<A>,
  onSuccess: (value: A) => Message,
  onFailure: (message: string | null) => Message,
): Effect.Effect<Message> =>
  run(rpc).pipe(
    Effect.timeout("15 seconds"),
    Effect.matchCause({
      onFailure: (cause) => {
        const error = Cause.squash(cause);
        return onFailure(error instanceof RuntimeApiError ? null : errorReason(error));
      },
      onSuccess,
    }),
  );

const settledCommand = (rpc: RuntimeRpc, run: RuntimeOperation<unknown>): Effect.Effect<Message> =>
  runtimeCommand(
    rpc,
    run,
    () => Message.CommandSettled(),
    (message) => Message.RuntimeCommandFailed({ message }),
  );

// Builds a Command body that settles through CommandSettled or
// RuntimeCommandFailed, over the RuntimeClient its Layer captured.
const settled = <Args>(run: (rpc: RuntimeRpc, args: Args) => Effect.Effect<unknown, unknown>) =>
  RuntimeClient.pipe(
    Effect.map((rpc) => (args: Args) => settledCommand(rpc, (client) => run(client, args))),
  );

export class LoadSnapshotSamples extends Command.Service<LoadSnapshotSamples>()(
  "vscope/LoadSnapshotSamples",
  {
    args: {
      id: Schema.String,
      durationSeconds: Schema.Finite,
      sampleRateHz: Schema.NullOr(Schema.Finite),
    },
    success: Message,
  },
) {
  static readonly layer = this.toLayer((payload) =>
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
  );
}

export class RefreshPorts extends Command.Service<RefreshPorts>()("vscope/RefreshPorts", {
  args: { foreground: Schema.Boolean },
  success: Message,
}) {
  static readonly layer = this.toLayer(
    RuntimeClient.pipe(
      Effect.map(
        (rpc) =>
          ({ foreground }: { readonly foreground: boolean }) =>
            runtimeCommand(
              rpc,
              (client) => client["ports.list"](),
              (ports) =>
                foreground ? Message.PortsLoaded({ ports }) : Message.PortsRescanned({ ports }),
              (message) =>
                foreground
                  ? Message.RefreshPortsFailed({ message })
                  : Message.PortsRescanFailed({ message }),
            ),
      ),
    ),
  );
}

export class ConnectDevice extends Command.Service<ConnectDevice>()("vscope/ConnectDevice", {
  args: { path: Schema.String },
  success: Message,
}) {
  static readonly layer = this.toLayer(
    settled((rpc, { path }: { readonly path: string }) => rpc["device.connect"]({ path })),
  );
}

export class DisconnectDevice extends Command.Service<DisconnectDevice>()(
  "vscope/DisconnectDevice",
  { success: Message },
) {
  static readonly layer = this.toLayer(settled((rpc) => rpc["device.disconnect"]()));
}

export class RunDevice extends Command.Service<RunDevice>()("vscope/RunDevice", {
  success: Message,
}) {
  static readonly layer = this.toLayer(settled((rpc) => rpc["device.run"]()));
}

export class StopDevice extends Command.Service<StopDevice>()("vscope/StopDevice", {
  success: Message,
}) {
  static readonly layer = this.toLayer(settled((rpc) => rpc["device.stop"]()));
}

export class TriggerDevice extends Command.Service<TriggerDevice>()("vscope/TriggerDevice", {
  success: Message,
}) {
  static readonly layer = this.toLayer(settled((rpc) => rpc["device.trigger"]()));
}

export class SaveSnapshot extends Command.Service<SaveSnapshot>()("vscope/SaveSnapshot", {
  args: { label: Schema.String },
  success: Message,
}) {
  static readonly layer = this.toLayer(
    settled((rpc, { label }: { readonly label: string }) => {
      const snapshotLabel = label.trim();
      return rpc["snapshots.capture"](snapshotLabel ? { label: snapshotLabel } : {});
    }),
  );
}

export class DeleteSnapshot extends Command.Service<DeleteSnapshot>()("vscope/DeleteSnapshot", {
  args: { id: PersistentId },
  success: Message,
}) {
  static readonly layer = this.toLayer(
    settled((rpc, { id }: { readonly id: PersistentId }) => rpc["snapshots.delete"]({ id })),
  );
}

export class SetSnapshotFavorite extends Command.Service<SetSnapshotFavorite>()(
  "vscope/SetSnapshotFavorite",
  { args: { id: PersistentId, favorite: Schema.Boolean }, success: Message },
) {
  static readonly layer = this.toLayer(
    settled((rpc, payload: { readonly id: PersistentId; readonly favorite: boolean }) =>
      rpc["snapshots.favorite"](payload),
    ),
  );
}

export class SetTiming extends Command.Service<SetTiming>()("vscope/SetTiming", {
  args: {
    totalDurationSeconds: Schema.Finite,
    preTriggerSeconds: Schema.Finite,
  },
  success: Message,
}) {
  static readonly layer = this.toLayer(
    settled(
      (
        rpc,
        timing: { readonly totalDurationSeconds: number; readonly preTriggerSeconds: number },
      ) => rpc["device.setTiming"](timing),
    ),
  );
}

export class SetTrigger extends Command.Service<SetTrigger>()("vscope/SetTrigger", {
  args: {
    channel: Schema.Int,
    threshold: Schema.Finite,
    mode: TriggerMode,
  },
  success: Message,
}) {
  static readonly layer = this.toLayer(
    settled(
      (
        rpc,
        trigger: {
          readonly channel: number;
          readonly threshold: number;
          readonly mode: TriggerMode;
        },
      ) => rpc["device.setTrigger"](trigger),
    ),
  );
}

// RT writes run without occupying the busy state so the dialog stays live
// while a write is in flight; they settle through their own messages so they
// never clear a concurrent command's busy marker.
export class WriteRtValue extends Command.Service<WriteRtValue>()("vscope/WriteRtValue", {
  args: { index: Schema.Int, value: Schema.Finite },
  success: Message,
}) {
  static readonly layer = this.toLayer(
    RuntimeClient.pipe(
      Effect.map(
        (rpc) =>
          ({ index, value }: { readonly index: number; readonly value: number }) =>
            runtimeCommand(
              rpc,
              (client) => client["device.setRtValue"]({ index, value }),
              () => Message.RtWriteSettled(),
              (message) => Message.RtWriteFailed({ message }),
            ),
      ),
    ),
  );
}

const ChannelMapWrite = Schema.Struct({
  channel: Schema.Int,
  variable: Schema.Int,
});
type ChannelMapWrite = Schema.Schema.Type<typeof ChannelMapWrite>;

export class SetChannelMap extends Command.Service<SetChannelMap>()("vscope/SetChannelMap", {
  args: { writes: Schema.Array(ChannelMapWrite) },
  success: Message,
}) {
  static readonly layer = this.toLayer(
    settled((rpc, { writes }: { readonly writes: ReadonlyArray<ChannelMapWrite> }) =>
      Effect.forEach(
        writes,
        ({ channel, variable }) => rpc["device.setChannelMap"]({ channel, variable }),
        { discard: true },
      ),
    ),
  );
}

export class PatchSettings extends Command.Service<PatchSettings>()("vscope/PatchSettings", {
  args: { patch: RuntimeSettingsPatchRequest },
  success: Message,
}) {
  static readonly layer = this.toLayer(
    settled((rpc, { patch }: { readonly patch: RuntimeSettingsPatchRequest }) =>
      rpc["settings.patch"](patch),
    ),
  );
}

export class ClearActivity extends Command.Service<ClearActivity>()("vscope/ClearActivity", {
  success: Message,
}) {
  static readonly layer = this.toLayer(settled((rpc) => rpc["activity.clear"]()));
}

// Every Command's implementation. They all require the one RuntimeClient,
// which the component provides alongside them.
export const CommandsLive = Layer.mergeAll(
  LoadSnapshotSamples.layer,
  RefreshPorts.layer,
  ConnectDevice.layer,
  DisconnectDevice.layer,
  RunDevice.layer,
  StopDevice.layer,
  TriggerDevice.layer,
  SaveSnapshot.layer,
  DeleteSnapshot.layer,
  SetSnapshotFavorite.layer,
  SetTiming.layer,
  SetTrigger.layer,
  WriteRtValue.layer,
  SetChannelMap.layer,
  PatchSettings.layer,
  ClearActivity.layer,
);

// --- model helpers ----------------------------------------------------------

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

const initialModel = (route: AppRoute): Model => ({
  route,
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

const failLocal = (model: Model, message: string): Model => ({
  ...model,
  busy: null,
  error: message,
});

// A sample download starts once the route names an id and its record is
// known; the route and the snapshots facet can arrive in either order.
const withSampleLoads = (
  model: Model,
): {
  readonly model: Model;
  readonly loads: ReadonlyArray<ReturnType<typeof LoadSnapshotSamples.make>>;
} => {
  if (model.route._tag !== "Snapshots") return { model, loads: [] };
  const pending = routeSnapshotIds(model.route).flatMap((id) => {
    if (model.snapshotLoads[id] !== undefined) return [];
    const record = model.snapshots.find((snapshot) => snapshot.id === id);
    return record ? [{ id, record }] : [];
  });
  if (pending.length === 0) return { model, loads: [] };
  const snapshotLoads = { ...model.snapshotLoads };
  for (const { id } of pending) snapshotLoads[id] = { status: "loading", message: null };
  return {
    model: { ...model, snapshotLoads },
    loads: pending.map(({ id, record }) =>
      LoadSnapshotSamples.make({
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
  if (model.route._tag !== "Snapshots") return snapshots;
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
): { readonly writes: ReadonlyArray<ChannelMapWrite> } | { readonly error: string } => {
  const current = model.config?.channelMap ?? [];
  const variableCount = model.activeDevice?.variables.length ?? 0;
  const writes: Array<ChannelMapWrite> = [];
  for (const [channel, draft] of model.channelMapDraft.entries()) {
    const variable = parseNonNegativeInteger(draft);
    if (variable === null || variable >= variableCount) {
      return { error: `Channel ${channel + 1} must select a valid variable.` };
    }
    if (current[channel] !== variable) writes.push({ channel, variable });
  }
  return { writes };
};

// --- component logic --------------------------------------------------------
//
// Everything but the view, so a story tests every rule with no host. The
// root holds the route: the first arrives through props, later ones as
// RouteChanged from the Router subscription.

const AppDef = Component.define({
  name: "App",
  props: Schema.Struct({ route: AppRoute }),
  model: Model,
  message: Message,
});

export const AppLogic = AppDef.logic({
  init: ($) => $.set(initialModel($.props.route)).run(RefreshPorts.make({ foreground: false })),
  update: {
    RouteChanged: ($, { route }) => {
      const { model, loads } = withSampleLoads({ ...$.model, route });
      return $.set(model).run(...loads);
    },
    SnapshotSamplesLoaded: ($, { id }) =>
      $.evolve({
        snapshotLoads: (loads) => ({ ...loads, [id]: { status: "loaded", message: null } }),
      }),
    SnapshotSamplesFailed: ($, { id, message }) =>
      $.evolve({
        snapshotLoads: (loads) => ({ ...loads, [id]: { status: "failed", message } }),
      }),
    SnapshotCompareToggled: ($, { id }) => {
      const model = $.model;
      if (model.compareSelection.includes(id)) {
        return $.evolve({
          compareSelection: (selection) => selection.filter((entry) => entry !== id),
        });
      }
      // The view disables incompatible checkboxes, so this guard only holds
      // the invariant; an incompatible id is a no-op rather than an error.
      const candidate = model.snapshots.find((snapshot) => snapshot.id === id);
      const anchor = model.snapshots.find((snapshot) => snapshot.id === model.compareSelection[0]);
      return !candidate || (anchor && !snapshotsCompatible(anchor, candidate))
        ? model
        : $.evolve({ compareSelection: (selection) => [...selection, id] });
    },
    SnapshotDeleteToggled: ($, { id }) =>
      $.evolve({ snapshotDeleteCandidate: (candidate) => (candidate === id ? null : id) }),
    SnapshotDeleteConfirmed: ($, { id }) =>
      $.evolve({ snapshotDeleteCandidate: null, busy: "deleteSnapshot", error: null }).run(
        DeleteSnapshot.make({ id }),
      ),
    SnapshotFavoriteChanged: ($, { id, favorite }) =>
      $.evolve({ busy: "favoriteSnapshot", error: null }).run(
        SetSnapshotFavorite.make({ id, favorite }),
      ),
    AppChanged: ($, { app }) => {
      const model = $.model;
      return $.evolve({
        app,
        selectedPort: nextSelectedPort(
          model.selectedPort,
          model.activeDevice,
          app.settings.lastDevicePath,
        ),
        linkUp: true,
        settingsDraft:
          model.openMenu === "settings" ? model.settingsDraft : settingsDraftFrom(app.settings),
      });
    },
    PortsLoaded: ($, { ports }) => {
      const model = $.model;
      const refreshSettled = model.busy === "refresh";
      return $.evolve({
        ports,
        selectedPort: nextSelectedPort(
          model.selectedPort,
          model.activeDevice,
          model.app?.settings.lastDevicePath ?? null,
        ),
        linkUp: true,
        busy: refreshSettled ? null : model.busy,
        error: refreshSettled ? null : model.error,
      });
    },
    PortsRescanned: ($, { ports }) =>
      $.evolve({
        ports,
        selectedPort: nextSelectedPort(
          $.model.selectedPort,
          $.model.activeDevice,
          $.model.app?.settings.lastDevicePath ?? null,
        ),
        linkUp: true,
      }),
    ActiveDeviceChanged: ($, { device }) => {
      const model = $.model;
      const connectionLost = model.activeDevice?.connected === true && device?.connected !== true;
      const next = $.evolve({
        activeDevice: device,
        selectedPort: device?.path ?? model.selectedPort,
        status: connectionLost ? null : model.status,
        frame: connectionLost ? null : model.frame,
        linkUp: true,
      });
      return connectionLost ? next.run(RefreshPorts.make({ foreground: false })) : next;
    },
    DeviceConfigChanged: ($, { config }) => modelWithConfig($.model, config),
    SnapshotsChanged: ($, { snapshots }) => {
      const model = $.model;
      const visibleSnapshots = withLoadedViewerSnapshots(model, snapshots);
      const { model: next, loads } = withSampleLoads({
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
      return $.set(next).run(...loads);
    },
    DeviceStatusReceived: ($, { status }) => $.evolve({ status, linkUp: true }),
    FrameReceived: ($, { frame }) => $.evolve({ frame }),
    RuntimeLinkDown: ($) => $.evolve({ linkUp: false }),
    SystemThemeChanged: ($, { dark }) => $.evolve({ systemDark: dark }),
    CommandSettled: ($) => $.evolve({ busy: null, error: null }),
    RtWriteSettled: ($) => $.evolve({ error: null }),
    RtWriteFailed: ($, { message }) => $.evolve({ error: message }),
    RefreshPortsFailed: ($, { message }) =>
      $.model.busy === "refresh" ? $.evolve({ busy: null, error: message }) : $.model,
    PortsRescanFailed: ($, { message }) =>
      $.model.busy === null ? $.evolve({ error: message }) : $.model,
    RuntimeCommandFailed: ($, { message }) => $.evolve({ busy: null, error: message }),
    ActivityClearRequested: ($) =>
      $.evolve({ busy: "clearActivity", error: null }).run(ClearActivity.make()),
    MenuToggled: ($, { menu }) => {
      const model = $.model;
      const opening = model.openMenu !== menu;
      const next = $.evolve({
        openMenu: opening ? menu : null,
        snapshotLabelDraft: opening && menu === "saveSnapshot" ? "" : model.snapshotLabelDraft,
        settingsDraft:
          opening && menu === "settings" && model.app
            ? settingsDraftFrom(model.app.settings)
            : model.settingsDraft,
      });
      return opening && menu === "ports"
        ? next.run(RefreshPorts.make({ foreground: false }))
        : next;
    },
    MenuClosed: ($) => $.evolve({ openMenu: null, snapshotDeleteCandidate: null }),
    SelectedPortChanged: ($, { path }) =>
      $.model.activeDevice?.connected === true && $.model.activeDevice.path !== path
        ? $.evolve({ selectedPort: path, openMenu: null, busy: "connect", error: null }).run(
            ConnectDevice.make({ path }),
          )
        : $.evolve({ selectedPort: path, openMenu: null }),
    TimingTotalChanged: ($, { value }) => $.evolve({ timingTotalSecondsDraft: value }),
    TimingPreTriggerChanged: ($, { value }) => $.evolve({ timingPreTriggerSecondsDraft: value }),
    TriggerChannelChanged: ($, { value }) => $.evolve({ triggerChannelDraft: value }),
    TriggerThresholdChanged: ($, { value }) => $.evolve({ triggerThresholdDraft: value }),
    TriggerModeChanged: ($, { mode }) => $.evolve({ triggerModeDraft: mode }),
    RtValueChanged: ($, { index, value }) =>
      $.evolve({
        rtValueDrafts: (drafts) => drafts.map((draft, entry) => (entry === index ? value : draft)),
      }),
    RtValueCommitted: ($, { index, value }) => {
      const model = $.model;
      const seed = String(new Map(model.config?.rtValues ?? []).get(index) ?? "");
      const withDraft = (draft: string): Model => ({
        ...model,
        rtValueDrafts: model.rtValueDrafts.map((entry, position) =>
          position === index ? draft : entry,
        ),
      });
      if (value.trim() === "") return withDraft(seed);
      const parsed = parseFinite(value);
      if (parsed === null) return { ...model, error: `RT ${index + 1} must be a number.` };
      const normalized = withDraft(String(parsed));
      return String(parsed) === seed
        ? normalized
        : $.set({ ...normalized, error: null }).run(WriteRtValue.make({ index, value: parsed }));
    },
    ChannelMapChanged: ($, { channel, value }) =>
      $.evolve({
        channelMapDraft: (drafts) =>
          drafts.map((draft, entry) => (entry === channel ? value : draft)),
      }),
    SnapshotLabelChanged: ($, { value }) => $.evolve({ snapshotLabelDraft: value }),
    SettingsTextChanged: ($, { field, value }) =>
      $.evolve({ settingsDraft: (draft) => updateSettingsText(draft, field, value) }),
    SettingsThemeChanged: ($, { theme }) =>
      $.evolve({ settingsDraft: (draft) => ({ ...draft, theme }) }),
    SettingsDataBitsChanged: ($, { dataBits }) =>
      $.evolve({ settingsDraft: (draft) => ({ ...draft, dataBits }) }),
    SettingsStopBitsChanged: ($, { stopBits }) =>
      $.evolve({ settingsDraft: (draft) => ({ ...draft, stopBits }) }),
    SettingsParityChanged: ($, { parity }) =>
      $.evolve({ settingsDraft: (draft) => ({ ...draft, parity }) }),
    SettingsDtrToggled: ($) =>
      $.evolve({ settingsDraft: (draft) => ({ ...draft, dtr: !draft.dtr }) }),
    SettingsRtsToggled: ($) =>
      $.evolve({ settingsDraft: (draft) => ({ ...draft, rts: !draft.rts }) }),
    SettingsApplyRequested: ($) => {
      const result = settingsPatchFrom($.model.settingsDraft);
      return "error" in result
        ? failLocal($.model, result.error)
        : $.evolve({ openMenu: null, busy: "saveSettings", error: null }).run(
            PatchSettings.make({ patch: result.patch }),
          );
    },
    RefreshPortsRequested: ($) =>
      $.evolve({ busy: "refresh", error: null }).run(RefreshPorts.make({ foreground: true })),
    ConnectRequested: ($) =>
      $.model.selectedPort
        ? $.evolve({ openMenu: null, busy: "connect", error: null }).run(
            ConnectDevice.make({ path: $.model.selectedPort }),
          )
        : failLocal($.model, "Select a serial port before connecting."),
    DisconnectRequested: ($) =>
      $.evolve({ busy: "disconnect", error: null }).run(DisconnectDevice.make()),
    RunRequested: ($) => $.evolve({ busy: "run", error: null }).run(RunDevice.make()),
    StopRequested: ($) => $.evolve({ busy: "stop", error: null }).run(StopDevice.make()),
    TriggerRequested: ($) => $.evolve({ busy: "trigger", error: null }).run(TriggerDevice.make()),
    SaveSnapshotRequested: ($) =>
      $.model.snapshotLabelDraft.trim() === ""
        ? failLocal($.model, "Enter a snapshot name.")
        : $.evolve({
            openMenu: null,
            snapshotLabelDraft: "",
            busy: "saveSnapshot",
            error: null,
          }).run(SaveSnapshot.make({ label: $.model.snapshotLabelDraft })),
    SetTimingRequested: ($) => {
      const totalDurationSeconds = parseFinite($.model.timingTotalSecondsDraft);
      const preTriggerSeconds = parseFinite($.model.timingPreTriggerSecondsDraft);
      if (totalDurationSeconds === null || totalDurationSeconds <= 0) {
        return failLocal($.model, "Total duration must be a positive number.");
      }
      if (preTriggerSeconds === null || preTriggerSeconds < 0) {
        return failLocal($.model, "Pre-trigger must be zero or greater.");
      }
      return $.evolve({ openMenu: null, busy: "setTiming", error: null }).run(
        SetTiming.make({ totalDurationSeconds, preTriggerSeconds }),
      );
    },
    SetTriggerRequested: ($) => {
      const channel = parseNonNegativeInteger($.model.triggerChannelDraft);
      const threshold = parseFinite($.model.triggerThresholdDraft);
      if (channel === null) {
        return failLocal($.model, "Trigger channel must be a non-negative integer.");
      }
      if (threshold === null) {
        return failLocal($.model, "Trigger threshold must be a number.");
      }
      return $.evolve({ openMenu: null, busy: "setTrigger", error: null }).run(
        SetTrigger.make({ channel, threshold, mode: $.model.triggerModeDraft }),
      );
    },
    SetChannelMapRequested: ($) => {
      const result = changedChannelMap($.model);
      if ("error" in result) return failLocal($.model, result.error);
      if (result.writes.length === 0) return $.evolve({ openMenu: null, error: null });
      return $.evolve({ openMenu: null, busy: "setChannelMap", error: null }).run(
        SetChannelMap.make({ writes: result.writes }),
      );
    },
  },
  head: ({ model }) => [
    Head.title(model.route._tag === "Snapshots" ? "vscope · snapshots" : "vscope"),
  ],
});
