import { errorReason, makeRuntimeRpcClient, runtimeRpcSocketUrl } from "@vscope/shared";
import { Cause, Context, Effect, Layer, Schema, Stream, SubscriptionRef } from "effect";
import { RpcClient } from "effect/rpc";
import { Command, Component } from "effect/ui";
import { Toaster } from "effect/ui/kit";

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
  static readonly make = Effect.gen(function* () {
    const status = yield* SubscriptionRef.make<LinkStatus>("connecting");
    const hooks = RpcClient.ConnectionHooks.of({
      onConnect: SubscriptionRef.set(status, "connected"),
      onDisconnect: SubscriptionRef.set(status, "disconnected"),
    });
    return { connection: RuntimeConnection.of({ status }), hooks };
  });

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

// Typed failure kept in the Command error channel so Effect UI's query cache
// sees Exit.Failure and rolls back optimistic patches while Toaster notifies.
export class RpcFailed extends Schema.TaggedError<RpcFailed>()("RpcFailed", {
  reason: Schema.String,
}) {}

export interface FailureToast<Args> {
  readonly id: string | ((args: Args) => string);
  readonly title: string | ((args: Args) => string);
}

export const runWithToast = (
  effect: Effect.Effect<unknown, unknown>,
  toast: { readonly id: string; readonly title: string },
): Effect.Effect<void, RpcFailed, Toaster> =>
  Toaster.use((toaster) =>
    effect.pipe(
      Effect.timeout("15 seconds"),
      Effect.asVoid,
      Effect.catchCause((cause) => {
        const reason = errorReason(Cause.squash(cause));
        return toaster
          .add({
            id: toast.id,
            title: toast.title,
            description: reason,
            type: "error",
            priority: "high",
          })
          .pipe(Effect.andThen(Effect.fail(new RpcFailed({ reason }))));
      }),
    ),
  );

const resolveToast = <Args>(failure: FailureToast<Args>, args: Args) => ({
  id: typeof failure.id === "function" ? failure.id(args) : failure.id,
  title: typeof failure.title === "function" ? failure.title(args) : failure.title,
});

// Command body over RuntimeClient: bounded by a timeout, posts an error toast
// and fails with RpcFailed so any optimistic query patch rolls back.
export const rpcCommand = <Args>(
  call: (rpc: RuntimeRpc, args: Args) => Effect.Effect<unknown, unknown>,
  failure: FailureToast<Args>,
) =>
  Effect.gen(function* () {
    const rpc = yield* RuntimeClient;
    const toaster = yield* Toaster;
    return (args: Args) =>
      runWithToast(call(rpc, args), resolveToast(failure, args)).pipe(
        Effect.provideService(Toaster, toaster),
      );
  });

// Maps an RpcFailed command to Component.noop on both outcomes (toast already sent).
export const quiet = Command.match<void, RpcFailed, Component.Noop, Component.Noop>({
  onSuccess: () => Component.noop,
  onFailure: () => Component.noop,
});

// Maps an RpcFailed command to `message` on success and Component.noop on failure.
export const onOk = <M>(message: M) =>
  Command.match<void, RpcFailed, M, Component.Noop>({
    onSuccess: () => message,
    onFailure: () => Component.noop,
  });
