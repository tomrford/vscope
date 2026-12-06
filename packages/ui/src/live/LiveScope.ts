import { Match, Schema } from "effect";
import { Html } from "effect/ui/html";

import {
  activeDevice,
  deviceOf,
  deviceStatus,
  linkStatus,
  runtimeLink,
  type Device,
} from "../daemon.ts";
import { SnapshotsControl } from "../snapshots/SnapshotsControl.ts";
import { appStyles, sx } from "../styles.ts";
import { Brand, type Tone } from "../widgets.ts";
import { ActivityControl } from "./ActivityControl.ts";
import { DeviceConnection } from "./DeviceConnection.ts";
import {
  ChannelMapControl,
  RunControls,
  SaveSnapshotControl,
  TimingControl,
  TriggerControl,
} from "./DockControls.ts";
import { LivePlots } from "./LivePlots.ts";
import { RtValuesControl } from "./RtValuesControl.ts";
import { SettingsControl } from "./SettingsControl.ts";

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

// The live scope page: lays out the controls and shows the link/device state.
// Queries come from the root App's DaemonLive layer.
export const LiveScope = Html.component({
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
