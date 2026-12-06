import { describe, expect, it } from "@effect/vitest";
import { DEFAULT_SETTINGS, RuntimePortInfo } from "@vscope/shared";
import { Effect } from "effect";
import { Component } from "effect/ui";
import { ToastProvider } from "effect/ui/kit";
import { Story } from "effect/ui/testing";
import { vi } from "vitest";

import { device, runtimeApp } from "../testFixtures.ts";
import { failureToast } from "../widgets.ts";
import {
  ConnectDevice,
  DeviceConnectionMessage,
  DeviceConnectionNoDeps,
  DisconnectDevice,
  RescanPorts,
} from "./DeviceConnection.ts";

// Tests run without the StyleX compiler, whose runtime refuses to run
// uncompiled. Class names don't matter to what a test asserts.
vi.mock("@stylexjs/stylex", () => ({
  create: (styles: object) => styles,
  defineVars: (vars: object) => vars,
  createTheme: () => ({}),
  keyframes: () => "keyframes",
  props: () => ({ className: "" }),
}));

const facets = { link: "connected", app: runtimeApp(), activeDevice: null } as const;
const port = RuntimePortInfo.make({ path: "/dev/tty.second", manufacturer: "FTDI" });

const story = () =>
  Story.make(DeviceConnectionNoDeps, {}).pipe(Effect.map((s) => s.given((model) => model, facets)));

const portsArgs = (s: {
  readonly queryInfo: ReadonlyArray<{ readonly name: string; readonly args: unknown }>;
}) => s.queryInfo.find(({ name }) => name === "ports")?.args;

describe("DeviceConnection", () => {
  it.effect("watches the port scan only while the menu is open", () =>
    Effect.gen(function* () {
      const s = yield* story();
      // Closed: the scan is disabled, so nothing is fetched.
      expect(portsArgs(s)).toBeUndefined();

      // Each opening watches it again; it is always stale, so that scans.
      s.send(DeviceConnectionMessage.RequestedOpenPorts());
      expect(portsArgs(s)).toEqual({});
      s.loaded("ports", [port]).send(DeviceConnectionMessage.ClickedPort({ path: port.path }));
      expect(s.model).toEqual({ selectedPort: port.path, portsOpen: false });
      expect(portsArgs(s)).toBeUndefined();

      // Refresh asks for a scan while it is open.
      s.send(DeviceConnectionMessage.RequestedOpenPorts())
        .send(DeviceConnectionMessage.ClickedRescan())
        .expectExact(RescanPorts)
        .resolve(RescanPorts, Component.noop);
    }),
  );

  it.effect("scans again when the active device drops while the menu is open", () =>
    Effect.gen(function* () {
      const open = yield* story();
      open
        .send(DeviceConnectionMessage.RequestedOpenPorts())
        .loaded("ports", [port])
        .loaded("activeDevice", device(true))
        .expectNone()
        .loaded("activeDevice", device(false))
        .expectExact(RescanPorts)
        .resolve(RescanPorts, Component.noop);

      // Closed, nothing scans: the next opening does.
      const closed = yield* story();
      closed
        .loaded("activeDevice", device(true))
        .loaded("activeDevice", device(false))
        .expectNone();
    }),
  );

  it.effect("connects to the remembered port and reports a failure with its reason", () =>
    Effect.gen(function* () {
      const s = yield* story();
      s.loaded(
        "app",
        runtimeApp({ settings: { ...DEFAULT_SETTINGS, lastDevicePath: "/dev/tty.remembered" } }),
      )
        .send(DeviceConnectionMessage.ClickedConnect({ path: "/dev/tty.remembered" }))
        .expectExact(ConnectDevice.make({ path: "/dev/tty.remembered" }))
        .resolve(
          ConnectDevice,
          DeviceConnectionMessage.FailedConnect({ path: "/dev/tty.remembered", reason: "busy" }),
        )
        .sent(
          ToastProvider,
          failureToast("connect", "Couldn't connect to /dev/tty.remembered", "busy"),
        );
      expect(s.model.selectedPort).toBe("/dev/tty.remembered");

      s.loaded("activeDevice", device(true))
        .send(DeviceConnectionMessage.ClickedDisconnect())
        .expectExact(DisconnectDevice)
        .resolve(DisconnectDevice, Component.noop);
    }),
  );

  it("restores the picked port with the menu closed", () => {
    const restore = DeviceConnectionNoDeps.definition.restore;
    expect(typeof restore).toBe("function");
    if (typeof restore !== "function") return;
    expect(restore({ selectedPort: "/dev/tty.second", portsOpen: true }, {})).toEqual({
      selectedPort: "/dev/tty.second",
      portsOpen: false,
    });
  });
});
