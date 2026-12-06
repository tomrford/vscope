import {
  RuntimeActiveDevice,
  RuntimeAppDto,
  RuntimeControlStatus,
  RuntimeDeviceConfigPayload,
  SnapshotRecord,
  errorReason,
} from "@vscope/shared";
import { Effect, Layer, Option, Schema, Stream } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Query } from "effect/ui";

import { RuntimeClient, type RuntimeRpc } from "./client.ts";
import { LoadedSamples, loadSnapshotSamples } from "./snapshotplot.ts";

// --- daemon facets ----------------------------------------------------------
//
// Each facet of daemon state is a stream query over the one RuntimeClient.
// The daemon backs every facet with a SubscriptionRef, so a stream opens with
// the current value and then follows changes. The App watches every facet for
// its whole life, so each stays open and the default idle time never applies.

// The websocket dropped, or a facet stream ended or died. Stored over the last
// value, so the view still has it as the failure's previous success.
export class RuntimeLinkLost extends Schema.TaggedError<RuntimeLinkLost>()("RuntimeLinkLost", {
  reason: Schema.String,
}) {}

// A facet never completes while the daemon is reachable, so completion is a
// lost link too. Defects must reach the failure as well, or a facet would end
// silently and the UI keep rendering stale device state. Interruption is
// teardown and passes through.
export const liveFacet = <A, E>(stream: Stream.Stream<A, E>): Stream.Stream<A, RuntimeLinkLost> =>
  stream.pipe(
    Stream.mapError((cause) => new RuntimeLinkLost({ reason: errorReason(cause) })),
    Stream.catchDefect((defect) =>
      Stream.fail(new RuntimeLinkLost({ reason: errorReason(defect) })),
    ),
    (live) =>
      Stream.concat(
        live,
        Stream.fail(new RuntimeLinkLost({ reason: "Runtime facet stream ended" })),
      ),
  );

const facet = <A, E>(open: (rpc: RuntimeRpc) => Stream.Stream<A, E>) =>
  RuntimeClient.pipe(Effect.map((rpc) => () => liveFacet(open(rpc))));

export class RuntimeApp extends Query.StreamService<RuntimeApp>()("vscope/RuntimeApp", {
  success: RuntimeAppDto,
  error: RuntimeLinkLost,
}) {
  static readonly layer = this.toLayer(facet((rpc) => rpc["runtime.app"]()));
}

export class ActiveDevice extends Query.StreamService<ActiveDevice>()("vscope/ActiveDevice", {
  success: Schema.NullOr(RuntimeActiveDevice),
  error: RuntimeLinkLost,
}) {
  static readonly layer = this.toLayer(facet((rpc) => rpc["device.active"]()));
}

export class DeviceConfig extends Query.StreamService<DeviceConfig>()("vscope/DeviceConfig", {
  success: Schema.NullOr(RuntimeDeviceConfigPayload),
  error: RuntimeLinkLost,
}) {
  static readonly layer = this.toLayer(facet((rpc) => rpc["device.config"]()));
}

export class DeviceStatus extends Query.StreamService<DeviceStatus>()("vscope/DeviceStatus", {
  success: Schema.NullOr(RuntimeControlStatus),
  error: RuntimeLinkLost,
}) {
  static readonly layer = this.toLayer(facet((rpc) => rpc["device.status"]()));
}

export class SnapshotIndex extends Query.StreamService<SnapshotIndex>()("vscope/SnapshotIndex", {
  success: Schema.Array(SnapshotRecord),
  error: RuntimeLinkLost,
}) {
  static readonly layer = this.toLayer(facet((rpc) => rpc["snapshots.index"]()));
}

// The cache never retries a failed stream: it reopens when the entry is
// requested again. While the link is down the App asks every second, as the
// old facet subscriptions' `Stream.retry` did. `prefetch` leaves an open or
// opening stream alone, so a slow reconnect isn't restarted. The daemon's
// SubscriptionRefs replay their current value when a stream reopens.
export const reopenFacets = Effect.sleep("1 second").pipe(
  Effect.andThen(
    Effect.all(
      [
        RuntimeApp.prefetch({}),
        ActiveDevice.prefetch({}),
        DeviceConfig.prefetch({}),
        DeviceStatus.prefetch({}),
        SnapshotIndex.prefetch({}),
      ],
      { discard: true },
    ),
  ),
  Effect.forever,
);

// --- snapshot samples -------------------------------------------------------

export class SnapshotUnknown extends Schema.TaggedError<SnapshotUnknown>()("SnapshotUnknown", {
  id: Schema.String,
}) {}

export class SnapshotSamplesFailed extends Schema.TaggedError<SnapshotSamplesFailed>()(
  "SnapshotSamplesFailed",
  { reason: Schema.String },
) {}

// The record the samples were decoded for travels with them, so a viewer keeps
// showing a capture it already loaded after the live index drops it.
export const SnapshotSampleData = Schema.Struct({
  record: SnapshotRecord,
  samples: LoadedSamples,
});
export type SnapshotSampleData = Schema.Schema.Type<typeof SnapshotSampleData>;

// One entry per snapshot id. A capture's samples never change, so an entry is
// never stale; a failed download stays failed until the tab reloads.
export class SnapshotSamples extends Query.Service<SnapshotSamples>()("vscope/SnapshotSamples", {
  args: { id: Schema.String },
  success: SnapshotSampleData,
  error: Schema.Union([SnapshotUnknown, SnapshotSamplesFailed]),
  staleTime: "Infinity",
}) {
  // The download needs the record's timing, so it waits for the index to hold
  // a value, through a lost link, before it starts.
  static readonly layer = this.toLayer(({ id }) =>
    Effect.gen(function* () {
      const index = yield* SnapshotIndex.changes({}).pipe(
        Stream.filter(AsyncResult.isSuccess),
        Stream.runHead,
      );
      const record = Option.getOrUndefined(index)?.value.find((entry) => entry.id === id);
      if (record === undefined) return yield* new SnapshotUnknown({ id });
      const samples = yield* loadSnapshotSamples({
        id,
        durationSeconds: record.totalDurationSeconds,
        sampleRateHz: record.sampleRateHz,
      }).pipe(
        Effect.timeout("30 seconds"),
        Effect.mapError((cause) => new SnapshotSamplesFailed({ reason: errorReason(cause) })),
      );
      return { record, samples };
    }),
  );
}

// Every query's implementation. The facets require the one RuntimeClient,
// which the App provides alongside them.
export const QueriesLive = Layer.mergeAll(
  RuntimeApp.layer,
  ActiveDevice.layer,
  DeviceConfig.layer,
  DeviceStatus.layer,
  SnapshotSamples.layer.pipe(Layer.provideMerge(SnapshotIndex.layer)),
);
