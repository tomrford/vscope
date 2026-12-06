import { RuntimeSetTimingRequest, RuntimeSetTriggerRequest, TriggerMode } from "@vscope/shared";
import { Effect, Option, Schema } from "effect";
import { Command, Component, UiSchema, Validation } from "effect/ui";
import { Html } from "effect/ui/html";

import { rpcAction, rpcCommand } from "../client.ts";
import {
  activeDevice,
  canConfigure,
  canConfigureTrigger,
  canRun,
  canSnapshot,
  canStop,
  canTrigger,
  configOf,
  deviceConfig,
  deviceOf,
  deviceStatus,
  formatNumber,
  latest,
  numberText,
  runtimeLink,
  schemaField,
  variableName,
} from "../daemon.ts";
import { appStyles, sx } from "../styles.ts";
import {
  Button,
  ButtonLabel,
  DockTrigger,
  PanelHeader,
  SelectField,
  Spinner,
  StyledPopover,
  TextField,
  decodeSelect,
} from "../widgets.ts";

// --- Run / Stop / Trigger ---------------------------------------------------

const DeviceActionKind = Schema.Literals(["run", "stop", "trigger"]);
type DeviceActionKind = typeof DeviceActionKind.Type;

const actionTitles: Record<DeviceActionKind, string> = {
  run: "Run failed",
  stop: "Stop failed",
  trigger: "Trigger failed",
};

export const RunControlsMessage = UiSchema.TaggedEnum({
  Clicked: { action: DeviceActionKind },
});

export class DeviceAction extends Command.Service<DeviceAction>()("vscope/DeviceAction", {
  args: { action: DeviceActionKind },
}) {
  static readonly layer = this.toLayer(
    rpcCommand(
      (rpc, { action }: { readonly action: DeviceActionKind }) => rpc[`device.${action}`](),
      { id: ({ action }) => action, title: ({ action }) => actionTitles[action] },
    ),
  );
}

export const RunControlsNoDeps = Html.component({
  name: "RunControls",
  model: Schema.Null,
  message: RunControlsMessage,
  queries: { link: runtimeLink, activeDevice, status: deviceStatus },
  restore: false,
}).make({
  init: () => null,
  update: {
    Clicked: ($, { action }) => $.run(DeviceAction.make({ action })),
  },
  view: (h) => {
    const device = deviceOf(h.queries);
    const busy = h.isRunning(DeviceAction);
    return sx(h.div, appStyles.dockGroup).children(
      canStop(device)
        ? Button(h, { variant: "stop", width: "runStop" })
            .disabled(busy)
            .on("click", RunControlsMessage.Clicked({ action: "stop" }))
            .children(ButtonLabel(h, "Stop"))
        : Button(h, { variant: "run", width: "runStop" })
            .disabled(busy || !canRun(device))
            .on("click", RunControlsMessage.Clicked({ action: "run" }))
            .children(ButtonLabel(h, "Run")),
      Button(h, { width: "triggerAction" })
        .disabled(busy || !canTrigger(device))
        .attr("title", "Force a capture while running")
        .on("click", RunControlsMessage.Clicked({ action: "trigger" }))
        .children(ButtonLabel(h, "Trigger")),
    );
  },
});

export const RunControls = RunControlsNoDeps.pipe(Component.provide(DeviceAction.layer));

// --- Timebase ---------------------------------------------------------------

const TotalText = numberText(RuntimeSetTimingRequest.fields.totalDurationSeconds);
const PreTriggerText = numberText(RuntimeSetTimingRequest.fields.preTriggerSeconds);
const decodeTimingText = Schema.decodeOption(
  Schema.Struct({ total: TotalText, preTrigger: PreTriggerText }),
);

export const TimingForm = Validation.make(
  {
    total: schemaField(TotalText, "Enter a duration", "Greater than 0"),
    preTrigger: schemaField(PreTriggerText, "Enter a pre-trigger time", "0 or greater"),
  },
  { mode: "onChange" },
);

export const TimingControlMessage = UiSchema.TaggedEnum({
  RequestedOpen: {},
  RequestedClose: {},
  ChangedField: { field: Schema.Literals(["total", "preTrigger"]), value: Schema.String },
  Submitted: {},
  Applied: {},
});

export class SetTiming extends Command.Service<SetTiming>()("vscope/SetTiming", {
  args: RuntimeSetTimingRequest.fields,
  success: Schema.Union([TimingControlMessage, Component.Noop]),
}) {
  static readonly layer = this.toLayer(
    rpcAction(
      (rpc, timing: RuntimeSetTimingRequest) =>
        rpc["device.setTiming"](RuntimeSetTimingRequest.make(timing)),
      { id: "timing", title: "Timebase not applied" },
      () => TimingControlMessage.Applied(),
    ),
  );
}

export const TimingControlNoDeps = Html.component({
  name: "TimingControl",
  model: Schema.Struct({ form: Schema.NullOr(TimingForm.State) }),
  message: TimingControlMessage,
  queries: { link: runtimeLink, activeDevice, status: deviceStatus, config: deviceConfig },
  restore: false,
}).make({
  init: () => ({ form: null }),
  update: {
    RequestedOpen: ($) => {
      const timing = configOf($.queries.config)?.timing ?? null;
      return {
        form: TimingForm.init({
          total: timing === null ? "" : String(timing.totalDurationSeconds),
          preTrigger: timing === null ? "" : String(timing.preTriggerSeconds),
        }),
      };
    },
    RequestedClose: () => ({ form: null }),
    ChangedField: ($, { field, value }) =>
      $.model.form === null ? $.model : { form: TimingForm.change($.model.form, field, value) },
    Submitted: ($) => {
      if ($.model.form === null) return $.model;
      const submitted = TimingForm.submit($.model.form);
      return Option.match(Option.flatMap(TimingForm.validate(submitted).value, decodeTimingText), {
        onNone: () => ({ form: submitted }),
        onSome: ({ total, preTrigger }) =>
          $.set({ form: submitted }).run(
            SetTiming.make({ totalDurationSeconds: total, preTriggerSeconds: preTrigger }),
          ),
      });
    },
    Applied: () => ({ form: null }),
  },
  view: (h, model) => {
    const enabled = canConfigure(deviceOf(h.queries));
    const timing = configOf(h.queries.config)?.timing ?? null;
    const saving = h.isRunning(SetTiming);
    const open = model.form !== null;
    return StyledPopover(h, {
      open,
      side: "top",
      align: "start",
      onOpen: () => TimingControlMessage.RequestedOpen(),
      onClose: () => TimingControlMessage.RequestedClose(),
      popupStyles: [appStyles.popoverPanel],
      trigger: (popover) =>
        popover
          .trigger({ element: DockTrigger(h, open, "timebase"), disabled: !enabled })
          .children(
            ButtonLabel(h, timing ? `${formatNumber(timing.totalDurationSeconds)} s` : "Timebase"),
          ),
      content: () => {
        if (model.form === null) return null;
        const { fields } = TimingForm.validate(model.form);
        return sx(h.form.attr("novalidate", ""), appStyles.dialogForm)
          .on("submit", TimingControlMessage.Submitted(), { preventDefault: true })
          .children(
            PanelHeader(h, "Timebase", "seconds"),
            sx(h.div, appStyles.popoverRow).children(
              TextField(h, {
                label: "Total",
                value: fields.total.value,
                error: fields.total._tag === "Invalid" ? fields.total.errors[0] : null,
                onInput: (value) => TimingControlMessage.ChangedField({ field: "total", value }),
              }),
              TextField(h, {
                label: "Pre-trigger",
                value: fields.preTrigger.value,
                error: fields.preTrigger._tag === "Invalid" ? fields.preTrigger.errors[0] : null,
                onInput: (value) =>
                  TimingControlMessage.ChangedField({ field: "preTrigger", value }),
              }),
            ),
            Button(h, { variant: "primary" })
              .attr("type", "submit")
              .attr("title", "Editable while halted")
              .disabled(!enabled || saving)
              .children(ButtonLabel(h, saving ? "Applying…" : "Apply")),
          );
      },
    });
  },
});

export const TimingControl = TimingControlNoDeps.pipe(Component.provide(SetTiming.layer));

// --- Trigger ----------------------------------------------------------------

const ChannelText = numberText(RuntimeSetTriggerRequest.fields.channel);
const ThresholdText = numberText(RuntimeSetTriggerRequest.fields.threshold);
const decodeTriggerText = Schema.decodeOption(
  Schema.Struct({ channel: ChannelText, threshold: ThresholdText, mode: TriggerMode }),
);

export const TriggerForm = Validation.make(
  {
    channel: schemaField(ChannelText, "Pick a channel", "Pick a channel"),
    threshold: schemaField(ThresholdText, "Enter a threshold", "A finite number"),
    mode: { value: TriggerMode },
  },
  { mode: "onChange" },
);

export const TriggerControlMessage = UiSchema.TaggedEnum({
  RequestedOpen: {},
  RequestedClose: {},
  ChangedChannel: { value: Schema.String },
  ChangedThreshold: { value: Schema.String },
  ChangedMode: { mode: TriggerMode },
  Submitted: {},
  Applied: {},
});

export class SetTrigger extends Command.Service<SetTrigger>()("vscope/SetTrigger", {
  args: RuntimeSetTriggerRequest.fields,
  success: Schema.Union([TriggerControlMessage, Component.Noop]),
}) {
  static readonly layer = this.toLayer(
    rpcAction(
      (rpc, trigger: RuntimeSetTriggerRequest) =>
        rpc["device.setTrigger"](RuntimeSetTriggerRequest.make(trigger)),
      { id: "trigger-config", title: "Trigger not applied" },
      () => TriggerControlMessage.Applied(),
    ),
  );
}

export const TriggerControlNoDeps = Html.component({
  name: "TriggerControl",
  model: Schema.Struct({ form: Schema.NullOr(TriggerForm.State) }),
  message: TriggerControlMessage,
  queries: { link: runtimeLink, activeDevice, status: deviceStatus, config: deviceConfig },
  restore: false,
}).make({
  init: () => ({ form: null }),
  update: {
    RequestedOpen: ($) => {
      const trigger = configOf($.queries.config)?.trigger ?? null;
      return {
        form: TriggerForm.init({
          channel: String(trigger?.channel ?? 0),
          threshold: trigger === null ? "0" : String(trigger.threshold),
          mode: trigger?.mode ?? "rising",
        }),
      };
    },
    RequestedClose: () => ({ form: null }),
    ChangedChannel: ($, { value }) =>
      $.model.form === null
        ? $.model
        : { form: TriggerForm.change($.model.form, "channel", value) },
    ChangedThreshold: ($, { value }) =>
      $.model.form === null
        ? $.model
        : { form: TriggerForm.change($.model.form, "threshold", value) },
    ChangedMode: ($, { mode }) =>
      $.model.form === null ? $.model : { form: TriggerForm.change($.model.form, "mode", mode) },
    Submitted: ($) => {
      if ($.model.form === null) return $.model;
      const submitted = TriggerForm.submit($.model.form);
      return Option.match(
        Option.flatMap(TriggerForm.validate(submitted).value, decodeTriggerText),
        {
          onNone: () => ({ form: submitted }),
          onSome: (trigger) => $.set({ form: submitted }).run(SetTrigger.make(trigger)),
        },
      );
    },
    Applied: () => ({ form: null }),
  },
  view: (h, model) => {
    const config = configOf(h.queries.config);
    const trigger = config?.trigger ?? null;
    const enabled = canConfigureTrigger(deviceOf(h.queries));
    const saving = h.isRunning(SetTrigger);
    const open = model.form !== null;
    const variables = latest(h.queries.activeDevice, null)?.variables ?? [];
    return StyledPopover(h, {
      open,
      side: "top",
      align: "start",
      onOpen: () => TriggerControlMessage.RequestedOpen(),
      onClose: () => TriggerControlMessage.RequestedClose(),
      popupStyles: [appStyles.popoverPanel],
      trigger: (popover) =>
        popover
          .trigger({ element: DockTrigger(h, open, "trigger"), disabled: !enabled })
          .children(
            ButtonLabel(
              h,
              trigger ? `${trigger.mode} · channel ${trigger.channel + 1}` : "Trigger settings",
            ),
          ),
      content: () => {
        if (model.form === null) return null;
        const { fields } = TriggerForm.validate(model.form);
        return sx(h.form.attr("novalidate", ""), appStyles.dialogForm)
          .on("submit", TriggerControlMessage.Submitted(), { preventDefault: true })
          .children(
            PanelHeader(h, "Trigger", trigger?.mode ?? "not set"),
            SelectField(h, {
              label: "Channel",
              value: fields.channel.value,
              options: (config?.channelMap ?? []).map((variable, channel) => ({
                value: String(channel),
                label: `${channel + 1} — ${variableName(variables, variable)}`,
              })),
              onChange: (value) => TriggerControlMessage.ChangedChannel({ value }),
            }),
            TextField(h, {
              label: "Threshold",
              value: fields.threshold.value,
              error: fields.threshold._tag === "Invalid" ? fields.threshold.errors[0] : null,
              onInput: (value) => TriggerControlMessage.ChangedThreshold({ value }),
            }),
            SelectField(h, {
              label: "Mode",
              value: model.form.values.mode,
              options: TriggerMode.literals.map((mode) => ({ value: mode, label: mode })),
              onChange: decodeSelect(TriggerMode, (mode) =>
                TriggerControlMessage.ChangedMode({ mode }),
              ),
            }),
            Button(h, { variant: "primary" })
              .attr("type", "submit")
              .attr("title", "Editable while halted or running")
              .disabled(!enabled || saving)
              .children(ButtonLabel(h, saving ? "Applying…" : "Apply")),
          );
      },
    });
  },
});

export const TriggerControl = TriggerControlNoDeps.pipe(Component.provide(SetTrigger.layer));

// --- Channel map ------------------------------------------------------------

const ChannelMapWrite = Schema.Struct({ channel: Schema.Int, variable: Schema.Int });
type ChannelMapWrite = typeof ChannelMapWrite.Type;

export const ChannelMapControlMessage = UiSchema.TaggedEnum({
  RequestedOpen: {},
  RequestedClose: {},
  ChangedVariable: { channel: Schema.Int, variable: Schema.Int },
  ClickedApply: {},
  Applied: {},
});

export class SetChannelMap extends Command.Service<SetChannelMap>()("vscope/SetChannelMap", {
  args: { writes: Schema.Array(ChannelMapWrite) },
  success: Schema.Union([ChannelMapControlMessage, Component.Noop]),
}) {
  static readonly layer = this.toLayer(
    rpcAction(
      (rpc, { writes }: { readonly writes: ReadonlyArray<ChannelMapWrite> }) =>
        Effect.forEach(writes, (write) => rpc["device.setChannelMap"](write), { discard: true }),
      { id: "channel-map", title: "Channel map not applied" },
      () => ChannelMapControlMessage.Applied(),
    ),
  );
}

const channelSelect = numberText(Schema.Int);

export const ChannelMapControlNoDeps = Html.component({
  name: "ChannelMapControl",
  model: Schema.Struct({ draft: Schema.NullOr(Schema.Array(Schema.Int)) }),
  message: ChannelMapControlMessage,
  queries: { link: runtimeLink, activeDevice, status: deviceStatus, config: deviceConfig },
  restore: false,
}).make({
  init: () => ({ draft: null }),
  update: {
    RequestedOpen: ($) => ({ draft: configOf($.queries.config)?.channelMap ?? [] }),
    RequestedClose: () => ({ draft: null }),
    ChangedVariable: ($, { channel, variable }) =>
      $.model.draft === null
        ? $.model
        : {
            draft: $.model.draft.map((current, index) => (index === channel ? variable : current)),
          },
    ClickedApply: ($) => {
      const draft = $.model.draft;
      if (draft === null) return $.model;
      const current = configOf($.queries.config)?.channelMap ?? [];
      const writes = draft.flatMap((variable, channel) =>
        current[channel] === variable ? [] : [{ channel, variable }],
      );
      return writes.length === 0 ? { draft: null } : $.run(SetChannelMap.make({ writes }));
    },
    Applied: () => ({ draft: null }),
  },
  view: (h, model) => {
    const device = deviceOf(h.queries);
    const enabled = canConfigure(device);
    const saving = h.isRunning(SetChannelMap);
    const variables = device.device?.variables ?? [];
    const open = model.draft !== null;
    return StyledPopover(h, {
      open,
      side: "top",
      align: "start",
      onOpen: () => ChannelMapControlMessage.RequestedOpen(),
      onClose: () => ChannelMapControlMessage.RequestedClose(),
      popupStyles: [appStyles.popoverPanel, appStyles.popoverWide],
      trigger: (popover) =>
        popover
          .trigger({ element: DockTrigger(h, open, "channels"), disabled: !enabled })
          .children(ButtonLabel(h, "Channels")),
      content: () =>
        model.draft === null
          ? null
          : [
              PanelHeader(h, "Channel map", `${model.draft.length} channels`),
              sx(h.div, appStyles.popoverList).children(
                model.draft.map((selected, channel) =>
                  sx(h.label.key(String(channel)), appStyles.mappingRow).children(
                    sx(h.span, appStyles.mappingIndex).children(`Channel ${channel + 1}`),
                    sx(h.select, appStyles.controlShape, appStyles.select)
                      .value(String(selected))
                      .disabled(!enabled || saving)
                      .on("change", ({ value }) =>
                        decodeSelect(channelSelect, (variable) =>
                          ChannelMapControlMessage.ChangedVariable({ channel, variable }),
                        )(value),
                      )
                      .children(
                        variables.map((_, variable) =>
                          h.option
                            .key(String(variable))
                            .attr("value", String(variable))
                            .selected(variable === selected)
                            .children(variableName(variables, variable)),
                        ),
                      ),
                  ),
                ),
              ),
              Button(h, { variant: "primary" })
                .disabled(!enabled || saving)
                .on("click", ChannelMapControlMessage.ClickedApply())
                .children(ButtonLabel(h, saving ? "Applying…" : "Apply channel map")),
            ],
    });
  },
});

export const ChannelMapControl = ChannelMapControlNoDeps.pipe(
  Component.provide(SetChannelMap.layer),
);

// --- Save snapshot ----------------------------------------------------------

export const SaveSnapshotControlMessage = UiSchema.TaggedEnum({
  RequestedOpen: {},
  RequestedClose: {},
  ChangedLabel: { value: Schema.String },
  Submitted: {},
  Saved: {},
});

export class SaveSnapshot extends Command.Service<SaveSnapshot>()("vscope/SaveSnapshot", {
  args: { label: Schema.String },
  success: Schema.Union([SaveSnapshotControlMessage, Component.Noop]),
}) {
  static readonly layer = this.toLayer(
    rpcAction(
      (rpc, { label }: { readonly label: string }) => rpc["snapshots.capture"]({ label }),
      { id: "save-snapshot", title: "Snapshot not saved" },
      () => SaveSnapshotControlMessage.Saved(),
    ),
  );
}

export const SaveSnapshotControlNoDeps = Html.component({
  name: "SaveSnapshotControl",
  model: Schema.Struct({ label: Schema.NullOr(Schema.String) }),
  message: SaveSnapshotControlMessage,
  queries: { link: runtimeLink, activeDevice, status: deviceStatus },
  restore: false,
}).make({
  init: () => ({ label: null }),
  update: {
    RequestedOpen: () => ({ label: "" }),
    RequestedClose: () => ({ label: null }),
    ChangedLabel: ($, { value }) => ($.model.label === null ? $.model : { label: value }),
    Submitted: ($) => {
      const label = $.model.label?.trim() ?? "";
      return label === "" ? $.model : $.run(SaveSnapshot.make({ label }));
    },
    Saved: () => ({ label: null }),
  },
  view: (h, model) => {
    const enabled = canSnapshot(deviceOf(h.queries));
    const saving = h.isRunning(SaveSnapshot);
    const open = model.label !== null;
    return StyledPopover(h, {
      open,
      side: "top",
      align: "end",
      onOpen: () => SaveSnapshotControlMessage.RequestedOpen(),
      onClose: () => SaveSnapshotControlMessage.RequestedClose(),
      popupStyles: [appStyles.popoverPanel],
      trigger: (popover) =>
        popover
          .trigger({ element: DockTrigger(h, open, "save"), disabled: !enabled || saving })
          .attr("aria-busy", saving ? "true" : undefined)
          .children(
            saving ? Spinner(h) : null,
            ButtonLabel(h, saving ? "Saving…" : "Save snapshot"),
          ),
      content: (popover) =>
        model.label === null
          ? null
          : sx(h.form.attr("novalidate", ""), appStyles.dialogForm)
              .on("submit", SaveSnapshotControlMessage.Submitted(), { preventDefault: true })
              .children(
                PanelHeader(h, "Save snapshot", "capture ready"),
                sx(
                  h.input.attr("aria-label", "Snapshot name"),
                  appStyles.controlShape,
                  appStyles.input,
                )
                  .value(model.label)
                  .disabled(saving)
                  .attr("placeholder", "Insert name")
                  .on("input", ({ value }) => SaveSnapshotControlMessage.ChangedLabel({ value })),
                sx(h.div, appStyles.popoverActions).children(
                  popover.close(Button(h)).children(ButtonLabel(h, "Cancel")),
                  Button(h, { variant: "primary" })
                    .attr("type", "submit")
                    .disabled(model.label.trim() === "" || !enabled || saving)
                    .children(ButtonLabel(h, saving ? "Saving…" : "OK")),
                ),
              ),
    });
  },
});

export const SaveSnapshotControl = SaveSnapshotControlNoDeps.pipe(
  Component.provide(SaveSnapshot.layer),
);
