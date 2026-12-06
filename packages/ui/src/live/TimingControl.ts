import { RuntimeDeviceConfigPayload, RuntimeSetTimingRequest } from "@vscope/shared";
import { Layer, Option, Schema } from "effect";
import { Command, Component, UiSchema, Validation } from "effect/ui";
import { Html } from "effect/ui/html";
import { Popover, ToastProvider } from "effect/ui/kit";

import { RuntimeClientLive, runtimeCall } from "../client.ts";
import {
  activeDevice,
  canConfigure,
  configOf,
  deviceConfig,
  deviceOf,
  deviceStatus,
  formatNumber,
  numberText,
  runtimeLink,
} from "../daemon.ts";
import { ActiveDevice, DeviceConfig, DeviceStatus, RuntimeLink } from "../queries.ts";
import { appStyles, sx } from "../styles.ts";
import {
  Button,
  ButtonLabel,
  DockTrigger,
  PanelHeader,
  TextField,
  failureToast,
} from "../widgets.ts";

const Rule = Validation.Rule;

const TotalText = numberText(RuntimeSetTimingRequest.fields.totalDurationSeconds);
const PreTriggerText = numberText(RuntimeSetTimingRequest.fields.preTriggerSeconds);

export const TimingForm = Validation.make(
  {
    total: { required: "Enter a duration", rules: [Rule.fromSchema(TotalText, "Greater than 0")] },
    preTrigger: {
      required: "Enter a pre-trigger time",
      rules: [Rule.fromSchema(PreTriggerText, "0 or greater")],
    },
  },
  { mode: "onChange" },
);
type TimingForm = typeof TimingForm.State.Type;

const TimingText = Schema.Struct({ total: TotalText, preTrigger: PreTriggerText });

export const TimingControlMessage = UiSchema.TaggedEnum({
  RequestedOpen: {},
  RequestedClose: {},
  ChangedTotal: { value: Schema.String },
  ChangedPreTrigger: { value: Schema.String },
  Submitted: {},
  FailedSetTiming: { reason: Schema.String },
});
type TimingControlMessage = typeof TimingControlMessage.Type;

// Shows the new timebase at once; the config stream's next element confirms
// it, and a failure drops it.
export class SetTiming extends Command.Service<SetTiming>()("vscope/SetTiming", {
  args: RuntimeSetTimingRequest.fields,
  success: Schema.Union([TimingControlMessage, Component.Noop]),
  optimistic: (timing) => [
    DeviceConfig.patch({}, (config) =>
      config === null
        ? config
        : RuntimeDeviceConfigPayload.make({
            ...config,
            timing: RuntimeSetTimingRequest.make(timing),
          }),
    ),
  ],
}) {
  static readonly layer = this.toLayer(
    runtimeCall(
      (rpc, timing: typeof RuntimeSetTimingRequest.Type) =>
        rpc["device.setTiming"](RuntimeSetTimingRequest.make(timing)),
      (reason): TimingControlMessage => TimingControlMessage.FailedSetTiming({ reason }),
    ),
  );
}

// The timebase popover. Its form exists only while it is open, seeded from
// the device's config when it opens.
export const TimingControlNoDeps = Html.component({
  name: "TimingControl",
  model: Schema.Struct({ form: Schema.NullOr(TimingForm.State) }),
  message: TimingControlMessage,
  queries: { link: runtimeLink, activeDevice, status: deviceStatus, config: deviceConfig },
  restore: false,
}).make({
  init: () => ({ form: null }),
  update: ($, message) => {
    const form = $.model.form;
    const edit = (next: (form: TimingForm) => TimingForm) =>
      form === null ? $.model : { form: next(form) };
    return TimingControlMessage.match(message, {
      RequestedOpen: () => {
        const timing = configOf($.queries.config)?.timing ?? null;
        return {
          form: TimingForm.init({
            total: timing === null ? "" : String(timing.totalDurationSeconds),
            preTrigger: timing === null ? "" : String(timing.preTriggerSeconds),
          }),
        };
      },
      RequestedClose: () => ({ form: null }),
      ChangedTotal: ({ value }) => edit(TimingForm.change("total", value)),
      ChangedPreTrigger: ({ value }) => edit(TimingForm.change("preTrigger", value)),
      Submitted: () => {
        if (form === null) return $.model;
        const submitted = TimingForm.submit(form);
        return Option.match(
          Option.flatMap(TimingForm.validate(submitted).value, Schema.decodeOption(TimingText)),
          {
            onNone: () => ({ form: submitted }),
            onSome: ({ total, preTrigger }) =>
              $.set({ form: null }).run(
                SetTiming.make({ totalDurationSeconds: total, preTriggerSeconds: preTrigger }),
              ),
          },
        );
      },
      FailedSetTiming: ({ reason }) =>
        $.send(ToastProvider, failureToast("timing", "Timebase not applied", reason)),
    });
  },
  view: (h, model) => {
    const device = deviceOf(h.queries);
    const timing = configOf(h.queries.config)?.timing ?? null;
    const enabled = canConfigure(device);
    const open = model.form !== null;
    return Popover(h, {
      props: { open, side: "top", align: "start", sideOffset: 10 },
      onEmit: {
        RequestedOpen: () => TimingControlMessage.RequestedOpen(),
        RequestedClose: () => TimingControlMessage.RequestedClose(),
        Settled: () => undefined,
      },
      view: (popover) =>
        h.div(
          popover
            .trigger({ element: DockTrigger(h, open, "timebase"), disabled: !enabled })
            .children(
              ButtonLabel(
                h,
                timing ? `${formatNumber(timing.totalDurationSeconds)} s` : "Timebase",
              ),
            ),
          model.form === null
            ? null
            : popover
                .portal(h.div)
                ?.children(
                  popover
                    .positioner(h.div)
                    .children(
                      popover
                        .popup(sx(h.div, appStyles.popoverPanel))
                        .children(viewForm(h, model.form, enabled)),
                    ),
                ),
        ),
    });
  },
});

const viewForm = (h: Html.H<TimingControlMessage>, form: TimingForm, enabled: boolean) => {
  const { fields } = TimingForm.validate(form);
  return sx(h.form.attr("novalidate", ""), appStyles.dialogForm)
    .on("submit", TimingControlMessage.Submitted(), { preventDefault: true })
    .children(
      PanelHeader(h, "Timebase", "seconds"),
      sx(h.div, appStyles.popoverRow).children(
        TextField(h, {
          label: "Total",
          value: fields.total.value,
          error: fields.total._tag === "Invalid" ? fields.total.errors[0] : null,
          onInput: (value) => TimingControlMessage.ChangedTotal({ value }),
        }),
        TextField(h, {
          label: "Pre-trigger",
          value: fields.preTrigger.value,
          error: fields.preTrigger._tag === "Invalid" ? fields.preTrigger.errors[0] : null,
          onInput: (value) => TimingControlMessage.ChangedPreTrigger({ value }),
        }),
      ),
      Button(h, { variant: "primary" })
        .attr("type", "submit")
        .attr("title", "Editable while halted")
        .disabled(!enabled)
        .children(ButtonLabel(h, "Apply")),
    );
};

export const TimingControl = TimingControlNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      SetTiming.layer,
      RuntimeLink.layer,
      ActiveDevice.layer,
      DeviceStatus.layer,
      DeviceConfig.layer,
    ).pipe(Layer.provide(RuntimeClientLive)),
  ),
);
