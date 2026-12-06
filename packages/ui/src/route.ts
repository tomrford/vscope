import { Schema } from "effect";
import { Route } from "effect/ui";

// The live scope is the root; snapshot viewing/comparison opens as its own
// route (usually a new tab) identified by the ids it plots. The catch-all
// keeps every other path parseable, as the Router requires.
export const AppRoute = Route.union({
  Live: Route.make("/"),
  Snapshots: Route.make("/snapshots", { search: { ids: Schema.optional(Schema.String) } }),
  NotFound: Route.make("/*"),
});
export type AppRoute = typeof AppRoute.Type;
export type SnapshotsRoute = typeof AppRoute.cases.Snapshots.Type;
export type NotFoundRoute = typeof AppRoute.cases.NotFound.Type;

// The ids query parameter is a comma-separated list of snapshot ids.
export const routeSnapshotIds = (route: SnapshotsRoute): ReadonlyArray<string> =>
  (route.search.ids ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id !== "");

export const snapshotsHref = (ids: ReadonlyArray<string>): string =>
  AppRoute.Snapshots.href({ search: { ids: ids.join(",") } });

export const liveHref = (): string => AppRoute.Live.href();

// The catch-all captures the path after its leading slash.
export const notFoundPath = (route: NotFoundRoute): string => `/${route.params["*"]}`;
