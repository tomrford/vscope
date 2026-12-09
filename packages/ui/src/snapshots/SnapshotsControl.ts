import { PersistentId, SnapshotRecord } from "@vscope/shared";
import { Effect, Layer, Schema } from "effect";
import { Command, Component, UiSchema, UiStruct } from "effect/ui";
import { Html, HtmlFiles } from "effect/ui/html";
import { AlertDialog, Toaster } from "effect/ui/kit";

import { RpcFailed, quiet, rpcCommand, runWithToast } from "../client.ts";
import { formatDate, formatNumber, latest, snapshotIndex } from "../daemon.ts";
import { SnapshotIndex } from "../queries.ts";
import { snapshotsHref } from "../route.ts";
import { loadSnapshotSamples, snapshotsCompatible } from "../snapshotplot.ts";
import { appStyles, sx } from "../styles.ts";
import { Button, ButtonLabel, DockTrigger, LinkButton, StyledDialog } from "../widgets.ts";
import { snapshotCsvFile } from "./csv.ts";

export const SnapshotsControlMessage = UiSchema.TaggedEnum({
  RequestedOpen: {},
  RequestedClose: {},
  ToggledCompare: { id: PersistentId },
  ClickedExport: { id: PersistentId },
  ClickedFavorite: { id: PersistentId, favorite: Schema.Boolean },
  ClickedDelete: { id: PersistentId },
  RequestedCloseDelete: {},
  ConfirmedDelete: { id: PersistentId },
});
type SnapshotsControlMessage = typeof SnapshotsControlMessage.Type;

export class DeleteSnapshot extends Command.Service<DeleteSnapshot>()("vscope/DeleteSnapshot", {
  args: { id: PersistentId },
  success: Schema.Void,
  error: RpcFailed,
  optimistic: ({ id }) => [
    SnapshotIndex.patch({}, (index) => index.filter((record) => record.id !== id)),
  ],
}) {
  static readonly layer = this.toLayer(
    rpcCommand((rpc, { id }: { readonly id: PersistentId }) => rpc["snapshots.delete"]({ id }), {
      id: "delete-snapshot",
      title: "Snapshot not deleted",
    }),
  );
}

// Queued per snapshot id so rapid toggles stay ordered without blocking other rows.
export class SetSnapshotFavorite extends Command.Service<SetSnapshotFavorite>()(
  "vscope/SetSnapshotFavorite",
  {
    args: { id: PersistentId, favorite: Schema.Boolean },
    success: Schema.Void,
    error: RpcFailed,
    mode: "queue",
    group: ["id"],
    optimistic: ({ id, favorite }) => [
      SnapshotIndex.patch({}, (index) =>
        index.map((record) =>
          record.id === id ? SnapshotRecord.make({ ...record, favorite }) : record,
        ),
      ),
    ],
  },
) {
  static readonly layer = this.toLayer(
    rpcCommand(
      (rpc, payload: { readonly id: PersistentId; readonly favorite: boolean }) =>
        rpc["snapshots.favorite"](payload),
      { id: "favorite-snapshot", title: "Favourite not saved" },
    ),
  );
}

// Fetches samples directly from the daemon without populating the viewer query cache.
export class ExportSnapshotCsv extends Command.Service<ExportSnapshotCsv>()(
  "vscope/ExportSnapshotCsv",
  {
    args: { id: PersistentId, record: SnapshotRecord },
    success: Schema.Void,
    error: RpcFailed,
    mode: "switch",
    group: ["id"],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const toaster = yield* Toaster;
      return ({ record }: { readonly id: PersistentId; readonly record: SnapshotRecord }) =>
        runWithToast(
          loadSnapshotSamples({
            id: record.id,
            durationSeconds: record.totalDurationSeconds,
            sampleRateHz: record.sampleRateHz,
          }).pipe(
            Effect.flatMap((samples) => HtmlFiles.download(snapshotCsvFile([{ record, samples }]))),
          ),
          { id: `export-snapshot-${record.id}`, title: "Snapshot not exported" },
        ).pipe(Effect.provideService(Toaster, toaster));
    }),
  );
}

const Model = Schema.Struct({
  open: Schema.Boolean,
  // Captures picked for comparison, in the order picked. The first one is
  // the anchor the others must match.
  compare: Schema.Array(PersistentId),
  deleting: Schema.NullOr(PersistentId),
});
type Model = typeof Model.Type;

const live = (model: Model, index: ReadonlyArray<SnapshotRecord>) => ({
  compare: model.compare.filter((id) => index.some((record) => record.id === id)),
  deleting: index.find((record) => record.id === model.deleting) ?? null,
});

export const SnapshotsControlNoDeps = Html.component({
  name: "SnapshotsControl",
  model: Model,
  message: SnapshotsControlMessage,
  queries: { snapshots: snapshotIndex },
  // The comparison picks are the user's; the dialogs are transient.
  restore: (model) => UiStruct.evolve(model, { open: false, deleting: null }),
}).make({
  init: () => ({ open: false, compare: [], deleting: null }),
  update: {
    RequestedOpen: ($) => $.evolve({ open: true }),
    RequestedClose: ($) => $.evolve({ open: false, deleting: null }),
    ToggledCompare: ($, { id }) => {
      const index = latest($.queries.snapshots, []);
      const { compare } = live($.model, index);
      if (compare.includes(id)) {
        return $.evolve({ compare: () => compare.filter((entry) => entry !== id) });
      }
      const anchor = index.find((record) => record.id === compare[0]);
      const record = index.find((entry) => entry.id === id);
      if (record === undefined || (anchor !== undefined && !snapshotsCompatible(anchor, record))) {
        return $.model;
      }
      return $.evolve({ compare: () => [...compare, id] });
    },
    ClickedExport: ($, { id }) => {
      const record = latest($.queries.snapshots, []).find((entry) => entry.id === id);
      if (record === undefined || !record.sample.stored) return $.model;
      return $.run(ExportSnapshotCsv.make({ id, record }).pipe(quiet));
    },
    ClickedFavorite: ($, { id, favorite }) =>
      $.run(SetSnapshotFavorite.make({ id, favorite }).pipe(quiet)),
    ClickedDelete: ($, { id }) => $.evolve({ deleting: id }),
    RequestedCloseDelete: ($) => $.evolve({ deleting: null }),
    ConfirmedDelete: ($, { id }) =>
      $.evolve({
        deleting: null,
        compare: (compare) => compare.filter((entry) => entry !== id),
      }).run(DeleteSnapshot.make({ id }).pipe(quiet)),
  },
  view: (h, model) => {
    const index = latest(h.queries.snapshots, []);
    const { compare, deleting } = live(model, index);
    const anchor = index.find((record) => record.id === compare[0]);
    return h.div(
      StyledDialog(h, {
        key: "list",
        open: model.open,
        onOpen: () => SnapshotsControlMessage.RequestedOpen(),
        onClose: () => SnapshotsControlMessage.RequestedClose(),
        trigger: (dialog) =>
          dialog
            .trigger(DockTrigger(h, model.open, "snapshots"))
            .children(ButtonLabel(h, "Snapshots")),
        content: (dialog) => [
          sx(h.div, appStyles.dialogHeader).children(
            h.div(
              dialog.title(sx(h.h2, appStyles.dialogTitle)).children("Snapshots"),
              dialog
                .description(sx(h.p, appStyles.helperText))
                .children(
                  "Saved high-resolution captures · comparisons require matching timing and channel labels",
                ),
            ),
            sx(h.div, appStyles.cluster).children(
              compare.length >= 2
                ? LinkButton(h, snapshotsHref(compare), {
                    primary: true,
                    small: true,
                  }).children(`Compare (${compare.length})`)
                : null,
              dialog.close(Button(h, { small: true })).children(ButtonLabel(h, "Close")),
            ),
          ),
          sx(h.div, appStyles.tableWrap).children(
            sx(h.table, appStyles.table).children(
              h.thead(
                h.tr(
                  [
                    "",
                    "Name",
                    "Device",
                    "Channels",
                    "Samples",
                    "Duration",
                    "Created",
                    "Actions",
                  ].map((label) =>
                    sx(
                      h.th,
                      appStyles.tableHead,
                      label === "Actions" && appStyles.tableActions,
                    ).children(label),
                  ),
                ),
              ),
              h.tbody(
                index.length === 0
                  ? h.tr(
                      sx(h.td.attr("colspan", "8"), appStyles.tableEmpty).children(
                        "No saved snapshots.",
                      ),
                    )
                  : index.map((snapshot) =>
                      viewRow(h, snapshot, {
                        selected: compare.includes(snapshot.id),
                        compatible: anchor === undefined || snapshotsCompatible(anchor, snapshot),
                        exporting: h.isRunning(ExportSnapshotCsv, { id: snapshot.id }),
                      }),
                    ),
              ),
            ),
          ),
        ],
      }),
      AlertDialog(h, {
        key: "delete",
        props: { open: deleting !== null },
        onEmit: {
          RequestedOpen: () => undefined,
          RequestedClose: () => SnapshotsControlMessage.RequestedCloseDelete(),
          Settled: () => undefined,
        },
        view: (alert) =>
          h.div(
            deleting === null
              ? null
              : alert.portal(h.div)?.children(
                  alert.viewport(h.div).children(
                    alert
                      .popup(sx(h.div, appStyles.deletePopover, appStyles.deleteDialog))
                      .children(
                        alert
                          .title(sx(h.h2, appStyles.deletePrompt))
                          .children(`Delete “${deleting.label}”?`),
                        alert
                          .description(sx(h.p, appStyles.helperText))
                          .children("The capture and its samples are removed."),
                        sx(h.div, appStyles.popoverActions).children(
                          alert
                            .initialFocus(alert.close(Button(h, { small: true })))
                            .children(ButtonLabel(h, "Cancel")),
                          Button(h, { variant: "stop", small: true })
                            .on(
                              "click",
                              SnapshotsControlMessage.ConfirmedDelete({ id: deleting.id }),
                            )
                            .children(ButtonLabel(h, "Delete")),
                        ),
                      ),
                  ),
                ),
          ),
      }),
    );
  },
});

type H = Html.H<SnapshotsControlMessage>;

const BinIcon = (h: H) =>
  h.svg
    .attrs({
      viewBox: "0 0 24 24",
      width: "15",
      height: "15",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "1.8",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": "true",
    })
    .children(h.path.attr("d", "M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m4 4v5m4-5v5"));

const viewRow = (
  h: H,
  snapshot: SnapshotRecord,
  state: {
    readonly selected: boolean;
    readonly compatible: boolean;
    readonly exporting: boolean;
  },
) => {
  const compatible = state.selected || state.compatible;
  const favoriteLabel = snapshot.favorite
    ? `Remove ${snapshot.label} from favourites`
    : `Add ${snapshot.label} to favourites`;
  return sx(h.tr.key(snapshot.id), appStyles.tableRow).children(
    sx(h.td, appStyles.tableCell).children(
      h.input
        .attr("type", "checkbox")
        .checked(state.selected)
        .disabled(!compatible)
        .on("change", SnapshotsControlMessage.ToggledCompare({ id: snapshot.id }))
        .attr(
          "title",
          compatible
            ? `Select ${snapshot.label} for comparison`
            : "Timing or channel labels do not match the selected capture",
        )
        .attr("aria-label", `Select ${snapshot.label} for comparison`),
    ),
    sx(h.td, appStyles.tableCell, appStyles.tableName).children(snapshot.label),
    sx(h.td, appStyles.tableCell).children(snapshot.device.name),
    sx(h.td, appStyles.tableCell).children(String(snapshot.sample.channelCount)),
    sx(h.td, appStyles.tableCell).children(String(snapshot.sample.sampleCount)),
    sx(h.td, appStyles.tableCell).children(`${formatNumber(snapshot.totalDurationSeconds)} s`),
    sx(h.td, appStyles.tableCell).children(formatDate(snapshot.createdAt)),
    sx(h.td, appStyles.tableCell, appStyles.tableActions).children(
      sx(h.div, appStyles.cluster, appStyles.tableActionsCluster).children(
        LinkButton(h, snapshotsHref([snapshot.id]), { small: true }).children("View"),
        Button(h, { small: true })
          .disabled(!snapshot.sample.stored || state.exporting)
          .attr("aria-busy", state.exporting ? "true" : undefined)
          .attr("aria-label", `Export ${snapshot.label} as CSV`)
          .attr(
            "title",
            snapshot.sample.stored
              ? `Export ${snapshot.label} as CSV`
              : "Snapshot samples not stored",
          )
          .on("click", SnapshotsControlMessage.ClickedExport({ id: snapshot.id }))
          .children(ButtonLabel(h, state.exporting ? "Exporting…" : "CSV")),
        sx(Button(h, { small: true }), appStyles.iconButton, snapshot.favorite && appStyles.starred)
          .attr("aria-label", favoriteLabel)
          .attr("aria-pressed", snapshot.favorite ? "true" : "false")
          .attr("title", favoriteLabel)
          .on(
            "click",
            SnapshotsControlMessage.ClickedFavorite({
              id: snapshot.id,
              favorite: !snapshot.favorite,
            }),
          )
          .children(snapshot.favorite ? "★" : "☆"),
        sx(Button(h, { small: true }), appStyles.iconButton)
          .attr("aria-label", `Delete ${snapshot.label}`)
          .attr("title", `Delete ${snapshot.label}`)
          .on("click", SnapshotsControlMessage.ClickedDelete({ id: snapshot.id }))
          .children(BinIcon(h)),
      ),
    ),
  );
};

export const SnapshotsControl = SnapshotsControlNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(DeleteSnapshot.layer, SetSnapshotFavorite.layer, ExportSnapshotCsv.layer),
  ),
);
