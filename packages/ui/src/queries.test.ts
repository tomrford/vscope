import { describe, expect, it } from "@effect/vitest";
import { RuntimePortInfo } from "@vscope/shared";
import { Effect, Exit, Layer, Option, Queue, Schema, Stream } from "effect";
import { AsyncResult } from "effect/reactivity";
import { TestClock } from "effect/testing";
import { Query } from "effect/ui";
import { Toaster } from "effect/ui/kit";
import { TestQuery } from "effect/ui/testing";

import { RuntimeConnection, RpcFailed, runWithToast } from "./client.ts";
import { RuntimeLink, SerialPorts, SnapshotSamples, followFacet } from "./queries.ts";
import { SnapshotSamplesError } from "./snapshotplot.ts";

// Lets every fiber the cache forked run to its next wait.
const settle = Effect.forEach(Array.from({ length: 20 }), () => Effect.yieldNow, {
  discard: true,
});

class LinkLost extends Schema.TaggedError<LinkLost>()("LinkLost", {
  message: Schema.optional(Schema.String),
}) {}

describe("@vscope/ui queries", () => {
  it.effect(
    "a facet keeps its last value through a lost link and follows the reopened stream",
    () =>
      Effect.gen(function* () {
        const values = yield* Queue.unbounded<number>();
        let opens = 0;

        class Facet extends Query.StreamService<Facet>()("test/Facet", {
          success: Schema.Finite,
        }) {}

        // The first stream fails after one value, as a dropped socket does; the
        // second ends, as a daemon closing it does; the third follows the queue.
        const layer = Facet.toLayer(() =>
          followFacet(
            Stream.suspend(() => {
              opens += 1;
              if (opens === 1) return Stream.concat(Stream.make(1), Stream.fail(new LinkLost()));
              if (opens === 2) return Stream.make(2);
              return Stream.fromQueue(values);
            }),
          ),
        );

        yield* Effect.gen(function* () {
          expect(yield* Facet.get({})).toBe(1);
          yield* settle;
          // Down: the entry still holds its value, with no failure over it.
          const down = yield* Facet.peek({});
          expect(AsyncResult.isSuccess(down)).toBe(true);
          expect(AsyncResult.value(down)).toEqual(Option.some(1));
          expect(opens).toBe(1);

          // The stream reopens on its own schedule, with nothing asking.
          yield* TestClock.adjust("100 millis");
          yield* settle;
          expect(AsyncResult.value(yield* Facet.peek({}))).toEqual(Option.some(2));

          yield* TestClock.adjust("1 second");
          yield* Queue.offer(values, 3);
          yield* settle;
          expect(opens).toBe(3);
          expect(AsyncResult.value(yield* Facet.peek({}))).toEqual(Option.some(3));
        }).pipe(Effect.provide(Layer.merge(layer, Query.layer())));
      }),
  );

  it.effect("the link follows the RPC client's connection hooks", () =>
    Effect.gen(function* () {
      const { connection, hooks } = yield* RuntimeConnection.make;
      const layer = RuntimeLink.layer.pipe(
        Layer.provide(Layer.succeed(RuntimeConnection, connection)),
        Layer.merge(Query.layer()),
      );

      yield* Effect.gen(function* () {
        expect(yield* RuntimeLink.get({})).toBe("connecting");

        yield* hooks.onConnect;
        yield* settle;
        expect(AsyncResult.value(yield* RuntimeLink.peek({}))).toEqual(Option.some("connected"));

        // A dropped socket, and each failed attempt to reopen it, report down.
        yield* hooks.onDisconnect;
        yield* hooks.onDisconnect;
        yield* settle;
        expect(AsyncResult.value(yield* RuntimeLink.peek({}))).toEqual(Option.some("disconnected"));

        yield* hooks.onConnect;
        yield* settle;
        expect(AsyncResult.value(yield* RuntimeLink.peek({}))).toEqual(Option.some("connected"));
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("the port scan runs again for every new reader and every invalidation", () =>
    Effect.gen(function* () {
      let scans = 0;
      const layer = SerialPorts.toLayer(() =>
        Effect.sync(() => {
          scans += 1;
          return [RuntimePortInfo.make({ path: `/dev/tty.${scans}` })];
        }),
      );

      yield* Effect.gen(function* () {
        expect(yield* SerialPorts.get({})).toEqual([RuntimePortInfo.make({ path: "/dev/tty.1" })]);
        // A second reader, as the menu opening again, never gets the old scan.
        expect(yield* SerialPorts.get({})).toEqual([RuntimePortInfo.make({ path: "/dev/tty.2" })]);

        yield* SerialPorts.invalidate();
        expect(yield* SerialPorts.get({})).toEqual([RuntimePortInfo.make({ path: "/dev/tty.3" })]);
        expect(
          (yield* TestQuery.fetches).filter(({ query }) => query === "vscope/SerialPorts"),
        ).toHaveLength(3);
      }).pipe(Effect.provide(Layer.merge(layer, TestQuery.layer())));
    }),
  );

  it.effect("downloads samples with the timing it is given and reports why a download failed", () =>
    Effect.gen(function* () {
      const requests: Array<string> = [];
      let status = 200;
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (input) => {
        requests.push(String(input));
        return Promise.resolve(
          new Response(new Float32Array([1, 2, 3, 4]).buffer, {
            status,
            headers: { "x-vscope-channel-count": "2", "x-vscope-sample-count": "2" },
          }),
        );
      };
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          globalThis.fetch = originalFetch;
        }),
      );

      yield* Effect.gen(function* () {
        const loaded = yield* SnapshotSamples.get({
          id: "snap-1",
          durationSeconds: 0.002,
          sampleRateHz: 1000,
        });
        expect(requests).toEqual(["/snapshots/snap-1/samples"]);
        expect(loaded.channels).toEqual([
          [
            { time: 0, value: 1 },
            { time: 0.001, value: 3 },
          ],
          [
            { time: 0, value: 2 },
            { time: 0.001, value: 4 },
          ],
        ]);

        status = 500;
        const failed = yield* SnapshotSamples.get({
          id: "snap-2",
          durationSeconds: 0.002,
          sampleRateHz: 1000,
        }).pipe(Effect.exit);
        expect(Exit.isFailure(failed)).toBe(true);
        expect(Exit.findErrorOption(failed)).toEqual(
          Option.some(new SnapshotSamplesError({ reason: "Sample download failed (500)." })),
        );
      }).pipe(Effect.provide(Layer.merge(SnapshotSamples.layer, Query.layer())));
    }),
  );

  it.effect("posts an error toast and fails with RpcFailed on command failure", () =>
    Effect.gen(function* () {
      const ok = yield* runWithToast(Effect.succeed("done"), { id: "save", title: "Not saved" });
      expect(ok).toBeUndefined();

      const failed = yield* runWithToast(Effect.fail(new LinkLost({ message: "disk full" })), {
        id: "save",
        title: "Not saved",
      }).pipe(Effect.exit);
      expect(Exit.findErrorOption(failed)).toEqual(
        Option.some(new RpcFailed({ reason: "disk full" })),
      );

      const toaster = yield* Toaster;
      const posted = yield* toaster.requests.pipe(Stream.take(1), Stream.runCollect);
      expect(posted).toEqual([
        {
          _tag: "RequestedAdd",
          toast: {
            id: "save",
            title: "Not saved",
            description: "disk full",
            type: "error",
            priority: "high",
          },
        },
      ]);
    }).pipe(Effect.provide(Toaster.layer)),
  );
});
