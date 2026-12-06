import { RuntimeDeviceConfigPayload } from "@vscope/shared";
import { Effect, Layer, Option, Schema } from "effect";
import { Command, Component, UiSchema } from "effect/ui";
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
  numberText,
  runtimeLink,
  variableName,
} from "../daemon.ts";
import { ActiveDevice, DeviceConfig, DeviceStatus, RuntimeLink } from "../queries.ts";
import { appStyles, sx } from "../styles.ts";
import { Button, ButtonLabel, DockTrigger, PanelHeader, failureToast } from "../widgets.ts";

const ChannelMapWrite = Schema.Struct({ channel: Schema.Int, variable: Schema.Int });
type ChannelMapWrite = typeof ChannelMapWrite.Type;

export const ChannelMapControlMessage = UiSchema.TaggedEnum({
  RequestedOpen: {},
  RequestedClose: {},
  ChangedVariable: { channel: Schema.Int, variable: Schema.Int },
  ClickedApply: {},
  FailedSetChannelMap: { reason: Schema.String },
});
type ChannelMapControlMessage = typeof ChannelMapControlMessage.Type;

// The daemon maps one channel per call, so a batch is a sequence of writes.
// The new map shows at once and the config stream confirms it.
export class SetChannelMap extends Command.Service<SetChannelMap>()("vscope/SetChannelMap", {
  args: { writes: Schema.Array(ChannelMapWrite) },
  success: Schema.Union([ChannelMapControlMessage, Component.Noop]),
  optimistic: ({ writes }) => [
    DeviceConfig.patch({}, (config) =>
      config === null
        ? config
        : RuntimeDeviceConfigPayload.make({
            ...config,
            channelMap: config.channelMap.map(
              (variable, channel) =>
                writes.find((write) => write.channel === channel)?.variable ?? variable,
            ),
          }),
    ),
  ],
}) {
  static readonly layer = this.toLayer(
    runtimeCall(
      (rpc, { writes }: { readonly writes: ReadonlyArray<ChannelMapWrite> }) =>
        Effect.forEach(writes, (write) => rpc["device.setChannelMap"](write), { discard: true }),
      (reason): ChannelMapControlMessage =>
        ChannelMapControlMessage.FailedSetChannelMap({ reason }),
    ),
  );
}

const decodeVariable = Schema.decodeOption(numberText(Schema.Int));

// Which variable each scope channel shows. The draft exists only while the
// popover is open; Apply writes the channels that differ from the device.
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
      const closed = $.set({ draft: null });
      return writes.length === 0 ? closed : closed.run(SetChannelMap.make({ writes }));
    },
    FailedSetChannelMap: ($, { reason }) =>
      $.send(ToastProvider, failureToast("channel-map", "Channel map not applied", reason)),
  },
  view: (h, model) => {
    const device = deviceOf(h.queries);
    const enabled = canConfigure(device);
    const variables = device.device?.variables ?? [];
    const open = model.draft !== null;
    return Popover(h, {
      props: { open, side: "top", align: "start", sideOffset: 10 },
      onEmit: {
        RequestedOpen: () => ChannelMapControlMessage.RequestedOpen(),
        RequestedClose: () => ChannelMapControlMessage.RequestedClose(),
        Settled: () => undefined,
      },
      view: (popover) =>
        h.div(
          popover
            .trigger({ element: DockTrigger(h, open, "channels"), disabled: !enabled })
            .children(ButtonLabel(h, "Channels")),
          model.draft === null
            ? null
            : popover.portal(h.div)?.children(
                popover.positioner(h.div).children(
                  popover.popup(sx(h.div, appStyles.popoverPanel, appStyles.popoverWide)).children(
                    PanelHeader(h, "Channel map", `${model.draft.length} channels`),
                    sx(h.div, appStyles.popoverList).children(
                      model.draft.map((selected, channel) =>
                        sx(h.label.key(String(channel)), appStyles.mappingRow).children(
                          sx(h.span, appStyles.mappingIndex).children(`Channel ${channel + 1}`),
                          sx(h.select, appStyles.controlShape, appStyles.select)
                            .value(String(selected))
                            .disabled(!enabled)
                            .on("change", ({ value }) =>
                              Option.getOrUndefined(
                                Option.map(decodeVariable(value), (variable) =>
                                  ChannelMapControlMessage.ChangedVariable({ channel, variable }),
                                ),
                              ),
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
                      .disabled(!enabled)
                      .on("click", ChannelMapControlMessage.ClickedApply())
                      .children(ButtonLabel(h, "Apply channel map")),
                  ),
                ),
              ),
        ),
    });
  },
});

export const ChannelMapControl = ChannelMapControlNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      SetChannelMap.layer,
      RuntimeLink.layer,
      ActiveDevice.layer,
      DeviceStatus.layer,
      DeviceConfig.layer,
    ).pipe(Layer.provide(RuntimeClientLive)),
  ),
);
