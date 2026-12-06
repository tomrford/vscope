import { Layer, Match, Schema } from "effect";
import { Component } from "effect/ui";
import { Html } from "effect/ui/html";

import { RuntimeClientLive } from "../client.ts";
import {
  activeDevice,
  deviceOf,
  deviceStatus,
  linkStatus,
  runtimeLink,
  type Device,
} from "../daemon.ts";
import { ActiveDevice, DeviceStatus, RuntimeLink } from "../queries.ts";
import { SnapshotsControl } from "../snapshots/SnapshotsControl.ts";
import { appStyles, sx } from "../styles.ts";
import { Brand, type Tone } from "../widgets.ts";
import { ActivityControl } from "./ActivityControl.ts";
import { ChannelMapControl } from "./ChannelMapControl.ts";
import { DeviceConnection } from "./DeviceConnection.ts";
import { LivePlots } from "./LivePlots.ts";
import { RtValuesControl } from "./RtValuesControl.ts";
import { RunControls } from "./RunControls.ts";
import { SaveSnapshotControl } from "./SaveSnapshotControl.ts";
import { SettingsControl } from "./SettingsControl.ts";
import { TimingControl } from "./TimingControl.ts";
import { TriggerControl } from "./TriggerControl.ts";

interface Descriptor {
  readonly label: string;
  readonly tone: Tone;
}

const deviceDescriptor = (device: Device): Descriptor => {
  if (!device.connected) return { label: "Disconnected", tone: "idle" };
  if (device.state === null) return { label: "Connecting", tone: "idle" };
  return Match.value(device.state).pipe(
    Match.withReturnType<Descriptor>(),
    Match.when("running", () => ({ label: "Running", tone: "run" })),
    Match.when("acquiring", () => ({ label: "Acquiring", tone: "acquire" })),
    Match.when("halted", () => ({ label: "Halted", tone: "halt" })),
    Match.when("misconfigured", () => ({ label: "Misconfigured", tone: "fault" })),
    Match.exhaustive,
  );
};

// The live scope page: it lays out the controls, each of which owns its own
// state and talks to the daemon itself, and shows the link and device state.
export const LiveScopeNoDeps = Html.component({
  name: "LiveScope",
  model: Schema.Null,
  message: Schema.Never,
  queries: { link: runtimeLink, activeDevice, status: deviceStatus },
  restore: false,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const link = linkStatus(h.queries.link);
    const descriptor: Descriptor =
      link === "connecting"
        ? { label: "Connecting to runtime…", tone: "idle" }
        : link === "disconnected"
          ? { label: "Runtime link lost", tone: "fault" }
          : deviceDescriptor(deviceOf(h.queries));
    return sx(h.div, appStyles.shell).children(
      sx(h.header, appStyles.header).children(
        Brand(h, descriptor.label, descriptor.tone),
        sx(h.div, appStyles.spacer),
        DeviceConnection(h, {}),
        ActivityControl(h, {}),
        SettingsControl(h, {}),
      ),
      sx(h.main, appStyles.body).children(
        LivePlots(h, {}),
        sx(h.div, appStyles.dock).children(
          RunControls(h, {}),
          sx(h.div, appStyles.dockDivider),
          sx(h.div, appStyles.dockGroup).children(
            TimingControl(h, {}),
            TriggerControl(h, {}),
            ChannelMapControl(h, {}),
            RtValuesControl(h, {}),
            SnapshotsControl(h, {}),
            SaveSnapshotControl(h, {}),
          ),
        ),
      ),
    );
  },
});

export const LiveScope = LiveScopeNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(RuntimeLink.layer, ActiveDevice.layer, DeviceStatus.layer).pipe(
      Layer.provide(RuntimeClientLive),
    ),
  ),
);
