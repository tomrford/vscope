import { RuntimeDeviceConfigPayload, type RuntimeActiveDevice } from "@vscope/shared";
import { Layer, Option, Record, Schema } from "effect";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Dialog, ToastProvider } from "effect/ui/kit";

import { RuntimeClientLive, runtimeCall } from "../client.ts";
import {
  activeDevice,
  configOf,
  deviceConfig,
  deviceOf,
  numberText,
  runtimeLink,
} from "../daemon.ts";
import { ActiveDevice, DeviceConfig, RuntimeLink } from "../queries.ts";
import { appStyles, sx } from "../styles.ts";
import { Button, ButtonLabel, DockTrigger, failureToast } from "../widgets.ts";

export const RtValuesControlMessage = UiSchema.TaggedEnum({
  RequestedOpen: {},
  RequestedClose: {},
  EditedValue: { index: Schema.Int, value: Schema.String },
  CommittedValue: { index: Schema.Int, value: Schema.String },
  FailedWrite: { index: Schema.Int, reason: Schema.String },
});
type RtValuesControlMessage = typeof RtValuesControlMessage.Type;

const withRtValue = (
  config: RuntimeDeviceConfigPayload,
  index: number,
  value: number,
): RuntimeDeviceConfigPayload =>
  RuntimeDeviceConfigPayload.make({
    ...config,
    rtValues: config.rtValues.some(([at]) => at === index)
      ? config.rtValues.map(([at, current]) => [at, at === index ? value : current] as const)
      : [...config.rtValues, [index, value] as const],
  });

// The written value shows at once; the config stream's next element confirms
// it, and a failed write drops it back to the device's value.
export class WriteRtValue extends Command.Service<WriteRtValue>()("vscope/WriteRtValue", {
  args: { index: Schema.Int, value: Schema.Finite },
  success: Schema.Union([RtValuesControlMessage, Component.Noop]),
  optimistic: ({ index, value }) => [
    DeviceConfig.patch({}, (config) =>
      config === null ? config : withRtValue(config, index, value),
    ),
  ],
}) {
  static readonly layer = this.toLayer(
    runtimeCall(
      (rpc, write: { readonly index: number; readonly value: number }) =>
        rpc["device.setRtValue"](write),
      (reason, { index }): RtValuesControlMessage =>
        RtValuesControlMessage.FailedWrite({ index, reason }),
    ),
  );
}

const decodeValue = Schema.decodeOption(numberText(Schema.Finite));

const rtCount = (device: RuntimeActiveDevice | null, config: RuntimeDeviceConfigPayload | null) =>
  Math.max(device?.info?.rtCount ?? 0, ...(config?.rtValues ?? []).map(([index]) => index + 1));

export const rtValueText = (config: RuntimeDeviceConfigPayload | null, index: number): string => {
  const value = config?.rtValues.find(([at]) => at === index)?.[1];
  return value === undefined ? "" : String(value);
};

// The RT buffer dialog. Each field shows the device's value unless the user
// is editing it: a draft exists for a field only from its first keystroke to
// its commit, so a value the device pushes meanwhile never overwrites what
// is being typed, and every other field follows the device live.
export const RtValuesControlNoDeps = Html.component({
  name: "RtValuesControl",
  model: Schema.Struct({
    open: Schema.Boolean,
    drafts: Schema.Record(Schema.String, Schema.String),
  }),
  message: RtValuesControlMessage,
  queries: { link: runtimeLink, activeDevice, config: deviceConfig },
  restore: false,
}).make({
  init: () => ({ open: false, drafts: {} }),
  update: {
    RequestedOpen: ($) => $.evolve({ open: true }),
    RequestedClose: () => ({ open: false, drafts: {} }),
    EditedValue: ($, { index, value }) =>
      $.evolve({ drafts: (drafts) => ({ ...drafts, [String(index)]: value }) }),
    CommittedValue: ($, { index, value }) => {
      const settled = $.evolve({ drafts: (drafts) => Record.remove(drafts, String(index)) });
      // A blank field goes back to the device's value.
      if (value.trim() === "") return settled;
      return Option.match(decodeValue(value), {
        // Text that isn't a number stays as typed, marked invalid.
        onNone: () => $.model,
        onSome: (parsed) =>
          rtValueText(configOf($.queries.config), index) === String(parsed)
            ? settled
            : settled.run(WriteRtValue.make({ index, value: parsed })),
      });
    },
    FailedWrite: ($, { index, reason }) =>
      $.send(ToastProvider, failureToast(`rt-${index}`, `RT ${index + 1} not written`, reason)),
  },
  view: (h, model) => {
    const { connected, device } = deviceOf(h.queries);
    const config = configOf(h.queries.config);
    const count = rtCount(device, config);
    const labels = device?.rtLabels ?? [];
    return Dialog(h, {
      props: { open: model.open },
      onEmit: {
        RequestedOpen: () => RtValuesControlMessage.RequestedOpen(),
        RequestedClose: () => RtValuesControlMessage.RequestedClose(),
        Settled: () => undefined,
      },
      view: (dialog) =>
        h.div(
          dialog
            .trigger(DockTrigger(h, model.open, "rt"))
            .disabled(!connected)
            .children(ButtonLabel(h, "RT buffers")),
          dialog.portal(h.div)?.children(
            dialog.backdrop(sx(h.div, appStyles.backdrop)),
            dialog.viewport(h.div).children(
              dialog.popup(sx(h.div, appStyles.dialog)).children(
                sx(h.div, appStyles.dialogHeader).children(
                  h.div(
                    dialog.title(sx(h.h2, appStyles.dialogTitle)).children("RT buffers"),
                    dialog
                      .description(sx(h.p, appStyles.helperText))
                      .children(
                        "Each value writes to the device as soon as the field is committed",
                      ),
                  ),
                  dialog.close(Button(h, { small: true })).children(ButtonLabel(h, "Close")),
                ),
                count === 0
                  ? sx(h.div, appStyles.tableEmpty).children(
                      "The connected device exposes no RT buffers.",
                    )
                  : sx(h.div, appStyles.rtGrid).children(
                      Array.from({ length: count }, (_, index) => {
                        const draft = model.drafts[String(index)];
                        const invalid =
                          draft !== undefined &&
                          draft.trim() !== "" &&
                          Option.isNone(decodeValue(draft));
                        return sx(h.label.key(String(index)), appStyles.field).children(
                          sx(h.span, appStyles.fieldLabel).children(
                            labels[index] || `RT ${index + 1}`,
                          ),
                          sx(
                            h.input.attr("type", "number"),
                            appStyles.controlShape,
                            appStyles.input,
                            invalid && appStyles.inputInvalid,
                          )
                            .value(draft ?? rtValueText(config, index))
                            .attr("aria-invalid", invalid ? "true" : undefined)
                            .disabled(!connected)
                            .on("input", ({ value }) =>
                              RtValuesControlMessage.EditedValue({ index, value }),
                            )
                            .on("change", ({ value }) =>
                              RtValuesControlMessage.CommittedValue({ index, value }),
                            ),
                        );
                      }),
                    ),
              ),
            ),
          ),
        ),
    });
  },
});

export const RtValuesControl = RtValuesControlNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      WriteRtValue.layer,
      RuntimeLink.layer,
      ActiveDevice.layer,
      DeviceConfig.layer,
    ).pipe(Layer.provide(RuntimeClientLive)),
  ),
);
