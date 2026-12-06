import type { RuntimePortInfo } from "@vscope/shared";
import { Effect, Layer, Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, UiSchema, UiStruct } from "effect/ui";
import { Html } from "effect/ui/html";
import { Popover, ToastProvider } from "effect/ui/kit";

import { RuntimeClientLive, runtimeCall } from "../client.ts";
import { activeDevice, appOf, deviceOf, runtimeApp, runtimeLink } from "../daemon.ts";
import { ActiveDevice, RuntimeApp, RuntimeLink, SerialPorts } from "../queries.ts";
import { appStyles, sx } from "../styles.ts";
import { Button, ButtonLabel, failureToast } from "../widgets.ts";

export const DeviceConnectionMessage = UiSchema.TaggedEnum({
  RequestedOpenPorts: {},
  RequestedClosePorts: {},
  ClickedRescan: {},
  ClickedPort: { path: Schema.String },
  ClickedConnect: { path: Schema.String },
  ClickedDisconnect: {},
  ActiveDeviceChanged: { connected: Schema.Boolean },
  FailedConnect: { path: Schema.String, reason: Schema.String },
  FailedDisconnect: { reason: Schema.String },
});
type DeviceConnectionMessage = typeof DeviceConnectionMessage.Type;

const Result = Schema.Union([DeviceConnectionMessage, Component.Noop]);

export class ConnectDevice extends Command.Service<ConnectDevice>()("vscope/ConnectDevice", {
  args: { path: Schema.String },
  success: Result,
}) {
  static readonly layer = this.toLayer(
    runtimeCall(
      (rpc, { path }: { readonly path: string }) => rpc["device.connect"]({ path }),
      (reason, { path }): DeviceConnectionMessage =>
        DeviceConnectionMessage.FailedConnect({ path, reason }),
    ),
  );
}

export class DisconnectDevice extends Command.Service<DisconnectDevice>()(
  "vscope/DisconnectDevice",
  { success: Result },
) {
  static readonly layer = this.toLayer(
    runtimeCall(
      (rpc) => rpc["device.disconnect"](),
      (reason): DeviceConnectionMessage => DeviceConnectionMessage.FailedDisconnect({ reason }),
    ),
  );
}

// Asks the open port menu for a fresh scan. The run itself does nothing: its
// `invalidates` makes the watched SerialPorts entry fetch again.
export class RescanPorts extends Command.Service<RescanPorts>()("vscope/RescanPorts", {
  invalidates: () => [SerialPorts],
}) {
  static readonly layer = this.toLayer(() => Effect.void);
}

const Model = Schema.Struct({
  // The port the user picked, until they connect to it. `null` falls back to
  // the active device's port, then the last one the daemon connected to.
  selectedPort: Schema.NullOr(Schema.String),
  portsOpen: Schema.Boolean,
});
type Model = typeof Model.Type;

const usbId = (port: RuntimePortInfo): string =>
  port.vendorId || port.productId ? `${port.vendorId ?? "—"}:${port.productId ?? "—"}` : "—";

const portLabel = (port: RuntimePortInfo): string =>
  port.manufacturer ? `${port.path} · ${port.manufacturer}` : port.path;

// The port selector and Connect/Disconnect. The scanned ports are a query
// watched only while the menu is open; it is always stale, so each opening
// scans again, and a device dropping while it is open scans again too.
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
  // The picked port is the user's; the menu is transient.
  restore: (model) => UiStruct.evolve(model, { portsOpen: () => false }),
}).make({
  init: () => ({ selectedPort: null, portsOpen: false }),
  update: {
    RequestedOpenPorts: ($) => $.evolve({ portsOpen: true }),
    RequestedClosePorts: ($) => $.evolve({ portsOpen: false }),
    ClickedRescan: ($) => $.run(RescanPorts.make()),
    ClickedPort: ($, { path }) => $.evolve({ selectedPort: path, portsOpen: false }),
    ClickedConnect: ($, { path }) =>
      $.evolve({ selectedPort: null }).run(ConnectDevice.make({ path })),
    ClickedDisconnect: ($) => $.run(DisconnectDevice.make()),
    // A device that drops may have been unplugged: the open menu scans again
    // so the list shows what is there now.
    ActiveDeviceChanged: ($, { connected }) =>
      $.model.portsOpen && !connected ? $.run(RescanPorts.make()) : $.model,
    FailedConnect: ($, { path, reason }) =>
      $.evolve({ selectedPort: path }).send(
        ToastProvider,
        failureToast("connect", `Couldn't connect to ${path}`, reason),
      ),
    FailedDisconnect: ($, { reason }) =>
      $.send(ToastProvider, failureToast("disconnect", "Disconnect failed", reason)),
  },
  view: (h, model) => {
    const { linkUp, device } = deviceOf(h.queries);
    const lastPath = appOf(h.queries.app)?.settings.lastDevicePath ?? null;
    const selected =
      device?.connected === true
        ? device.path
        : (model.selectedPort ?? device?.path ?? lastPath ?? "");
    const ports = AsyncResult.getOrElse(h.queries.ports, () => []);
    const selectedPortInfo = ports.find((port) => port.path === selected);
    const selectedIsActive = device !== null && device.path === selected;
    const connected = device?.connected === true && selectedIsActive;
    const busy = h.isRunning(ConnectDevice) || h.isRunning(DisconnectDevice);
    const selectorLabel = selectedIsActive
      ? `${device.deviceName} · ${selected}`
      : selectedPortInfo
        ? portLabel(selectedPortInfo)
        : selected || "Select port";
    const actionLabel = connected ? "Disconnect" : selectedIsActive ? "Reconnect" : "Connect";

    return sx(h.div, appStyles.cluster).children(
      Popover(h, {
        props: { open: model.portsOpen, side: "bottom", align: "end", sideOffset: 8 },
        onEmit: {
          RequestedOpen: () => DeviceConnectionMessage.RequestedOpenPorts(),
          RequestedClose: () => DeviceConnectionMessage.RequestedClosePorts(),
          Settled: () => undefined,
        },
        view: (popover) =>
          h.div(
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
            popover.portal(h.div)?.children(
              popover.positioner(h.div).children(
                popover.popup(sx(h.div, appStyles.portsPopover)).children(
                  sx(h.div, appStyles.popoverHeader).children(
                    popover.title(sx(h.h2, appStyles.cardTitle)).children("Available ports"),
                    Button(h, { small: true })
                      .disabled(h.isRunning(RescanPorts) || AsyncResult.isWaiting(h.queries.ports))
                      .on("click", DeviceConnectionMessage.ClickedRescan())
                      .children(ButtonLabel(h, "Refresh")),
                  ),
                  viewPorts(h, h.queries.ports, selected),
                ),
              ),
            ),
          ),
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

type H = Html.H<DeviceConnectionMessage>;

const viewPorts = (
  h: H,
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
  Component.provide(
    Layer.mergeAll(
      ConnectDevice.layer,
      DisconnectDevice.layer,
      RescanPorts.layer,
      SerialPorts.layer,
      RuntimeLink.layer,
      RuntimeApp.layer,
      ActiveDevice.layer,
    ).pipe(Layer.provide(RuntimeClientLive)),
  ),
);
