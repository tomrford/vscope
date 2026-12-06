import { errorReason, makeRuntimeRpcClient, runtimeRpcSocketUrl } from "@vscope/shared";
import { Cause, Context, Effect, Layer, Schema, Stream, SubscriptionRef } from "effect";
import { RpcClient } from "effect/rpc";
import { Component } from "effect/ui";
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

export interface FailureToast<Args> {
  readonly id: string | ((args: Args) => string);
  readonly title: string | ((args: Args) => string);
}

// Runs an RPC effect bounded by a timeout; on failure posts an error toast via
// Toaster and returns Component.noop, on success returns onSuccess().
export const runWithToast = <Msg>(
  effect: Effect.Effect<unknown, unknown>,
  toast: { readonly id: string; readonly title: string },
  onSuccess: () => Msg,
): Effect.Effect<Msg | Component.Noop, never, Toaster> =>
  Toaster.use((toaster) =>
    effect.pipe(
      Effect.timeout("15 seconds"),
      Effect.matchCauseEffect({
        onSuccess: (): Effect.Effect<Msg | Component.Noop> => Effect.succeed(onSuccess()),
        onFailure: (cause): Effect.Effect<Msg | Component.Noop> =>
          toaster
            .add({
              id: toast.id,
              title: toast.title,
              description: errorReason(Cause.squash(cause)),
              type: "error",
              priority: "high",
            })
            .pipe(Effect.as(Component.noop)),
      }),
    ),
  );

const resolveToast = <Args>(failure: FailureToast<Args>, args: Args) => ({
  id: typeof failure.id === "function" ? failure.id(args) : failure.id,
  title: typeof failure.title === "function" ? failure.title(args) : failure.title,
});

// Silent Command body over RuntimeClient: posts an error toast on failure and
// sends no message back to the component.
export const rpcCommand = <Args>(
  call: (rpc: RuntimeRpc, args: Args) => Effect.Effect<unknown, unknown>,
  failure: FailureToast<Args>,
) =>
  Effect.gen(function* () {
    const rpc = yield* RuntimeClient;
    const toaster = yield* Toaster;
    return (args: Args) =>
      runWithToast(call(rpc, args), resolveToast(failure, args), () => Component.noop).pipe(
        Effect.provideService(Toaster, toaster),
        Effect.asVoid,
      );
  });

// Command body that notifies the component on success (for example to close a
// form popover) and leaves it untouched with a toast on failure so edits stay
// on screen.
export const rpcAction = <Args, Msg>(
  call: (rpc: RuntimeRpc, args: Args) => Effect.Effect<unknown, unknown>,
  failure: FailureToast<Args>,
  onSuccess: (args: Args) => Msg,
) =>
  Effect.gen(function* () {
    const rpc = yield* RuntimeClient;
    const toaster = yield* Toaster;
    return (args: Args) =>
      runWithToast(call(rpc, args), resolveToast(failure, args), () => onSuccess(args)).pipe(
        Effect.provideService(Toaster, toaster),
      );
  });
