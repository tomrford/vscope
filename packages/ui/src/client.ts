import { errorReason, makeRuntimeRpcClient, runtimeRpcSocketUrl } from "@vscope/shared";
import { Cause, Context, Effect, Layer, Schema, Stream, SubscriptionRef } from "effect";
import { RpcClient } from "effect/rpc";
import { Component } from "effect/ui";

export type RuntimeRpc = Effect.Success<ReturnType<typeof makeRuntimeRpcClient>>;

// The app's one RPC client. Its socket reconnects by itself, so a call made
// while the daemon is away fails (or waits for the socket) instead of ending
// the client.
export class RuntimeClient extends Context.Service<RuntimeClient, RuntimeRpc>()(
  "@vscope/ui/RuntimeClient",
) {}

// Whether the socket to the daemon is open: `connecting` until the first
// attempt settles, then whatever the latest attempt reported.
export const LinkStatus = Schema.Literals(["connecting", "connected", "disconnected"]);
export type LinkStatus = typeof LinkStatus.Type;

// The link status as the RPC client's connection hooks report it. This is the
// one source of truth for "is the daemon reachable"; the facet streams retry
// on their own and say nothing about it.
export class RuntimeConnection extends Context.Service<
  RuntimeConnection,
  { readonly status: SubscriptionRef.SubscriptionRef<LinkStatus> }
>()("@vscope/ui/RuntimeConnection") {
  // The status ref and the hooks that write it. The protocol runs `onConnect`
  // once the socket opens and `onDisconnect` after every attempt ends, failed
  // opens included.
  static readonly make = Effect.gen(function* () {
    const status = yield* SubscriptionRef.make<LinkStatus>("connecting");
    const hooks = RpcClient.ConnectionHooks.of({
      onConnect: SubscriptionRef.set(status, "connected"),
      onDisconnect: SubscriptionRef.set(status, "disconnected"),
    });
    return { connection: RuntimeConnection.of({ status }), hooks };
  });

  // Each change of the status, starting with the current one.
  static readonly changes = (connection: RuntimeConnection["Service"]) =>
    SubscriptionRef.changes(connection.status).pipe(Stream.changes);
}

// The client and its connection status, built together so the hooks are the
// ones the client's protocol reads.
export const RuntimeClientLive: Layer.Layer<RuntimeClient | RuntimeConnection> =
  Layer.effectContext(
    Effect.gen(function* () {
      const { connection, hooks } = yield* RuntimeConnection.make;
      const url = runtimeRpcSocketUrl(globalThis.location.href);
      const rpc = yield* makeRuntimeRpcClient(url).pipe(
        Effect.provideService(RpcClient.ConnectionHooks, hooks),
      );
      return Context.make(RuntimeClient, rpc).pipe(Context.add(RuntimeConnection, connection));
    }),
  );

// A Command body over the RuntimeClient: the call, bounded by a timeout, ends
// silently on success and as the component's own message on failure. The
// daemon records the failures it raised in Activity too; a client-side one
// (timeout, lost socket) is only known here.
export const runtimeCall = <Args, Msg>(
  call: (rpc: RuntimeRpc, args: Args) => Effect.Effect<unknown, unknown>,
  onFailure: (reason: string, args: Args) => Msg,
) =>
  RuntimeClient.pipe(
    Effect.map(
      (rpc) => (args: Args) =>
        call(rpc, args).pipe(
          Effect.timeout("15 seconds"),
          Effect.matchCause({
            onSuccess: (): Msg | Component.Noop => Component.noop,
            onFailure: (cause) => onFailure(errorReason(Cause.squash(cause)), args),
          }),
        ),
    ),
  );
