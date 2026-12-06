import { Layer, Schema } from "effect";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Popover, ToastProvider } from "effect/ui/kit";

import { RuntimeClientLive, runtimeCall } from "../client.ts";
import { activeDevice, canSnapshot, deviceOf, deviceStatus, runtimeLink } from "../daemon.ts";
import { ActiveDevice, DeviceStatus, RuntimeLink } from "../queries.ts";
import { appStyles, sx } from "../styles.ts";
import {
  Button,
  ButtonLabel,
  DockTrigger,
  PanelHeader,
  Spinner,
  failureToast,
} from "../widgets.ts";

export const SaveSnapshotControlMessage = UiSchema.TaggedEnum({
  RequestedOpen: {},
  RequestedClose: {},
  ChangedLabel: { value: Schema.String },
  Submitted: {},
  FailedSave: { reason: Schema.String },
});
type SaveSnapshotControlMessage = typeof SaveSnapshotControlMessage.Type;

export class SaveSnapshot extends Command.Service<SaveSnapshot>()("vscope/SaveSnapshot", {
  args: { label: Schema.String },
  success: Schema.Union([SaveSnapshotControlMessage, Component.Noop]),
}) {
  static readonly layer = this.toLayer(
    runtimeCall(
      (rpc, { label }: { readonly label: string }) => rpc["snapshots.capture"]({ label }),
      (reason): SaveSnapshotControlMessage => SaveSnapshotControlMessage.FailedSave({ reason }),
    ),
  );
}

// Names and saves the device's last capture. The name exists only while the
// popover is open.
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
      return label === "" ? $.model : $.set({ label: null }).run(SaveSnapshot.make({ label }));
    },
    FailedSave: ($, { reason }) =>
      $.send(ToastProvider, failureToast("save-snapshot", "Snapshot not saved", reason)),
  },
  view: (h, model) => {
    const enabled = canSnapshot(deviceOf(h.queries));
    const saving = h.isRunning(SaveSnapshot);
    const open = model.label !== null;
    return Popover(h, {
      props: { open, side: "top", align: "end", sideOffset: 10 },
      onEmit: {
        RequestedOpen: () => SaveSnapshotControlMessage.RequestedOpen(),
        RequestedClose: () => SaveSnapshotControlMessage.RequestedClose(),
        Settled: () => undefined,
      },
      view: (popover) =>
        h.div(
          popover
            .trigger({ element: DockTrigger(h, open, "save"), disabled: !enabled || saving })
            .attr("aria-busy", saving ? "true" : undefined)
            .children(
              saving ? Spinner(h) : null,
              ButtonLabel(h, saving ? "Saving…" : "Save snapshot"),
            ),
          model.label === null
            ? null
            : popover.portal(h.div)?.children(
                popover.positioner(h.div).children(
                  popover.popup(sx(h.div, appStyles.popoverPanel)).children(
                    sx(h.form.attr("novalidate", ""), appStyles.dialogForm)
                      .on("submit", SaveSnapshotControlMessage.Submitted(), {
                        preventDefault: true,
                      })
                      .children(
                        PanelHeader(h, "Save snapshot", "capture ready"),
                        sx(
                          h.input.attr("aria-label", "Snapshot name"),
                          appStyles.controlShape,
                          appStyles.input,
                        )
                          .value(model.label)
                          .attr("placeholder", "Insert name")
                          .on("input", ({ value }) =>
                            SaveSnapshotControlMessage.ChangedLabel({ value }),
                          ),
                        sx(h.div, appStyles.popoverActions).children(
                          popover.close(Button(h)).children(ButtonLabel(h, "Cancel")),
                          Button(h, { variant: "primary" })
                            .attr("type", "submit")
                            .disabled(model.label.trim() === "" || !enabled)
                            .children(ButtonLabel(h, "OK")),
                        ),
                      ),
                  ),
                ),
              ),
        ),
    });
  },
});

export const SaveSnapshotControl = SaveSnapshotControlNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      SaveSnapshot.layer,
      RuntimeLink.layer,
      ActiveDevice.layer,
      DeviceStatus.layer,
    ).pipe(Layer.provide(RuntimeClientLive)),
  ),
);
