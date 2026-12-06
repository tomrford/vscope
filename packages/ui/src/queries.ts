import {
  RuntimeActiveDevice,
  RuntimeAppDto,
  RuntimeControlStatus,
  RuntimeDeviceConfigPayload,
  RuntimePortInfo,
  SnapshotRecord,
  errorReason,
} from "@vscope/shared";
import { Effect, Layer, Schedule, Schema, Stream } from "effect";
import { Query } from "effect/ui";
import { Toaster } from "effect/ui/kit";

import {
  LinkStatus,
  RuntimeClient,
  RuntimeClientLive,
  RuntimeConnection,
  type RuntimeRpc,
} from "./client.ts";
import { LoadedSamples, SnapshotSamplesError, loadSnapshotSamples } from "./snapshotplot.ts";

// --- daemon facets ----------------------------------------------------------
//
// Each facet of daemon state is a stream query over the one RuntimeClient. The
// daemon backs every facet with a SubscriptionRef, so a stream opens with the
// current value and then follows changes.
//
// The cache never retries, so the retry lives in the stream: when the link
// drops the RPC stream fails, and it reopens on this schedule until the socket
// is back. A stream that ends (the daemon closed it) reopens the same way. The
// entry keeps its last value throughout; whether the link is up is
// `RuntimeLink`'s to say, not the facets'.
export const reopenSchedule = Schedule.min([
  Schedule.exponential("100 millis", 2),
  Schedule.spaced("1 second"),
]);

export const followFacet = <A, E>(open: Stream.Stream<A, E>): Stream.Stream<A> =>
  open.pipe(Stream.retry(reopenSchedule), Stream.repeat(reopenSchedule), Stream.orDie);

const facet = <A, E>(open: (rpc: RuntimeRpc) => Stream.Stream<A, E>) =>
  RuntimeClient.pipe(Effect.map((rpc) => () => followFacet(Stream.suspend(() => open(rpc)))));

export class RuntimeApp extends Query.StreamService<RuntimeApp>()("vscope/RuntimeApp", {
  success: RuntimeAppDto,
}) {
  static readonly layer = this.toLayer(facet((rpc) => rpc["runtime.app"]()));
}

export class ActiveDevice extends Query.StreamService<ActiveDevice>()("vscope/ActiveDevice", {
  success: Schema.NullOr(RuntimeActiveDevice),
}) {
  static readonly layer = this.toLayer(facet((rpc) => rpc["device.active"]()));
}

export class DeviceConfig extends Query.StreamService<DeviceConfig>()("vscope/DeviceConfig", {
  success: Schema.NullOr(RuntimeDeviceConfigPayload),
}) {
  static readonly layer = this.toLayer(facet((rpc) => rpc["device.config"]()));
}

export class DeviceStatus extends Query.StreamService<DeviceStatus>()("vscope/DeviceStatus", {
  success: Schema.NullOr(RuntimeControlStatus),
}) {
  static readonly layer = this.toLayer(facet((rpc) => rpc["device.status"]()));
}

export class SnapshotIndex extends Query.StreamService<SnapshotIndex>()("vscope/SnapshotIndex", {
  success: Schema.Array(SnapshotRecord),
}) {
  static readonly layer = this.toLayer(facet((rpc) => rpc["snapshots.index"]()));
}

// --- link status ------------------------------------------------------------

// Whether the socket to the daemon is open, as the RPC client's connection
// hooks report it.
export class RuntimeLink extends Query.StreamService<RuntimeLink>()("vscope/RuntimeLink", {
  success: LinkStatus,
}) {
  static readonly layer = this.toLayer(
    RuntimeConnection.pipe(Effect.map((connection) => () => RuntimeConnection.changes(connection))),
  );
}

// --- serial ports -----------------------------------------------------------

export class PortScanFailed extends Schema.TaggedError<PortScanFailed>()("PortScanFailed", {
  reason: Schema.String,
}) {}

// A scan of the host's serial ports. Always stale, so every new watcher (the
// port menu opening) scans again; `RescanPorts` invalidates it while watched.
export class SerialPorts extends Query.Service<SerialPorts>()("vscope/SerialPorts", {
  success: Schema.Array(RuntimePortInfo),
  error: PortScanFailed,
  staleTime: 0,
}) {
  static readonly layer = this.toLayer(
    RuntimeClient.pipe(
      Effect.map(
        (rpc) => () =>
          rpc["ports.list"]().pipe(
            Effect.timeout("15 seconds"),
            Effect.mapError((cause) => new PortScanFailed({ reason: errorReason(cause) })),
          ),
      ),
    ),
  );
}

// --- snapshot samples -------------------------------------------------------

// One entry per capture. The viewer takes the timing from the snapshot index,
// so a download starts only for a capture the index knows. A capture's samples
// never change, so an entry is never stale.
export class SnapshotSamples extends Query.Service<SnapshotSamples>()("vscope/SnapshotSamples", {
  args: {
    id: Schema.String,
    durationSeconds: Schema.Finite,
    sampleRateHz: Schema.NullOr(Schema.Finite),
  },
  success: LoadedSamples,
  error: SnapshotSamplesError,
  staleTime: "Infinity",
}) {
  static readonly layer = this.toLayer((args) =>
    loadSnapshotSamples(args).pipe(
      Effect.timeout("30 seconds"),
      Effect.mapError((cause) =>
        cause instanceof SnapshotSamplesError
          ? cause
          : new SnapshotSamplesError({ reason: errorReason(cause) }),
      ),
    ),
  );
}

// Provided once at the root App: one RPC client, its link status, every shared
// daemon query and the Toaster that commands report failures to.
export const DaemonLive = Layer.mergeAll(
  RuntimeApp.layer,
  ActiveDevice.layer,
  DeviceConfig.layer,
  DeviceStatus.layer,
  SnapshotIndex.layer,
  RuntimeLink.layer,
  SerialPorts.layer,
  SnapshotSamples.layer,
  Toaster.layer,
).pipe(Layer.provideMerge(RuntimeClientLive));
