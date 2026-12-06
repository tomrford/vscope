import { describe, expect, it } from "@effect/vitest";
import { DEFAULT_SETTINGS, RuntimePortInfo, Settings } from "@vscope/shared";
import { Effect } from "effect";
import { Component } from "effect/ui";
import { Story } from "effect/ui/testing";

import { RpcFailed, onOk } from "../client.ts";
import { device, runtimeApp } from "../testFixtures.ts";
import {
  ConnectDevice,
  DeviceConnectionMessage,
  DeviceConnectionNoDeps,
  DisconnectDevice,
  RescanPorts,
} from "./DeviceConnection.ts";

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
      expect(portsArgs(s)).toBeUndefined();

      s.send(DeviceConnectionMessage.RequestedOpenPorts());
      expect(portsArgs(s)).toEqual({});
      s.loaded("ports", [port]).send(DeviceConnectionMessage.ClickedPort({ path: port.path }));
      expect(s.model.selectedPort).toBe(port.path);
      expect(s.model.portsOpen).toBe(false);
      expect(portsArgs(s)).toBeUndefined();

      s.send(DeviceConnectionMessage.RequestedOpenPorts())
        .send(DeviceConnectionMessage.ClickedRescan())
        .expectExact(RescanPorts)
        .resolve(RescanPorts, Component.noop);
    }),
  );

  it.effect("scans again only when a connected device drops while the menu is open", () =>
    Effect.gen(function* () {
      const open = yield* story();
      open
        .send(DeviceConnectionMessage.RequestedOpenPorts())
        .loaded("ports", [port])
        .loaded("activeDevice", device(false))
        .expectNone()
        .loaded("activeDevice", device(true))
        .expectNone()
        .loaded("activeDevice", device(false))
        .expectExact(RescanPorts)
        .resolve(RescanPorts, Component.noop);

      const closed = yield* story();
      closed
        .loaded("activeDevice", device(true))
        .loaded("activeDevice", device(false))
        .expectNone();
    }),
  );

  it.effect("keeps the picked port until connect succeeds and switches ports directly", () =>
    Effect.gen(function* () {
      const s = yield* story();
      s.loaded(
        "app",
        runtimeApp({
          settings: Settings.make({ ...DEFAULT_SETTINGS, lastDevicePath: "/dev/tty.remembered" }),
        }),
      )
        .send(DeviceConnectionMessage.ClickedPort({ path: port.path }))
        .send(DeviceConnectionMessage.ClickedConnect({ path: port.path }))
        .expectExact(
          ConnectDevice.make({ path: port.path }).pipe(onOk(DeviceConnectionMessage.Connected())),
        );
      expect(s.model.selectedPort).toBe(port.path);
      s.fail(ConnectDevice, new RpcFailed({ reason: "busy" }));
      expect(s.model.selectedPort).toBe(port.path);

      s.send(DeviceConnectionMessage.ClickedConnect({ path: port.path }))
        .expectExact(
          ConnectDevice.make({ path: port.path }).pipe(onOk(DeviceConnectionMessage.Connected())),
        )
        .resolve(ConnectDevice, undefined);
      expect(s.model.selectedPort).toBeNull();

      // Picking a different port while connected switches directly to it.
      s.loaded("activeDevice", device(true, { path: "/dev/tty.first" }))
        .send(DeviceConnectionMessage.ClickedPort({ path: port.path }))
        .expectExact(
          ConnectDevice.make({ path: port.path }).pipe(onOk(DeviceConnectionMessage.Connected())),
        );
      expect(s.model.selectedPort).toBe(port.path);
      s.resolve(ConnectDevice, undefined);
      expect(s.model.selectedPort).toBeNull();

      s.send(DeviceConnectionMessage.ClickedDisconnect())
        .expectExact(DisconnectDevice)
        .resolve(DisconnectDevice, undefined);
    }),
  );

  it("restores the picked port with the menu closed", () => {
    const restore = DeviceConnectionNoDeps.definition.restore;
    expect(typeof restore).toBe("function");
    if (typeof restore !== "function") return;
    expect(
      restore({ selectedPort: "/dev/tty.second", portsOpen: true, wasConnected: true }, {}),
    ).toEqual({
      selectedPort: "/dev/tty.second",
      portsOpen: false,
      wasConnected: false,
    });
  });
});
