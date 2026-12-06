import { Layer, Schema } from "effect";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { RuntimeClientLive, runtimeCall } from "../client.ts";
import {
  activeDevice,
  canRun,
  canStop,
  canTrigger,
  deviceOf,
  deviceStatus,
  runtimeLink,
} from "../daemon.ts";
import { ActiveDevice, DeviceStatus, RuntimeLink } from "../queries.ts";
import { appStyles, sx } from "../styles.ts";
import { Button, ButtonLabel, failureToast } from "../widgets.ts";

export const RunControlsMessage = UiSchema.TaggedEnum({
  ClickedRun: {},
  ClickedStop: {},
  ClickedTrigger: {},
  FailedRunDevice: { reason: Schema.String },
  FailedStopDevice: { reason: Schema.String },
  FailedTriggerDevice: { reason: Schema.String },
});
type RunControlsMessage = typeof RunControlsMessage.Type;

const Result = Schema.Union([RunControlsMessage, Component.Noop]);

export class RunDevice extends Command.Service<RunDevice>()("vscope/RunDevice", {
  success: Result,
}) {
  static readonly layer = this.toLayer(
    runtimeCall(
      (rpc) => rpc["device.run"](),
      (reason): RunControlsMessage => RunControlsMessage.FailedRunDevice({ reason }),
    ),
  );
}

export class StopDevice extends Command.Service<StopDevice>()("vscope/StopDevice", {
  success: Result,
}) {
  static readonly layer = this.toLayer(
    runtimeCall(
      (rpc) => rpc["device.stop"](),
      (reason): RunControlsMessage => RunControlsMessage.FailedStopDevice({ reason }),
    ),
  );
}

export class TriggerDevice extends Command.Service<TriggerDevice>()("vscope/TriggerDevice", {
  success: Result,
}) {
  static readonly layer = this.toLayer(
    runtimeCall(
      (rpc) => rpc["device.trigger"](),
      (reason): RunControlsMessage => RunControlsMessage.FailedTriggerDevice({ reason }),
    ),
  );
}

// Run/Stop and the forced trigger. The device's run state decides what is
// enabled; a press runs one daemon call and posts a toast if it fails.
export const RunControlsNoDeps = Html.component({
  name: "RunControls",
  model: Schema.Null,
  message: RunControlsMessage,
  queries: { link: runtimeLink, activeDevice, status: deviceStatus },
}).make({
  init: () => null,
  update: {
    ClickedRun: ($) => $.run(RunDevice.make()),
    ClickedStop: ($) => $.run(StopDevice.make()),
    ClickedTrigger: ($) => $.run(TriggerDevice.make()),
    FailedRunDevice: ($, { reason }) =>
      $.send(ToastProvider, failureToast("run", "Run failed", reason)),
    FailedStopDevice: ($, { reason }) =>
      $.send(ToastProvider, failureToast("stop", "Stop failed", reason)),
    FailedTriggerDevice: ($, { reason }) =>
      $.send(ToastProvider, failureToast("trigger", "Trigger failed", reason)),
  },
  view: (h) => {
    const device = deviceOf(h.queries);
    const busy = h.isRunning(RunDevice) || h.isRunning(StopDevice) || h.isRunning(TriggerDevice);
    return sx(h.div, appStyles.dockGroup).children(
      canStop(device)
        ? Button(h, { variant: "stop", width: "runStop" })
            .disabled(busy)
            .on("click", RunControlsMessage.ClickedStop())
            .children(ButtonLabel(h, "Stop"))
        : Button(h, { variant: "run", width: "runStop" })
            .disabled(busy || !canRun(device))
            .on("click", RunControlsMessage.ClickedRun())
            .children(ButtonLabel(h, "Run")),
      Button(h, { width: "triggerAction" })
        .disabled(busy || !canTrigger(device))
        .attr("title", "Force a capture while running")
        .on("click", RunControlsMessage.ClickedTrigger())
        .children(ButtonLabel(h, "Trigger")),
    );
  },
});

export const RunControls = RunControlsNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      RunDevice.layer,
      StopDevice.layer,
      TriggerDevice.layer,
      RuntimeLink.layer,
      ActiveDevice.layer,
      DeviceStatus.layer,
    ).pipe(Layer.provide(RuntimeClientLive)),
  ),
);
