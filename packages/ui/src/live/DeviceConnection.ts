import type { RuntimePortInfo } from "@vscope/shared";
import { Effect, Layer, Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, UiSchema, UiStruct } from "effect/ui";
import { Html } from "effect/ui/html";

import { RpcFailed, onOk, quiet, rpcCommand } from "../client.ts";
import {
  activeDevice,
  appOf,
  connectedPathOf,
  deviceOf,
  runtimeApp,
  runtimeLink,
} from "../daemon.ts";
import { SerialPorts } from "../queries.ts";
import { appStyles, sx } from "../styles.ts";
import { Button, ButtonLabel, StyledPopover } from "../widgets.ts";

export const DeviceConnectionMessage = UiSchema.TaggedEnum({
  RequestedOpenPorts: {},
  RequestedClosePorts: {},
  ClickedRescan: {},
  ClickedPort: { path: Schema.String },
  ClickedConnect: { path: Schema.String },
  Connected: {},
  ClickedDisconnect: {},
  ActiveDeviceChanged: { connected: Schema.Boolean },
});
type DeviceConnectionMessage = typeof DeviceConnectionMessage.Type;

export class ConnectDevice extends Command.Service<ConnectDevice>()("vscope/ConnectDevice", {
  args: { path: Schema.String },
  success: Schema.Void,
  error: RpcFailed,
}) {
  static readonly layer = this.toLayer(
    rpcCommand((rpc, { path }: { readonly path: string }) => rpc["device.connect"]({ path }), {
      id: "connect",
      title: ({ path }) => `Couldn't connect to ${path}`,
    }),
  );
}

export class DisconnectDevice extends Command.Service<DisconnectDevice>()(
  "vscope/DisconnectDevice",
  { success: Schema.Void, error: RpcFailed },
) {
  static readonly layer = this.toLayer(
    rpcCommand((rpc) => rpc["device.disconnect"](), {
      id: "disconnect",
      title: "Disconnect failed",
    }),
  );
}

// Invalidates the watched SerialPorts query so the open menu rescans.
export class RescanPorts extends Command.Service<RescanPorts>()("vscope/RescanPorts", {
  invalidates: () => [SerialPorts],
}) {
  static readonly layer = this.toLayer(() => Effect.void);
}

const Model = Schema.Struct({
  // User-picked port until a connect succeeds; null falls back to the active
  // device's port or the last remembered one.
  selectedPort: Schema.NullOr(Schema.String),
  portsOpen: Schema.Boolean,
  wasConnected: Schema.Boolean,
});

const usbId = (port: RuntimePortInfo): string =>
  port.vendorId || port.productId ? `${port.vendorId ?? "—"}:${port.productId ?? "—"}` : "—";

const portLabel = (port: RuntimePortInfo): string =>
  port.manufacturer ? `${port.path} · ${port.manufacturer}` : port.path;

export const DeviceConnectionNoDeps = Html.component({
  name: "DeviceConnection",
  model: Model,
  message: DeviceConnectionMessage,
  queries: {
    link: runtimeLink,
    app: runtimeApp,
    activeDevice: {
      ...activeDevice,
      onChange: (result) =>
        AsyncResult.isSuccess(result)
          ? DeviceConnectionMessage.ActiveDeviceChanged({
              connected: result.value?.connected === true,
            })
          : undefined,
    },
    ports: {
      query: SerialPorts,
      args: ({ model }) => (model.portsOpen ? {} : undefined),
      restore: false,
    },
  },
  restore: (model) => UiStruct.evolve(model, { portsOpen: false, wasConnected: false }),
}).make({
  init: () => ({ selectedPort: null, portsOpen: false, wasConnected: false }),
  update: {
    RequestedOpenPorts: ($) => $.evolve({ portsOpen: true }),
    RequestedClosePorts: ($) => $.evolve({ portsOpen: false }),
    ClickedRescan: ($) => $.run(RescanPorts.make()),
    // Picking another port while already connected switches directly to it.
    ClickedPort: ($, { path }) => {
      const next = $.evolve({ selectedPort: path, portsOpen: false });
      const activePath = connectedPathOf($.queries.activeDevice);
      return activePath !== null && activePath !== path
        ? next.run(ConnectDevice.make({ path }).pipe(onOk(DeviceConnectionMessage.Connected())))
        : next;
    },
    ClickedConnect: ($, { path }) =>
      $.run(ConnectDevice.make({ path }).pipe(onOk(DeviceConnectionMessage.Connected()))),
    Connected: ($) => $.evolve({ selectedPort: null }),
    ClickedDisconnect: ($) => $.run(DisconnectDevice.make().pipe(quiet)),
    // Only rescan when an active device actually drops while the menu is open.
    ActiveDeviceChanged: ($, { connected }) => {
      const next = $.evolve({ wasConnected: connected });
      return $.model.portsOpen && $.model.wasConnected && !connected
        ? next.run(RescanPorts.make())
        : next;
    },
  },
  view: (h, model) => {
    const { linkUp, device } = deviceOf(h.queries);
    const lastPath = appOf(h.queries.app)?.settings.lastDevicePath ?? null;
    const connecting = h.isRunning(ConnectDevice);
    const busy = connecting || h.isRunning(DisconnectDevice);
    const selected =
      connecting && model.selectedPort !== null
        ? model.selectedPort
        : device?.connected === true
          ? device.path
          : (model.selectedPort ?? device?.path ?? lastPath ?? "");
    const ports = AsyncResult.getOrElse(h.queries.ports, () => []);
    const selectedPortInfo = ports.find((port) => port.path === selected);
    const selectedIsActive = device !== null && device.path === selected;
    const connected = device?.connected === true && selectedIsActive;
    const selectorLabel = selectedIsActive
      ? `${device.deviceName} · ${selected}`
      : selectedPortInfo
        ? portLabel(selectedPortInfo)
        : selected || "Select port";
    const actionLabel = connected ? "Disconnect" : selectedIsActive ? "Reconnect" : "Connect";

    return sx(h.div, appStyles.cluster).children(
      StyledPopover(h, {
        open: model.portsOpen,
        side: "bottom",
        align: "end",
        onOpen: () => DeviceConnectionMessage.RequestedOpenPorts(),
        onClose: () => DeviceConnectionMessage.RequestedClosePorts(),
        popupStyles: [appStyles.portsPopover],
        trigger: (popover) =>
          popover
            .trigger({
              element: sx(
                h.button.attr("title", selected || "Select a serial port"),
                appStyles.controlShape,
                appStyles.btn,
                appStyles.btnSmall,
                appStyles.portSelector,
                model.portsOpen && appStyles.btnActive,
              ),
              disabled: !linkUp || busy,
            })
            .children(selectorLabel),
        content: (popover) => [
          sx(h.div, appStyles.popoverHeader).children(
            popover.title(sx(h.h2, appStyles.cardTitle)).children("Available ports"),
            Button(h, { small: true })
              .disabled(h.isRunning(RescanPorts) || AsyncResult.isWaiting(h.queries.ports))
              .on("click", DeviceConnectionMessage.ClickedRescan())
              .children(ButtonLabel(h, "Refresh")),
          ),
          viewPorts(h, h.queries.ports, selected),
        ],
      }),
      Button(h, { variant: connected ? "default" : "primary", small: true })
        .disabled(!linkUp || busy || selected === "")
        .on(
          "click",
          connected
            ? DeviceConnectionMessage.ClickedDisconnect()
            : DeviceConnectionMessage.ClickedConnect({ path: selected }),
        )
        .children(ButtonLabel(h, actionLabel)),
    );
  },
});

const viewPorts = (
  h: Html.H<DeviceConnectionMessage>,
  result: AsyncResult.AsyncResult<ReadonlyArray<RuntimePortInfo>, { readonly reason: string }>,
  selected: string,
) => {
  const ports = AsyncResult.getOrElse(result, () => []);
  const empty = AsyncResult.match(result, {
    onInitial: () => "Scanning…",
    onFailure: () =>
      `Couldn't list ports: ${Option.match(AsyncResult.error(result), {
        onNone: () => "scan failed",
        onSome: (error) => error.reason,
      })}`,
    onSuccess: () => "No serial ports found.",
  });
  return sx(h.div, appStyles.portsTableWrap).children(
    sx(h.table, appStyles.table, appStyles.portsTable).children(
      h.thead(
        h.tr(
          ["Port", "Manufacturer", "USB ID", "Serial"].map((label) =>
            sx(h.th, appStyles.tableHead).children(label),
          ),
        ),
      ),
      h.tbody(
        ports.length === 0
          ? h.tr(sx(h.td.attr("colspan", "4"), appStyles.portsEmpty).children(empty))
          : ports.map((port) => {
              const isSelected = port.path === selected;
              return sx(
                h.tr.key(port.path),
                appStyles.tableRow,
                appStyles.portRow,
                isSelected && appStyles.portRowSelected,
              ).children(
                sx(h.td, appStyles.tableCell).children(
                  sx(
                    h.button
                      .attr("type", "button")
                      .on("click", DeviceConnectionMessage.ClickedPort({ path: port.path })),
                    appStyles.controlShape,
                    appStyles.portChoice,
                    isSelected && appStyles.portChoiceSelected,
                  ).children(port.path),
                ),
                sx(h.td, appStyles.tableCell).children(port.manufacturer ?? "—"),
                sx(h.td, appStyles.tableCell).children(usbId(port)),
                sx(h.td, appStyles.tableCell).children(port.serialNumber ?? "—"),
              );
            }),
      ),
    ),
  );
};

export const DeviceConnection = DeviceConnectionNoDeps.pipe(
  Component.provide(Layer.mergeAll(ConnectDevice.layer, DisconnectDevice.layer, RescanPorts.layer)),
);
