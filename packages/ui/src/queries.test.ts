import { describe, expect, it } from "@effect/vitest";
import { PersistentId, SnapshotRecord, Timestamp } from "@vscope/shared";
import { Effect, Exit, Fiber, Layer, Option, Queue, Schema, Stream } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Query } from "effect/ui";

import {
  RuntimeLinkLost,
  SnapshotIndex,
  SnapshotSamples,
  SnapshotUnknown,
  liveFacet,
} from "./queries.ts";

const snapshot = SnapshotRecord.make({
  id: PersistentId.make("snap-1"),
  label: "capture",
  device: { name: "test-device" },
  sample: {
    format: "f32le-interleaved-v1",
    channelCount: 2,
    sampleCount: 2,
    byteLength: 16,
    stored: true,
  },
  sampleRateHz: 1000,
  totalDurationSeconds: 0.002,
  preTriggerSeconds: 0,
  channelMap: [0, 1],
  trigger: { threshold: 0, channel: 0, mode: "rising" },
  rtValues: [],
  metadata: { variables: ["a", "b"] },
  favorite: false,
  createdAt: Timestamp.make("2026-07-12T00:00:00.000Z"),
  updatedAt: Timestamp.make("2026-07-12T00:00:00.000Z"),
});

// Lets every fiber the cache forked run to its next wait.
const settle = Effect.forEach(Array.from({ length: 20 }), () => Effect.yieldNow, {
  discard: true,
});

describe("@vscope/ui queries", () => {
  it.effect("stores a lost link over the last value and reopens on prefetch", () =>
    Effect.gen(function* () {
      const values = yield* Queue.unbounded<number>();
      let opens = 0;

      class Facet extends Query.StreamService<Facet>()("test/Facet", {
        success: Schema.Number,
        error: RuntimeLinkLost,
      }) {}

      // The first stream ends after one value, as a dropped socket does; the
      // next one follows the queue, as a reopened facet does.
      const layer = Facet.toLayer(() =>
        liveFacet(
          Stream.suspend(() => {
            opens += 1;
            return opens === 1 ? Stream.make(1) : Stream.fromQueue(values);
          }),
        ),
      );

      yield* Effect.gen(function* () {
        expect(yield* Facet.get({})).toBe(1);
        yield* settle;

        const lost = yield* Facet.peek({});
        expect(AsyncResult.isFailure(lost)).toBe(true);
        expect(Option.map(AsyncResult.error(lost), (error) => error._tag)).toEqual(
          Option.some("RuntimeLinkLost"),
        );
        expect(AsyncResult.value(lost)).toEqual(Option.some(1));

        yield* Facet.prefetch({});
        yield* Queue.offer(values, 2);
        yield* settle;
        const reopened = yield* Facet.peek({});
        expect(AsyncResult.isSuccess(reopened) && reopened.value).toBe(2);
        expect(opens).toBe(2);

        // An open stream is left alone.
        yield* Facet.prefetch({});
        yield* settle;
        expect(opens).toBe(2);
      }).pipe(Effect.provide(Layer.merge(layer, Query.layer())));
    }),
  );

  it.effect("downloads samples once the index knows the record, and fails for unknown ids", () =>
    Effect.gen(function* () {
      const index = yield* Queue.unbounded<ReadonlyArray<SnapshotRecord>>();
      const requests: Array<string> = [];
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (input) => {
        requests.push(String(input));
        return Promise.resolve(
          new Response(new Float32Array([1, 2, 3, 4]).buffer, {
            headers: { "x-vscope-channel-count": "2", "x-vscope-sample-count": "2" },
          }),
        );
      };
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          globalThis.fetch = originalFetch;
        }),
      );

      const layer = SnapshotSamples.layer.pipe(
        Layer.provideMerge(SnapshotIndex.toLayer(() => Stream.fromQueue(index))),
        Layer.merge(Query.layer()),
      );

      yield* Effect.gen(function* () {
        const fiber = yield* SnapshotSamples.get({ id: "snap-1" }).pipe(Effect.forkChild);
        yield* settle;
        // The record's timing comes from the index, so nothing downloads yet.
        expect(requests).toEqual([]);

        yield* Queue.offer(index, [snapshot]);
        const loaded = yield* Fiber.await(fiber);
        expect(requests).toEqual(["/snapshots/snap-1/samples"]);
        expect(Exit.isSuccess(loaded) && loaded.value.record).toEqual(snapshot);
        expect(Exit.isSuccess(loaded) && loaded.value.samples.channels).toEqual([
          [
            { time: 0, value: 1 },
            { time: 0.001, value: 3 },
          ],
          [
            { time: 0, value: 2 },
            { time: 0.001, value: 4 },
          ],
        ]);

        const missing = yield* SnapshotSamples.get({ id: "snap-2" }).pipe(Effect.flip);
        expect(missing).toEqual(new SnapshotUnknown({ id: "snap-2" }));
        expect(requests).toHaveLength(1);
      }).pipe(Effect.provide(layer));
    }),
  );
});
