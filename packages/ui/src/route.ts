import { Schema, pipe } from "effect";
import {
  defineRouteUnion,
  literal,
  mapTo,
  oneOf,
  parseUrlWithFallback,
  query,
  root,
} from "foldkit/route";
import type { Url } from "foldkit/url";

// The live scope is the root; snapshot viewing/comparison opens as its own
// route (usually a new tab) identified by the ids it plots.
export const Route = defineRouteUnion({
  LiveRoute: {},
  SnapshotsRoute: { ids: Schema.optionalKey(Schema.String) },
  NotFoundRoute: { path: Schema.String },
});
export type Route = typeof Route.Type;
export type SnapshotsRoute = typeof Route.SnapshotsRoute.Type;

const liveRouter = pipe(root, mapTo(Route.LiveRoute));

const snapshotsRouter = pipe(
  literal("snapshots"),
  query(Schema.Struct({ ids: Schema.optionalKey(Schema.String) })),
  mapTo(Route.SnapshotsRoute),
);

const router = oneOf(liveRouter, snapshotsRouter);

export const parseRoute = (url: Url): Route =>
  parseUrlWithFallback(router, Route.NotFoundRoute)(url);

// The ids query parameter is a comma-separated list of snapshot ids.
export const routeSnapshotIds = (route: SnapshotsRoute): ReadonlyArray<string> =>
  (route.ids ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id !== "");

export const snapshotsHref = (ids: ReadonlyArray<string>): string =>
  snapshotsRouter.build({ ids: ids.join(",") });

export const liveHref = (): string => liveRouter.build();
