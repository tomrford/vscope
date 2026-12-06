import type {
  RuntimeActiveDevice,
  RuntimeAppDto,
  RuntimeControlStatus,
  RuntimeDeviceConfigPayload,
  RuntimeDeviceState,
  Theme,
} from "@vscope/shared";
import { Option, Schema, SchemaTransformation } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Validation } from "effect/ui";

import type { LinkStatus } from "./client.ts";
import {
  ActiveDevice,
  DeviceConfig,
  DeviceStatus,
  RuntimeApp,
  RuntimeLink,
  SnapshotIndex,
} from "./queries.ts";

// Derived daemon state, shared by every component that reads the facets. Each
// component lists the queries it needs; the cache gives them one entry each.

// The facets are live state: a copy saved in history would show a device that
// is no longer there until the stream reopens.
export const runtimeApp = { query: RuntimeApp, args: () => ({}), restore: false } as const;
export const activeDevice = { query: ActiveDevice, args: () => ({}), restore: false } as const;
export const deviceConfig = { query: DeviceConfig, args: () => ({}), restore: false } as const;
export const deviceStatus = { query: DeviceStatus, args: () => ({}), restore: false } as const;
export const runtimeLink = { query: RuntimeLink, args: () => ({}), restore: false } as const;
export const snapshotIndex = { query: SnapshotIndex, args: () => ({}), restore: false } as const;

// A facet's value: its last one, or `fallback` before the first arrives.
export const latest = <A, E>(result: AsyncResult.AsyncResult<A, E>, fallback: A): A =>
  Option.getOrElse(AsyncResult.value(result), () => fallback);

export const linkStatus = (link: AsyncResult.AsyncResult<LinkStatus, never>): LinkStatus =>
  latest(link, "connecting");

export interface DeviceResults {
  readonly link: AsyncResult.AsyncResult<LinkStatus, never>;
  readonly activeDevice: AsyncResult.AsyncResult<RuntimeActiveDevice | null, never>;
  readonly status?: AsyncResult.AsyncResult<RuntimeControlStatus | null, never> | undefined;
}

// What the device controls need: the device as last reported, whether it is
// connected over a live link, and its run state while it is.
export interface Device {
  readonly linkUp: boolean;
  readonly device: RuntimeActiveDevice | null;
  readonly connected: boolean;
  readonly state: RuntimeDeviceState | null;
  readonly snapshotValid: boolean;
}

export const deviceOf = (results: DeviceResults): Device => {
  const linkUp = linkStatus(results.link) === "connected";
  const device = latest(results.activeDevice, null);
  const connected = linkUp && device?.connected === true;
  const status = connected && results.status !== undefined ? latest(results.status, null) : null;
  return {
    linkUp,
    device,
    connected,
    state: status?.state ?? null,
    snapshotValid: status?.snapshotValid === true,
  };
};

// Path of the currently connected device, or null when disconnected.
export const connectedPathOf = (
  result: AsyncResult.AsyncResult<RuntimeActiveDevice | null, never>,
): string | null => {
  const device = latest(result, null);
  return device?.connected === true ? device.path : null;
};

// Watches activeDevice and emits whenever the connected device changes or ends,
// so device-bound drafts never apply across a connection switch.
export const watchActiveDevice = <M>(toMessage: (path: string | null) => M) => ({
  ...activeDevice,
  onChange: (result: AsyncResult.AsyncResult<RuntimeActiveDevice | null, never>) =>
    AsyncResult.isSuccess(result)
      ? toMessage(result.value?.connected === true ? result.value.path : null)
      : undefined,
});

export const canRun = (device: Device): boolean => device.state === "halted";
export const canStop = (device: Device): boolean =>
  device.state === "running" || device.state === "acquiring";
export const canTrigger = (device: Device): boolean => device.state === "running";
export const canConfigure = (device: Device): boolean => device.state === "halted";
export const canConfigureTrigger = (device: Device): boolean =>
  device.state === "halted" || device.state === "running";
export const canSnapshot = (device: Device): boolean => device.connected && device.snapshotValid;

export const configOf = (
  result: AsyncResult.AsyncResult<RuntimeDeviceConfigPayload | null, never>,
): RuntimeDeviceConfigPayload | null => latest(result, null);

export const appOf = (
  result: AsyncResult.AsyncResult<RuntimeAppDto, never>,
): RuntimeAppDto | null => Option.getOrNull(AsyncResult.value(result));

export const resolvedTheme = (preference: Theme, systemDark: boolean): "light" | "dark" =>
  preference === "system" ? (systemDark ? "dark" : "light") : preference;

export const variableName = (variables: ReadonlyArray<string>, variable: number): string =>
  variables[variable] || `Variable ${variable + 1}`;

// --- formatting ---------------------------------------------------------------

// Durations read in milliseconds or larger, so three decimals keep the dock
// labels short. Values below that fall back to significant digits rather than
// rounding away to zero.
export const formatNumber = (value: number): string => {
  if (Number.isInteger(value)) return String(value);
  const rounded = Number(value.toFixed(3));
  return String(rounded === 0 ? Number(value.toPrecision(2)) : rounded);
};

export const formatDate = (value: string): string => {
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? value : date.toLocaleString();
};

// A text control's value decoded through a numeric schema, so a form accepts
// exactly what the daemon's request schema will. Blank text is no number,
// though `Number` reads it as 0.
export const numberText = <S extends Schema.Codec<number, number>>(to: S) =>
  Schema.String.check(Schema.isPattern(/\S/)).pipe(
    Schema.decodeTo(Schema.Finite, SchemaTransformation.numberFromString),
    Schema.decodeTo(to),
  );

export const schemaField = (
  schema: Schema.Codec<unknown, string>,
  required: string,
  invalid: string,
) => ({ required, rules: [Validation.Rule.fromSchema(schema, invalid)] });
