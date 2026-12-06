import { RuntimeDeviceConfigPayload, type RuntimeActiveDevice } from "@vscope/shared";
import { Option, Record, Schema } from "effect";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { rpcCommand } from "../client.ts";
import {
  activeDevice,
  configOf,
  deviceConfig,
  deviceOf,
  numberText,
  runtimeLink,
} from "../daemon.ts";
import { DeviceConfig } from "../queries.ts";
import { appStyles, sx } from "../styles.ts";
import { Button, ButtonLabel, DockTrigger, StyledDialog } from "../widgets.ts";

export const RtValuesControlMessage = UiSchema.TaggedEnum({
  RequestedOpen: {},
  RequestedClose: {},
  EditedValue: { index: Schema.Int, value: Schema.String },
  CommittedValue: { index: Schema.Int, value: Schema.String },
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

// Queued per buffer index so rapid edits stay ordered; optimistic patch shows
// the written value at once until the config stream confirms it.
export class WriteRtValue extends Command.Service<WriteRtValue>()("vscope/WriteRtValue", {
  args: { index: Schema.Int, value: Schema.Finite },
  mode: "queue",
  group: ["index"],
  optimistic: ({ index, value }) => [
    DeviceConfig.patch({}, (config) =>
      config === null ? config : withRtValue(config, index, value),
    ),
  ],
}) {
  static readonly layer = this.toLayer(
    rpcCommand(
      (rpc, write: { readonly index: number; readonly value: number }) =>
        rpc["device.setRtValue"](write),
      { id: ({ index }) => `rt-${index}`, title: ({ index }) => `RT ${index + 1} not written` },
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

// Each field shows the device's value unless the user is editing it: a draft
// exists only from first keystroke to commit, so pushed updates never clobber
// active typing while untouched fields stay live.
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
      if (value.trim() === "") return settled;
      return Option.match(decodeValue(value), {
        onNone: () => $.model,
        onSome: (parsed) =>
          rtValueText(configOf($.queries.config), index) === String(parsed)
            ? settled
            : settled.run(WriteRtValue.make({ index, value: parsed })),
      });
    },
  },
  view: (h, model) => {
    const { connected, device } = deviceOf(h.queries);
    const config = configOf(h.queries.config);
    const count = rtCount(device, config);
    const labels = device?.rtLabels ?? [];
    return StyledDialog(h, {
      open: model.open,
      onOpen: () => RtValuesControlMessage.RequestedOpen(),
      onClose: () => RtValuesControlMessage.RequestedClose(),
      trigger: (dialog) =>
        dialog
          .trigger(DockTrigger(h, model.open, "rt"))
          .disabled(!connected)
          .children(ButtonLabel(h, "RT buffers")),
      content: (dialog) => [
        sx(h.div, appStyles.dialogHeader).children(
          h.div(
            dialog.title(sx(h.h2, appStyles.dialogTitle)).children("RT buffers"),
            dialog
              .description(sx(h.p, appStyles.helperText))
              .children("Each value writes to the device as soon as the field is committed"),
          ),
          dialog.close(Button(h, { small: true })).children(ButtonLabel(h, "Close")),
        ),
        count === 0
          ? sx(h.div, appStyles.tableEmpty).children("The connected device exposes no RT buffers.")
          : sx(h.div, appStyles.rtGrid).children(
              Array.from({ length: count }, (_, index) => {
                const draft = model.drafts[String(index)];
                const invalid =
                  draft !== undefined && draft.trim() !== "" && Option.isNone(decodeValue(draft));
                return sx(h.label.key(String(index)), appStyles.field).children(
                  sx(h.span, appStyles.fieldLabel).children(labels[index] || `RT ${index + 1}`),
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
      ],
    });
  },
});

export const RtValuesControl = RtValuesControlNoDeps.pipe(Component.provide(WriteRtValue.layer));
