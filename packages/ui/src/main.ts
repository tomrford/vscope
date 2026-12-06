import {
  SerialParity,
  Theme,
  TriggerMode,
  type PersistentId,
  type RuntimePortInfo,
  type SnapshotRecord,
} from "@vscope/shared";
import { Effect, Layer, Match, Option, Schema, type Scope } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Mount, type View } from "effect/ui";
import { Html } from "effect/ui/html";

import { RuntimeClientLive } from "./client.ts";
import {
  AppLogic,
  CommandsLive,
  Message,
  daemonState,
  deviceState,
  resolvedTheme,
  runtimeLink,
  viewerSnapshots,
  type AppQueries,
  type Daemon,
  type MenuId,
  type Model,
  type RuntimeLink,
  type SettingsTextField,
  type ViewerSnapshot,
} from "./model.ts";
import { acquireLivePlot, channelColor, releaseLivePlot } from "./liveplot.ts";
import { QueriesLive, type RuntimeLinkLost } from "./queries.ts";
import { AppRoute, liveHref, notFoundPath, snapshotsHref, type NotFoundRoute } from "./route.ts";
import {
  acquireSnapshotPlot,
  partitionByCompatibility,
  releaseSnapshotPlot,
  snapshotChannelLabels,
  snapshotsCompatible,
} from "./snapshotplot.ts";
import { appStyles, sx } from "./styles.ts";
import { subscriptions } from "./subscriptions.ts";
import { darkColors, darkShadows } from "./theme.stylex.ts";

type H = Html.H<Message>;
// What the view draws from: the Model, the daemon state read from the facet
// queries, and the link those queries report.
type ViewState = Model & Daemon & { readonly link: RuntimeLink };
// A plot mount's body holds its engine in the element's Scope, which the
// runtime provides.
type Content = View.Content<Message, Scope.Scope>;
type ButtonVariant = "default" | "primary" | "run" | "stop" | "active";
type ControlWidth = keyof typeof controlWidths;

const triggerModes: ReadonlyArray<TriggerMode> = TriggerMode.literals;
const themes: ReadonlyArray<Theme> = Theme.literals;
const parities: ReadonlyArray<SerialParity> = SerialParity.literals;

// The canvases are drawn by the liveplot engine, not from the Model: each
// mount owns one engine for as long as its canvas is in the document.
const AttachLivePlot = Mount.make(
  "AttachLivePlot",
  { args: { channel: Schema.Int } },
  (canvas: HTMLCanvasElement, { channel }) =>
    Effect.acquireRelease(acquireLivePlot(canvas, channel), releaseLivePlot).pipe(
      Effect.as(Component.noop),
    ),
);

export const AttachSnapshotPlot = Mount.make(
  "AttachSnapshotPlot",
  { args: { channel: Schema.Int } },
  (canvas: HTMLCanvasElement, { channel }) =>
    Effect.acquireRelease(acquireSnapshotPlot(canvas, channel), releaseSnapshotPlot).pipe(
      Effect.as(Component.noop),
    ),
);

const isConnected = (model: ViewState): boolean =>
  model.linkUp && model.activeDevice?.connected === true;
const isBusy = (model: ViewState): boolean => model.busy !== null;
const canRun = (model: ViewState): boolean =>
  isConnected(model) && deviceState(model) === "halted" && !isBusy(model);
const canStop = (model: ViewState): boolean => {
  const state = deviceState(model);
  return isConnected(model) && (state === "running" || state === "acquiring") && !isBusy(model);
};
const canTrigger = (model: ViewState): boolean =>
  isConnected(model) && deviceState(model) === "running" && !isBusy(model);
const canConfigure = (model: ViewState): boolean =>
  isConnected(model) && deviceState(model) === "halted" && !isBusy(model);
const canConfigureTrigger = (model: ViewState): boolean => {
  const state = deviceState(model);
  return isConnected(model) && (state === "halted" || state === "running") && !isBusy(model);
};
const canWriteRt = (model: ViewState): boolean => isConnected(model) && !isBusy(model);
const canSnapshot = (model: ViewState): boolean =>
  isConnected(model) && model.status?.snapshotValid === true && !isBusy(model);

// Fixed widths keep the dock from reflowing as device-derived labels change.
const controlWidths = {
  runStop: appStyles.controlRunStop,
  triggerAction: appStyles.controlTriggerAction,
  timebase: appStyles.controlTimebase,
  trigger: appStyles.controlTrigger,
  channels: appStyles.controlChannels,
  rt: appStyles.controlRt,
  snapshots: appStyles.controlSnapshots,
  save: appStyles.controlSave,
} as const;

const viewButton = (
  h: H,
  label: string,
  onClick: Message,
  options: {
    readonly variant?: ButtonVariant;
    readonly disabled?: boolean;
    readonly small?: boolean;
    readonly title?: string;
    readonly width?: ControlWidth | undefined;
    readonly leading?: Content | undefined;
    readonly busy?: boolean;
  } = {},
): Content =>
  sx(
    h.button
      .attr("type", "button")
      .on("click", onClick)
      .disabled(options.disabled ?? false)
      .attr("aria-busy", options.busy ? "true" : undefined)
      .attr("title", options.title || undefined),
    appStyles.controlShape,
    appStyles.btn,
    options.small && appStyles.btnSmall,
    options.variant === "primary" && appStyles.btnPrimary,
    options.variant === "run" && appStyles.btnRun,
    options.variant === "stop" && appStyles.btnStop,
    options.variant === "active" && appStyles.btnActive,
    options.width ? controlWidths[options.width] : null,
  ).children(options.leading ?? null, sx(h.span, appStyles.controlLabel).children(label));

const viewField = (
  h: H,
  label: string,
  value: string,
  onInput: (value: string) => Message,
  options: { readonly placeholder?: string; readonly disabled?: boolean } = {},
): Content =>
  sx(h.label, appStyles.field).children(
    sx(h.span, appStyles.fieldLabel).children(label),
    sx(h.input.attr("type", "number"), appStyles.controlShape, appStyles.input)
      .value(value)
      .on("input", ({ value }) => onInput(value))
      .disabled(options.disabled ?? false)
      .attr("placeholder", options.placeholder ?? ""),
  );

const viewHeader = (model: ViewState, h: H): Content =>
  sx(h.header, appStyles.header).children(
    viewLiveBrand(model, h),
    sx(h.div, appStyles.spacer),
    viewConnection(model, h),
    viewActivityMenuButton(model, h),
    viewMenuButton(model, h, "settings", "Settings", viewSettingsDialog, {
      requiresDevice: false,
    }),
  );

const viewConnection = (model: ViewState, h: H): Content => {
  const active = model.activeDevice;
  const selectedPort = model.ports.find((port) => port.path === model.selectedPort);
  const selectedIsActive = active?.path === model.selectedPort;
  const connectedToSelection = active?.connected === true && selectedIsActive;
  const actionLabel = connectedToSelection
    ? "Disconnect"
    : active && selectedIsActive
      ? "Reconnect"
      : "Connect";
  const action = connectedToSelection ? Message.DisconnectRequested() : Message.ConnectRequested();
  const selectorLabel = selectedIsActive
    ? `${active.deviceName} · ${model.selectedPort}`
    : selectedPort
      ? portLabel(selectedPort.path, selectedPort.manufacturer)
      : model.selectedPort || "Select port";

  return sx(h.div, appStyles.cluster).children(
    sx(h.div, appStyles.popoverAnchor).children(
      sx(
        h.button
          .attr("type", "button")
          .on("click", Message.MenuToggled({ menu: "ports" }))
          .disabled(!model.linkUp || isBusy(model))
          .attr("title", model.selectedPort || "Select a serial port"),
        appStyles.controlShape,
        appStyles.btn,
        appStyles.btnSmall,
        appStyles.portSelector,
        model.openMenu === "ports" && appStyles.btnActive,
      ).children(selectorLabel),
      model.openMenu === "ports" ? viewPortsPopover(model, h) : null,
    ),
    viewButton(h, actionLabel, action, {
      variant: connectedToSelection ? "default" : "primary",
      small: true,
      disabled: !model.linkUp || isBusy(model) || model.selectedPort === "",
    }),
  );
};

const viewPortsPopover = (model: ViewState, h: H): Content =>
  sx(h.div, appStyles.portsPopover).children(
    sx(h.div, appStyles.popoverHeader).children(
      sx(h.span, appStyles.cardTitle).children("Available ports"),
      viewButton(h, "Refresh", Message.RefreshPortsRequested(), {
        small: true,
        disabled: isBusy(model),
      }),
    ),
    sx(h.div, appStyles.portsTableWrap).children(
      sx(h.table, appStyles.table, appStyles.portsTable).children(
        h.thead(
          h.tr(
            ["Port", "Manufacturer", "USB ID", "Serial"].map((label) =>
              sx(h.th, appStyles.tableHead).children(label),
            ),
          ),
        ),
        h.tbody(
          model.ports.length === 0
            ? h.tr(
                sx(h.td.attr("colspan", "4"), appStyles.portsEmpty).children(
                  "No serial ports found.",
                ),
              )
            : model.ports.map((port) => viewPortRow(model, port, h)),
        ),
      ),
    ),
  );

const viewPortRow = (model: ViewState, port: RuntimePortInfo, h: H): Content => {
  const selected = model.selectedPort === port.path;
  return sx(
    h.tr.key(port.path),
    appStyles.tableRow,
    appStyles.portRow,
    selected && appStyles.portRowSelected,
  ).children(
    sx(h.td, appStyles.tableCell).children(
      sx(
        h.button
          .attr("type", "button")
          .on("click", Message.SelectedPortChanged({ path: port.path }))
          .disabled(isBusy(model)),
        appStyles.controlShape,
        appStyles.portChoice,
        selected && appStyles.portChoiceSelected,
      ).children(port.path),
    ),
    sx(h.td, appStyles.tableCell).children(port.manufacturer ?? "—"),
    sx(h.td, appStyles.tableCell).children(usbId(port)),
    sx(h.td, appStyles.tableCell).children(port.serialNumber ?? "—"),
  );
};

const usbId = (port: RuntimePortInfo): string =>
  port.vendorId || port.productId ? `${port.vendorId ?? "—"}:${port.productId ?? "—"}` : "—";

type Tone = "run" | "acquire" | "halt" | "fault" | "idle";

type Descriptor = { readonly label: string; readonly tone: Tone };

// A lost link is the facet queries' failure; the device state below it is
// stale until they deliver again.
const stateDescriptor = (model: ViewState): Descriptor =>
  AsyncResult.match(model.link, {
    onInitial: (): Descriptor => ({ label: "Disconnected", tone: "idle" }),
    onFailure: (): Descriptor => ({ label: "Runtime link lost", tone: "fault" }),
    onSuccess: () => deviceDescriptor(model),
  });

const deviceDescriptor = (model: ViewState): Descriptor => {
  if (!isConnected(model)) return { label: "Disconnected", tone: "idle" };
  const state = deviceState(model);
  if (state === null) return { label: "Connecting", tone: "idle" };
  return Match.value(state).pipe(
    Match.withReturnType<Descriptor>(),
    Match.when("running", () => ({ label: "Running", tone: "run" })),
    Match.when("acquiring", () => ({ label: "Acquiring", tone: "acquire" })),
    Match.when("halted", () => ({ label: "Halted", tone: "halt" })),
    Match.when("misconfigured", () => ({ label: "Misconfigured", tone: "fault" })),
    Match.exhaustive,
  );
};

const toneStyle = (tone: Tone) =>
  tone === "run"
    ? appStyles.stateRun
    : tone === "acquire"
      ? appStyles.stateAcquire
      : tone === "fault"
        ? appStyles.stateFault
        : tone === "halt"
          ? appStyles.stateHalt
          : appStyles.stateIdle;

const viewScreen = (model: ViewState, h: H): Content => {
  const channelMap = model.config?.channelMap ?? [];
  const variables = model.activeDevice?.variables ?? [];
  const channelCount = Math.max(channelMap.length, model.activeDevice?.info?.channelCount ?? 0);

  return sx(h.div, appStyles.screen).children(
    channelCount === 0
      ? sx(h.div, appStyles.plotEmpty).children("Connect a device to stream live channels.")
      : Array.from({ length: channelCount }, (_, channel) => {
          const variableIndex = channelMap[channel];
          const label =
            variableIndex === undefined
              ? "Unassigned"
              : (variables[variableIndex] ?? `Variable ${variableIndex + 1}`);
          return sx(h.section.key(String(channel)), appStyles.signalRow).children(
            sx(h.div, appStyles.plotViewport).children(
              sx(h.div, appStyles.plotLegend)
                .style({ color: channelColor(channel) })
                .children(`${channel + 1}. ${label}`),
              sx(
                h.canvas
                  .attr("aria-label", `Live channel ${channel + 1}: ${label}`)
                  .onMount(AttachLivePlot({ channel })),
                appStyles.plotCanvas,
              ),
            ),
          );
        }),
  );
};

const viewActivityPopover = (model: ViewState, h: H): Content => {
  const activity = model.app?.activity ?? [];
  return sx(
    h.div.attr("role", "dialog").attr("aria-label", "Runtime activity"),
    appStyles.popoverPanel,
    appStyles.activityPopover,
  ).children(
    sx(h.div, appStyles.popoverHeader).children(
      h.div(
        sx(h.span, appStyles.cardTitle).children("Activity"),
        sx(h.p, appStyles.activityHint).children("Runtime warnings and errors · newest first"),
      ),
      viewButton(h, "Clear", Message.ActivityClearRequested(), {
        small: true,
        disabled: activity.length === 0 || isBusy(model),
      }),
    ),
    activity.length === 0
      ? sx(h.div, appStyles.activityEmpty).children("No warnings or errors.")
      : sx(h.div.attr("role", "list"), appStyles.activityList).children(
          activity.map((entry) =>
            sx(h.div.key(entry.id).attr("role", "listitem"), appStyles.activityEntry).children(
              sx(h.div, appStyles.activityEntryHeader).children(
                sx(
                  h.span,
                  appStyles.activityLevel,
                  entry.level === "error"
                    ? appStyles.activityLevelError
                    : appStyles.activityLevelWarning,
                ).children(entry.level),
                sx(h.time.attr("datetime", entry.createdAt), appStyles.activityTime).children(
                  formatDate(entry.createdAt),
                ),
              ),
              sx(h.p, appStyles.activityMessage).children(entry.message),
            ),
          ),
        ),
  );
};

const viewActivityMenuButton = (model: ViewState, h: H): Content => {
  const activity = model.app?.activity ?? [];
  const count = activity.length;
  const open = model.openMenu === "activity";
  const label = count === 0 ? "Activity" : `Activity, ${count} ${count === 1 ? "event" : "events"}`;
  return sx(h.div, appStyles.popoverAnchor).children(
    sx(
      h.button
        .attr("type", "button")
        .on("click", Message.MenuToggled({ menu: "activity" }))
        .attr("aria-label", label)
        .attr("aria-expanded", open ? "true" : "false")
        .attr("aria-haspopup", "dialog")
        .attr("title", label),
      appStyles.controlShape,
      appStyles.btn,
      open && appStyles.btnActive,
      appStyles.activityButton,
    ).children(
      "Activity",
      count > 0
        ? sx(
            h.span,
            appStyles.activityBadge,
            activity.some((entry) => entry.level === "error")
              ? null
              : appStyles.activityBadgeWarning,
          ).children(count > 99 ? "99+" : String(count))
        : null,
    ),
    open ? viewActivityPopover(model, h) : null,
  );
};

const viewRunStopButton = (model: ViewState, h: H): Content => {
  const state = deviceState(model);
  const stopsDevice = state === "running" || state === "acquiring";
  return stopsDevice
    ? viewButton(h, "Stop", Message.StopRequested(), {
        variant: "stop",
        disabled: !canStop(model),
        width: "runStop",
      })
    : viewButton(h, "Run", Message.RunRequested(), {
        variant: "run",
        disabled: !canRun(model),
        width: "runStop",
      });
};

const viewDock = (model: ViewState, h: H): Content =>
  sx(h.div, appStyles.dock).children(
    sx(h.div, appStyles.dockGroup).children(
      viewRunStopButton(model, h),
      viewButton(h, "Trigger", Message.TriggerRequested(), {
        disabled: !canTrigger(model),
        title: "Force a capture while running",
        width: "triggerAction",
      }),
    ),
    sx(h.div, appStyles.dockDivider),
    sx(h.div, appStyles.dockGroup).children(
      viewMenuButton(model, h, "timing", timebaseButtonLabel(model), viewTimingPopover, {
        disabled: !canConfigure(model),
        width: "timebase",
      }),
      viewMenuButton(model, h, "trigger", triggerButtonLabel(model), viewTriggerPopover, {
        disabled: !canConfigureTrigger(model),
        width: "trigger",
      }),
      viewMenuButton(model, h, "channels", "Channels", viewChannelsPopover, {
        disabled: !canConfigure(model),
        width: "channels",
      }),
      viewMenuButton(model, h, "rt", "RT buffers", viewRtDialog, { width: "rt" }),
      viewMenuButton(model, h, "snapshots", "Snapshots", viewSnapshotsDialog, {
        requiresDevice: false,
        width: "snapshots",
      }),
      viewMenuButton(
        model,
        h,
        "saveSnapshot",
        model.busy === "saveSnapshot" ? "Saving…" : "Save snapshot",
        viewSaveSnapshotPopover,
        {
          disabled: !canSnapshot(model),
          width: "save",
          leading:
            model.busy === "saveSnapshot"
              ? sx(h.span.attr("aria-hidden", "true"), appStyles.spinner)
              : undefined,
          busy: model.busy === "saveSnapshot",
        },
      ),
    ),
  );

const viewMenuButton = (
  model: ViewState,
  h: H,
  menu: MenuId,
  label: string,
  panel: (model: ViewState, h: H) => Content,
  options: {
    readonly requiresDevice?: boolean;
    readonly disabled?: boolean;
    readonly width?: ControlWidth;
    readonly leading?: Content | undefined;
    readonly busy?: boolean;
  } = {},
): Content => {
  const requiresDevice = options.requiresDevice ?? true;
  return sx(h.div, appStyles.popoverAnchor).children(
    viewButton(h, label, Message.MenuToggled({ menu }), {
      variant: model.openMenu === menu ? "active" : "default",
      disabled: (options.disabled ?? false) || (requiresDevice && !isConnected(model)),
      width: options.width,
      leading: options.leading,
      busy: options.busy ?? false,
    }),
    model.openMenu === menu ? panel(model, h) : null,
  );
};

const viewPopoverHeader = (h: H, title: string, meta: string): Content =>
  sx(h.div, appStyles.popoverHeader).children(
    sx(h.span, appStyles.cardTitle).children(title),
    sx(h.span, appStyles.cardMeta).children(meta),
  );

const viewTimingPopover = (model: ViewState, h: H): Content =>
  sx(h.div, appStyles.popoverPanel).children(
    viewPopoverHeader(h, "Timebase", "seconds"),
    sx(h.div, appStyles.popoverRow).children(
      viewField(h, "Total", model.timingTotalSecondsDraft, (value) =>
        Message.TimingTotalChanged({ value }),
      ),
      viewField(h, "Pre-trigger", model.timingPreTriggerSecondsDraft, (value) =>
        Message.TimingPreTriggerChanged({ value }),
      ),
    ),
    viewButton(h, "Apply", Message.SetTimingRequested(), {
      variant: "primary",
      disabled: !canConfigure(model),
      title: "Editable while halted",
    }),
  );

const viewTriggerPopover = (model: ViewState, h: H): Content => {
  const channelMap = model.config?.channelMap ?? [];
  const variables = model.activeDevice?.variables ?? [];
  return sx(h.div, appStyles.popoverPanel).children(
    viewPopoverHeader(h, "Trigger", model.config?.trigger?.mode ?? "not set"),
    sx(h.label, appStyles.field).children(
      sx(h.span, appStyles.fieldLabel).children("Channel"),
      sx(h.select, appStyles.controlShape, appStyles.select)
        .value(model.triggerChannelDraft)
        .on("change", ({ value }) => Message.TriggerChannelChanged({ value }))
        .children(
          channelMap.map((variableIndex, channel) =>
            h.option
              .key(String(channel))
              .attr("value", String(channel))
              .selected(String(channel) === model.triggerChannelDraft)
              .children(
                `${channel + 1} — ${variables[variableIndex] ?? `Variable ${variableIndex + 1}`}`,
              ),
          ),
        ),
    ),
    viewField(h, "Threshold", model.triggerThresholdDraft, (value) =>
      Message.TriggerThresholdChanged({ value }),
    ),
    sx(h.label, appStyles.field).children(
      sx(h.span, appStyles.fieldLabel).children("Mode"),
      sx(h.select, appStyles.controlShape, appStyles.select)
        .value(model.triggerModeDraft)
        .on("change", ({ value }) => Message.TriggerModeChanged({ mode: parseTriggerMode(value) }))
        .children(
          triggerModes.map((mode) =>
            h.option
              .key(mode)
              .attr("value", mode)
              .selected(mode === model.triggerModeDraft)
              .children(mode),
          ),
        ),
    ),
    viewButton(h, "Apply", Message.SetTriggerRequested(), {
      variant: "primary",
      disabled: !canConfigureTrigger(model),
      title: "Editable while halted or running",
    }),
  );
};

const viewChannelsPopover = (model: ViewState, h: H): Content => {
  const variables = model.activeDevice?.variables ?? [];
  return sx(h.div, appStyles.popoverPanel, appStyles.popoverWide).children(
    viewPopoverHeader(h, "Channel map", `${model.channelMapDraft.length} channels`),
    sx(h.div, appStyles.popoverList).children(
      model.channelMapDraft.map((value, channel) =>
        sx(h.label.key(String(channel)), appStyles.mappingRow).children(
          sx(h.span, appStyles.mappingIndex).children(`Channel ${channel + 1}`),
          sx(h.select, appStyles.controlShape, appStyles.select)
            .value(value)
            .on("change", ({ value: next }) => Message.ChannelMapChanged({ channel, value: next }))
            .disabled(!canConfigure(model))
            .children(
              variables.map((name, variable) =>
                h.option
                  .key(String(variable))
                  .attr("value", String(variable))
                  .selected(String(variable) === value)
                  .children(name || `Variable ${variable + 1}`),
              ),
            ),
        ),
      ),
    ),
    viewButton(h, "Apply channel map", Message.SetChannelMapRequested(), {
      variant: "primary",
      disabled: !canConfigure(model),
    }),
  );
};

const viewRtDialog = (model: ViewState, h: H): Content => {
  const labels = model.activeDevice?.rtLabels ?? [];
  return sx(h.section, appStyles.dialog).children(
    sx(h.div, appStyles.dialogHeader).children(
      h.div(
        sx(h.h2, appStyles.dialogTitle).children("RT buffers"),
        sx(h.p, appStyles.helperText).children(
          "Each value writes to the device as soon as the field is committed",
        ),
      ),
      viewButton(h, "Close", Message.MenuClosed(), { small: true }),
    ),
    model.rtValueDrafts.length === 0
      ? sx(h.div, appStyles.tableEmpty).children("The connected device exposes no RT buffers.")
      : sx(h.div, appStyles.rtGrid).children(
          model.rtValueDrafts.map((value, index) =>
            sx(h.label.key(String(index)), appStyles.field).children(
              sx(h.span, appStyles.fieldLabel).children(labels[index] || `RT ${index + 1}`),
              sx(h.input.attr("type", "number"), appStyles.controlShape, appStyles.input)
                .value(value)
                .on("input", ({ value: next }) => Message.RtValueChanged({ index, value: next }))
                .on("change", ({ value: next }) => Message.RtValueCommitted({ index, value: next }))
                .disabled(!canWriteRt(model)),
            ),
          ),
        ),
  );
};

const viewSettingsSelect = (
  h: H,
  label: string,
  value: string,
  options: ReadonlyArray<{ readonly value: string; readonly label: string }>,
  onChange: (value: string) => Message,
): Content =>
  sx(h.label, appStyles.field).children(
    sx(h.span, appStyles.fieldLabel).children(label),
    sx(h.select, appStyles.controlShape, appStyles.select)
      .value(value)
      .on("change", ({ value: next }) => onChange(next))
      .children(
        options.map((option) =>
          h.option
            .key(option.value)
            .attr("value", option.value)
            .selected(option.value === value)
            .children(option.label),
        ),
      ),
  );

const viewSettingsTextField = (
  h: H,
  label: string,
  field: SettingsTextField,
  value: string,
  type: "number" | "text" = "number",
): Content =>
  sx(h.label, appStyles.field).children(
    sx(h.span, appStyles.fieldLabel).children(label),
    sx(h.input.attr("type", type), appStyles.controlShape, appStyles.input)
      .value(value)
      .on("input", ({ value: next }) => Message.SettingsTextChanged({ field, value: next })),
  );

const viewSettingsCheckbox = (h: H, label: string, checked: boolean, onClick: Message): Content =>
  sx(h.label, appStyles.checkboxField).children(
    h.input.attr("type", "checkbox").checked(checked).on("click", onClick),
    h.span(label),
  );

const viewSettingsSection = (h: H, title: string, content: ReadonlyArray<Content>): Content =>
  sx(h.section, appStyles.settingsSection).children(
    sx(h.h3, appStyles.settingsSectionTitle).children(title),
    content,
  );

const viewSettingsDialog = (model: ViewState, h: H): Content => {
  const draft = model.settingsDraft;
  return sx(h.section, appStyles.dialog).children(
    sx(h.div, appStyles.dialogHeader).children(
      h.div(
        sx(h.h2, appStyles.dialogTitle).children("Settings"),
        sx(h.p, appStyles.helperText).children(
          "Runtime defaults are stored locally and used by the daemon.",
        ),
      ),
      sx(h.div, appStyles.cluster).children(
        viewButton(h, "Cancel", Message.MenuClosed(), { small: true }),
        viewButton(h, "Apply", Message.SettingsApplyRequested(), {
          variant: "primary",
          small: true,
          disabled: isBusy(model),
        }),
      ),
    ),
    sx(h.div, appStyles.settingsGrid).children(
      viewSettingsSection(h, "Appearance", [
        viewSettingsSelect(
          h,
          "Theme",
          draft.theme,
          themes.map((theme) => ({
            value: theme,
            label: theme[0]?.toUpperCase() + theme.slice(1),
          })),
          (value) => Message.SettingsThemeChanged({ theme: parseTheme(value) }),
        ),
      ]),
      viewSettingsSection(h, "Live view", [
        viewSettingsTextField(
          h,
          "Buffer duration (seconds)",
          "bufferDurationSeconds",
          draft.bufferDurationSeconds,
        ),
      ]),
      viewSettingsSection(h, "Default serial connection", [
        sx(h.p, appStyles.helperText).children(
          "These values are used the next time a device connects.",
        ),
        sx(h.div, appStyles.settingsFields).children(
          viewSettingsTextField(h, "Baud rate", "baudRate", draft.baudRate),
          viewSettingsSelect(
            h,
            "Data bits",
            String(draft.dataBits),
            [5, 6, 7, 8].map((value) => ({ value: String(value), label: String(value) })),
            (value) => Message.SettingsDataBitsChanged({ dataBits: parseDataBits(value) }),
          ),
          viewSettingsSelect(
            h,
            "Stop bits",
            String(draft.stopBits),
            [1, 1.5, 2].map((value) => ({ value: String(value), label: String(value) })),
            (value) => Message.SettingsStopBitsChanged({ stopBits: parseStopBits(value) }),
          ),
          viewSettingsSelect(
            h,
            "Parity",
            draft.parity,
            parities.map((parity) => ({ value: parity, label: parity })),
            (value) => Message.SettingsParityChanged({ parity: parseParity(value) }),
          ),
        ),
        viewSettingsCheckbox(h, "Assert DTR", draft.dtr, Message.SettingsDtrToggled()),
        viewSettingsCheckbox(h, "Assert RTS", draft.rts, Message.SettingsRtsToggled()),
      ]),
      viewSettingsSection(h, "Polling", [
        sx(h.p, appStyles.helperText).children(
          "These values are used the next time a device connects.",
        ),
        sx(h.div, appStyles.settingsFields).children(
          viewSettingsTextField(h, "State rate (Hz)", "stateHz", draft.stateHz),
          viewSettingsTextField(h, "Frame rate (Hz)", "frameHz", draft.frameHz),
          viewSettingsTextField(h, "Serial timeout (ms)", "serialTimeoutMs", draft.serialTimeoutMs),
          viewSettingsTextField(h, "Retry attempts", "retryAttempts", draft.retryAttempts),
        ),
      ]),
      viewSettingsSection(h, "Snapshots", [
        viewSettingsTextField(h, "Retention days", "retentionDays", draft.retentionDays, "text"),
        sx(h.p, appStyles.helperText).children("Enter ‘never’ to keep snapshots indefinitely."),
      ]),
      viewSettingsSection(h, "Network", [
        viewSettingsTextField(h, "Port", "port", draft.port),
        sx(h.p, appStyles.restartNote).children(
          "A port change takes effect after restarting vscope.",
        ),
      ]),
    ),
  );
};

const viewSaveSnapshotPopover = (model: ViewState, h: H): Content => {
  const canSubmit = model.snapshotLabelDraft.trim() !== "" && canSnapshot(model);

  return sx(h.div, appStyles.popoverPanel, appStyles.saveSnapshotPopover).children(
    viewPopoverHeader(h, "Save snapshot", "capture ready"),
    sx(h.input, appStyles.controlShape, appStyles.input)
      .value(model.snapshotLabelDraft)
      .on("input", ({ value }) => Message.SnapshotLabelChanged({ value }))
      .on(
        "keydown",
        ({ key }) => (key === "Enter" && canSubmit ? Message.SaveSnapshotRequested() : undefined),
        { preventDefault: true },
      )
      .attr("placeholder", "Insert name"),
    sx(h.div, appStyles.popoverActions).children(
      viewButton(h, "Cancel", Message.MenuClosed()),
      viewButton(h, "OK", Message.SaveSnapshotRequested(), {
        variant: "primary",
        disabled: !canSubmit,
      }),
    ),
  );
};

const viewLinkButton = (
  h: H,
  label: string,
  href: string,
  options: { readonly primary?: boolean; readonly small?: boolean } = {},
): Content =>
  sx(
    h.a.attr("href", href).attr("target", "_blank"),
    appStyles.controlShape,
    appStyles.btn,
    appStyles.linkBtn,
    options.small && appStyles.btnSmall,
    options.primary && appStyles.btnPrimary,
  ).children(label);

const viewFavoriteButton = (
  h: H,
  label: string,
  favorite: boolean,
  onClick: Message,
  disabled: boolean,
): Content => {
  const actionLabel = favorite ? `Remove ${label} from favourites` : `Add ${label} to favourites`;
  return sx(
    h.button
      .attr("type", "button")
      .on("click", onClick)
      .disabled(disabled)
      .attr("aria-label", actionLabel)
      .attr("aria-pressed", favorite ? "true" : "false")
      .attr("title", actionLabel),
    appStyles.controlShape,
    appStyles.btn,
    appStyles.btnSmall,
    appStyles.iconButton,
    favorite && appStyles.starred,
  ).children(favorite ? "★" : "☆");
};

const viewBinIcon = (h: H): Content =>
  h.svg
    .attrs({
      viewBox: "0 0 24 24",
      width: "15",
      height: "15",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "1.8",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": "true",
    })
    .children(h.path.attr("d", "M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m4 4v5m4-5v5"));

const viewDeleteButton = (model: ViewState, h: H, id: PersistentId, label: string): Content => {
  const confirming = model.snapshotDeleteCandidate === id;
  const actionLabel = `Delete ${label}`;

  return sx(h.div, appStyles.deleteAnchor).children(
    sx(
      h.button
        .attr("type", "button")
        .on("click", Message.SnapshotDeleteToggled({ id }))
        .disabled(isBusy(model))
        .attr("aria-label", actionLabel)
        .attr("aria-expanded", confirming ? "true" : "false")
        .attr("aria-haspopup", "dialog")
        .attr("title", actionLabel),
      appStyles.controlShape,
      appStyles.btn,
      appStyles.btnSmall,
      appStyles.iconButton,
    ).children(viewBinIcon(h)),
    confirming
      ? sx(
          h.div.attr("role", "dialog").attr("aria-label", `Confirm deletion of ${label}`),
          appStyles.deletePopover,
        ).children(
          sx(h.p, appStyles.deletePrompt).children(`Delete “${label}”?`),
          sx(h.div, appStyles.popoverActions).children(
            viewButton(h, "Cancel", Message.SnapshotDeleteToggled({ id }), { small: true }),
            viewButton(h, "Delete", Message.SnapshotDeleteConfirmed({ id }), {
              variant: "stop",
              small: true,
              disabled: isBusy(model),
            }),
          ),
        )
      : null,
  );
};

const viewSnapshotRow = (model: ViewState, snapshot: SnapshotRecord, h: H): Content => {
  const selected = model.compareSelection.includes(snapshot.id);
  const anchor = model.snapshots.find((entry) => entry.id === model.compareSelection[0]);
  const compatible = selected || !anchor || snapshotsCompatible(anchor, snapshot);
  return sx(h.tr.key(snapshot.id), appStyles.tableRow).children(
    sx(h.td, appStyles.tableCell).children(
      h.input
        .attr("type", "checkbox")
        .checked(selected)
        .disabled(!compatible)
        .on("click", Message.SnapshotCompareToggled({ id: snapshot.id }))
        .attr(
          "title",
          compatible
            ? `Select ${snapshot.label} for comparison`
            : "Timing or channel labels do not match the selected capture",
        )
        .attr("aria-label", `Select ${snapshot.label} for comparison`),
    ),
    sx(h.td, appStyles.tableCell, appStyles.tableName).children(snapshot.label),
    sx(h.td, appStyles.tableCell).children(snapshot.device.name),
    sx(h.td, appStyles.tableCell).children(String(snapshot.sample.channelCount)),
    sx(h.td, appStyles.tableCell).children(String(snapshot.sample.sampleCount)),
    sx(h.td, appStyles.tableCell).children(`${formatNumber(snapshot.totalDurationSeconds)} s`),
    sx(h.td, appStyles.tableCell).children(formatDate(snapshot.createdAt)),
    sx(h.td, appStyles.tableCell, appStyles.tableActions).children(
      sx(h.div, appStyles.cluster, appStyles.tableActionsCluster).children(
        viewLinkButton(h, "View", snapshotsHref([snapshot.id]), { small: true }),
        viewFavoriteButton(
          h,
          snapshot.label,
          snapshot.favorite,
          Message.SnapshotFavoriteChanged({ id: snapshot.id, favorite: !snapshot.favorite }),
          isBusy(model),
        ),
        viewDeleteButton(model, h, snapshot.id, snapshot.label),
      ),
    ),
  );
};

const viewSnapshotsDialog = (model: ViewState, h: H): Content =>
  sx(h.section, appStyles.dialog).children(
    sx(h.div, appStyles.dialogHeader).children(
      h.div(
        sx(h.h2, appStyles.dialogTitle).children("Snapshots"),
        sx(h.p, appStyles.helperText).children(
          "Saved high-resolution captures · comparisons require matching timing and channel labels",
        ),
      ),
      sx(h.div, appStyles.cluster).children(
        model.compareSelection.length >= 2
          ? viewLinkButton(
              h,
              `Compare (${model.compareSelection.length})`,
              snapshotsHref(model.compareSelection),
              { primary: true, small: true },
            )
          : null,
        viewButton(h, "Close", Message.MenuClosed(), { small: true }),
      ),
    ),
    sx(h.div, appStyles.tableWrap).children(
      sx(h.table, appStyles.table).children(
        h.thead(
          h.tr(
            ["", "Name", "Device", "Channels", "Samples", "Duration", "Created", "Actions"].map(
              (label) =>
                sx(
                  h.th,
                  appStyles.tableHead,
                  label === "Actions" && appStyles.tableActions,
                ).children(label),
            ),
          ),
        ),
        h.tbody(
          model.snapshots.length === 0
            ? h.tr(
                sx(h.td.attr("colspan", "8"), appStyles.tableEmpty).children("No saved snapshots."),
              )
            : model.snapshots.map((snapshot) => viewSnapshotRow(model, snapshot, h)),
        ),
      ),
    ),
  );

const viewLiveBrand = (model: ViewState, h: H): Content => {
  const descriptor = stateDescriptor(model);
  return viewBrand(h, descriptor.label, descriptor.tone);
};

const viewBrand = (h: H, subtitle: string, tone?: Tone): Content =>
  sx(h.div, appStyles.brand).children(
    sx(h.div, appStyles.brandMark, tone ? toneStyle(tone) : null),
    sx(h.div, appStyles.brandCopy).children(
      sx(h.h1, appStyles.brandName).children("vscope"),
      sx(h.p, appStyles.brandSub, tone ? toneStyle(tone) : null).children(subtitle),
    ),
  );

const viewViewerHeader = (h: H, subtitle: string, meta: string): Content =>
  sx(h.header, appStyles.header).children(
    viewBrand(h, subtitle),
    sx(h.div, appStyles.spacer),
    sx(h.span, appStyles.miniStatus).children(meta),
    sx(
      h.a.attr("href", liveHref()),
      appStyles.controlShape,
      appStyles.btn,
      appStyles.btnSmall,
      appStyles.linkBtn,
    ).children("Live scope"),
  );

const viewerIssues = (
  viewed: ReadonlyArray<ViewerSnapshot>,
  indexKnown: boolean,
  incompatible: ReadonlyArray<SnapshotRecord>,
): ReadonlyArray<string> => {
  const missing = indexKnown
    ? viewed.filter(({ record }) => record === null).map(({ id }) => `Unknown snapshot id ${id}`)
    : [];
  const failed = viewed.flatMap(({ record, samples }) => {
    if (record === null || !AsyncResult.isFailure(samples)) return [];
    const reason = AsyncResult.error(samples).pipe(
      Option.flatMap((error) =>
        error._tag === "SnapshotSamplesFailed" ? Option.some(error.reason) : Option.none(),
      ),
      Option.getOrElse(() => "sample download failed"),
    );
    return [`${record.label}: ${reason}`];
  });
  const mismatched = incompatible.map(
    (record) => `${record.label}: timing or channel labels do not match the first capture`,
  );
  return [...missing, ...failed, ...mismatched];
};

type SnapshotIndexResult = AsyncResult.AsyncResult<ReadonlyArray<SnapshotRecord>, RuntimeLinkLost>;

const viewerEmptyText = (index: SnapshotIndexResult, ids: ReadonlyArray<string>): string => {
  if (ids.length === 0) {
    return "No snapshots selected. Open one from the Snapshots dialog on the live scope.";
  }
  return AsyncResult.match(index, {
    onInitial: () => "Loading snapshot index…",
    onFailure: () => "Lost the connection to the vscope runtime. Reconnecting…",
    onSuccess: () => "Snapshot not found.",
  });
};

const viewSnapshotViewer = (
  h: H,
  index: SnapshotIndexResult,
  viewed: ReadonlyArray<ViewerSnapshot>,
): Content => {
  const records = viewed.flatMap(({ record }) => (record ? [record] : []));
  // A route can name captures the picker would have refused, so the viewer
  // draws only the set that shares the leading capture's axis and labels.
  const { compatible, incompatible } = partitionByCompatibility(records);
  const channelCount = compatible.reduce(
    (max, record) => Math.max(max, record.sample.channelCount),
    0,
  );
  const labels = compatible[0] ? snapshotChannelLabels(compatible[0]) : [];
  const issues = viewerIssues(viewed, Option.isSome(AsyncResult.value(index)), incompatible);

  return sx(h.div, appStyles.shell).children(
    viewViewerHeader(h, "snapshot viewer", compatible.map((record) => record.label).join(" · ")),
    sx(h.main, appStyles.body).children(
      sx(h.div, appStyles.screen).children(
        channelCount === 0
          ? sx(h.div, appStyles.plotEmpty).children(
              viewerEmptyText(
                index,
                viewed.map(({ id }) => id),
              ),
            )
          : Array.from({ length: channelCount }, (_, channel) =>
              sx(h.section.key(String(channel)), appStyles.signalRow).children(
                sx(h.div, appStyles.plotViewport).children(
                  sx(h.div, appStyles.plotLegend)
                    .style({ color: channelColor(channel) })
                    .children(`${channel + 1}. ${labels[channel] ?? `CH${channel + 1}`}`),
                  sx(
                    h.canvas
                      .attr(
                        "aria-label",
                        `Snapshot channel ${channel + 1}: ${labels[channel] ?? ""}`,
                      )
                      .onMount(AttachSnapshotPlot({ channel })),
                    appStyles.plotCanvas,
                  ),
                ),
              ),
            ),
      ),
      issues.length > 0 ? sx(h.div, appStyles.errorBanner).children(issues.join(" · ")) : null,
      sx(h.p, appStyles.viewerHint).children(
        compatible.length > 1
          ? "Scroll to zoom · drag to pan · double-click to reset · later captures draw dimmed"
          : "Scroll to zoom · drag to pan · double-click to reset",
      ),
    ),
  );
};

const viewNotFound = (route: NotFoundRoute, h: H): Content =>
  sx(h.div, appStyles.shell).children(
    viewViewerHeader(h, "not found", ""),
    sx(h.main, appStyles.body).children(
      sx(h.div, appStyles.plotEmpty).children(`No page at ${notFoundPath(route)}.`),
    ),
  );

const viewLiveContent = (model: ViewState, h: H): ReadonlyArray<Content | null> => [
  sx(h.div, appStyles.shell).children(
    viewHeader(model, h),
    sx(h.main, appStyles.body).children(viewScreen(model, h), viewDock(model, h)),
  ),
  model.error
    ? sx(h.div.attr("role", "alert"), appStyles.localErrorToast).children(model.error)
    : null,
  model.openMenu
    ? sx(
        h.button
          .attr("type", "button")
          .on("click", Message.MenuClosed())
          .attr("aria-label", "Close menu"),
        appStyles.backdrop,
      )
    : null,
];

const view = (h: H, model: Model, queries: AppQueries): Content => {
  const daemon = daemonState(queries);
  const state: ViewState = { ...model, ...daemon, link: runtimeLink(queries) };
  const dark = resolvedTheme(model, daemon.app) === "dark";
  const content = AppRoute.match(model.route, {
    Live: () => viewLiveContent(state, h),
    Snapshots: () => [
      viewSnapshotViewer(
        h,
        queries.snapshots,
        viewerSnapshots(model.route, daemon.snapshots, queries.samples),
      ),
    ],
    NotFound: (route) => [viewNotFound(route, h)],
  });
  return sx(
    h.div,
    appStyles.root,
    dark && darkColors,
    dark && darkShadows,
    dark && appStyles.rootDark,
  ).children(content);
};

// The browser view over the shared logic. `AppNoDeps` still requires the
// Commands, the queries and the RuntimeClient, so a test can provide its own.
export const AppNoDeps = Html.component(AppLogic).make({
  view: (h, model) => view(h, model, h.queries),
  subscriptions,
});

// One RuntimeClient for the app's lifetime, shared by every Command and
// facet query.
export const App = AppNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(CommandsLive, QueriesLive).pipe(Layer.provideMerge(RuntimeClientLive)),
  ),
);

const timebaseButtonLabel = (model: ViewState): string => {
  const timing = model.config?.timing;
  return timing ? `${formatNumber(timing.totalDurationSeconds)} s` : "Timebase";
};

const triggerButtonLabel = (model: ViewState): string => {
  const trigger = model.config?.trigger;
  return trigger ? `${trigger.mode} · channel ${trigger.channel + 1}` : "Trigger settings";
};

// Durations read in milliseconds or larger, so three decimals keep the dock
// labels short. Values below that fall back to significant digits rather than
// rounding away to zero.
const formatNumber = (value: number): string => {
  if (Number.isInteger(value)) return String(value);
  const rounded = Number(value.toFixed(3));
  return String(rounded === 0 ? Number(value.toPrecision(2)) : rounded);
};

const portLabel = (path: string, manufacturer: string | undefined): string =>
  manufacturer ? `${path} · ${manufacturer}` : path;

const isTriggerMode = Schema.is(TriggerMode);
const parseTriggerMode = (value: string): TriggerMode =>
  isTriggerMode(value) ? value : "disabled";

const isTheme = Schema.is(Theme);
const parseTheme = (value: string): Theme => (isTheme(value) ? value : "system");

const isParity = Schema.is(SerialParity);
const parseParity = (value: string): SerialParity => (isParity(value) ? value : "none");

const parseDataBits = (value: string): 5 | 6 | 7 | 8 => {
  if (value === "5") return 5;
  if (value === "6") return 6;
  if (value === "7") return 7;
  return 8;
};

const parseStopBits = (value: string): 1 | 1.5 | 2 => {
  if (value === "1") return 1;
  if (value === "1.5") return 1.5;
  return 2;
};

const formatDate = (value: string): string => {
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? value : date.toLocaleString();
};
