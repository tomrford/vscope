import { RuntimeDeviceConfigPayload, RuntimeSetTriggerRequest, TriggerMode } from "@vscope/shared";
import { Layer, Option, Schema } from "effect";
import { Command, Component, UiSchema, Validation } from "effect/ui";
import { Html } from "effect/ui/html";
import { Popover, ToastProvider } from "effect/ui/kit";

import { RuntimeClientLive, runtimeCall } from "../client.ts";
import {
  activeDevice,
  canConfigureTrigger,
  configOf,
  deviceConfig,
  deviceOf,
  deviceStatus,
  latest,
  numberText,
  runtimeLink,
  variableName,
} from "../daemon.ts";
import { ActiveDevice, DeviceConfig, DeviceStatus, RuntimeLink } from "../queries.ts";
import { appStyles, sx } from "../styles.ts";
import {
  Button,
  ButtonLabel,
  DockTrigger,
  PanelHeader,
  SelectField,
  TextField,
  failureToast,
} from "../widgets.ts";

const Rule = Validation.Rule;

const ChannelText = numberText(RuntimeSetTriggerRequest.fields.channel);
const ThresholdText = numberText(RuntimeSetTriggerRequest.fields.threshold);

export const TriggerForm = Validation.make(
  {
    channel: {
      required: "Pick a channel",
      rules: [Rule.fromSchema(ChannelText, "Pick a channel")],
    },
    threshold: {
      required: "Enter a threshold",
      rules: [Rule.fromSchema(ThresholdText, "A finite number")],
    },
    mode: { value: TriggerMode },
  },
  { mode: "onChange" },
);
type TriggerForm = typeof TriggerForm.State.Type;

const TriggerText = Schema.Struct({
  channel: ChannelText,
  threshold: ThresholdText,
  mode: TriggerMode,
});

export const TriggerControlMessage = UiSchema.TaggedEnum({
  RequestedOpen: {},
  RequestedClose: {},
  ChangedChannel: { value: Schema.String },
  ChangedThreshold: { value: Schema.String },
  ChangedMode: { mode: TriggerMode },
  Submitted: {},
  FailedSetTrigger: { reason: Schema.String },
});
type TriggerControlMessage = typeof TriggerControlMessage.Type;

export class SetTrigger extends Command.Service<SetTrigger>()("vscope/SetTrigger", {
  args: RuntimeSetTriggerRequest.fields,
  success: Schema.Union([TriggerControlMessage, Component.Noop]),
  optimistic: (trigger) => [
    DeviceConfig.patch({}, (config) =>
      config === null
        ? config
        : RuntimeDeviceConfigPayload.make({
            ...config,
            trigger: RuntimeSetTriggerRequest.make(trigger),
          }),
    ),
  ],
}) {
  static readonly layer = this.toLayer(
    runtimeCall(
      (rpc, trigger: typeof RuntimeSetTriggerRequest.Type) =>
        rpc["device.setTrigger"](RuntimeSetTriggerRequest.make(trigger)),
      (reason): TriggerControlMessage => TriggerControlMessage.FailedSetTrigger({ reason }),
    ),
  );
}

const isTriggerMode = Schema.is(TriggerMode);

// The trigger popover: channel, threshold and edge. Editable while halted or
// running; its form exists only while it is open.
export const TriggerControlNoDeps = Html.component({
  name: "TriggerControl",
  model: Schema.Struct({ form: Schema.NullOr(TriggerForm.State) }),
  message: TriggerControlMessage,
  queries: { link: runtimeLink, activeDevice, status: deviceStatus, config: deviceConfig },
  restore: false,
}).make({
  init: () => ({ form: null }),
  update: ($, message) => {
    const form = $.model.form;
    const edit = (next: (form: TriggerForm) => TriggerForm) =>
      form === null ? $.model : { form: next(form) };
    return TriggerControlMessage.match(message, {
      RequestedOpen: () => {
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
      ChangedChannel: ({ value }) => edit(TriggerForm.change("channel", value)),
      ChangedThreshold: ({ value }) => edit(TriggerForm.change("threshold", value)),
      ChangedMode: ({ mode }) => edit(TriggerForm.change("mode", mode)),
      Submitted: () => {
        if (form === null) return $.model;
        const submitted = TriggerForm.submit(form);
        return Option.match(
          Option.flatMap(TriggerForm.validate(submitted).value, Schema.decodeOption(TriggerText)),
          {
            onNone: () => ({ form: submitted }),
            onSome: (trigger) => $.set({ form: null }).run(SetTrigger.make(trigger)),
          },
        );
      },
      FailedSetTrigger: ({ reason }) =>
        $.send(ToastProvider, failureToast("trigger-config", "Trigger not applied", reason)),
    });
  },
  view: (h, model) => {
    const device = deviceOf(h.queries);
    const config = configOf(h.queries.config);
    const trigger = config?.trigger ?? null;
    const enabled = canConfigureTrigger(device);
    const open = model.form !== null;
    const variables = latest(h.queries.activeDevice, null)?.variables ?? [];
    return Popover(h, {
      props: { open, side: "top", align: "start", sideOffset: 10 },
      onEmit: {
        RequestedOpen: () => TriggerControlMessage.RequestedOpen(),
        RequestedClose: () => TriggerControlMessage.RequestedClose(),
        Settled: () => undefined,
      },
      view: (popover) =>
        h.div(
          popover
            .trigger({ element: DockTrigger(h, open, "trigger"), disabled: !enabled })
            .children(
              ButtonLabel(
                h,
                trigger ? `${trigger.mode} · channel ${trigger.channel + 1}` : "Trigger settings",
              ),
            ),
          model.form === null
            ? null
            : popover.portal(h.div)?.children(
                popover.positioner(h.div).children(
                  popover.popup(sx(h.div, appStyles.popoverPanel)).children(
                    viewForm(h, model.form, {
                      enabled,
                      mode: trigger?.mode ?? "not set",
                      channels: (config?.channelMap ?? []).map(
                        (variable, channel) =>
                          `${channel + 1} — ${variableName(variables, variable)}`,
                      ),
                    }),
                  ),
                ),
              ),
        ),
    });
  },
});

const viewForm = (
  h: Html.H<TriggerControlMessage>,
  form: TriggerForm,
  options: {
    readonly enabled: boolean;
    readonly mode: string;
    readonly channels: ReadonlyArray<string>;
  },
) => {
  const { fields } = TriggerForm.validate(form);
  return sx(h.form.attr("novalidate", ""), appStyles.dialogForm)
    .on("submit", TriggerControlMessage.Submitted(), { preventDefault: true })
    .children(
      PanelHeader(h, "Trigger", options.mode),
      SelectField(h, {
        label: "Channel",
        value: fields.channel.value,
        options: options.channels.map((label, channel) => ({ value: String(channel), label })),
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
        value: form.values.mode,
        options: TriggerMode.literals.map((mode) => ({ value: mode, label: mode })),
        onChange: (value) =>
          isTriggerMode(value) ? TriggerControlMessage.ChangedMode({ mode: value }) : undefined,
      }),
      Button(h, { variant: "primary" })
        .attr("type", "submit")
        .attr("title", "Editable while halted or running")
        .disabled(!options.enabled)
        .children(ButtonLabel(h, "Apply")),
    );
};

export const TriggerControl = TriggerControlNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      SetTrigger.layer,
      RuntimeLink.layer,
      ActiveDevice.layer,
      DeviceStatus.layer,
      DeviceConfig.layer,
    ).pipe(Layer.provide(RuntimeClientLive)),
  ),
);
