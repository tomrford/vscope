import { Schema } from "effect";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { RpcFailed, quiet, rpcCommand } from "../client.ts";
import { appOf, formatDate, runtimeApp } from "../daemon.ts";
import { appStyles, sx } from "../styles.ts";
import { Button, ButtonLabel, StyledPopover } from "../widgets.ts";

export const ActivityControlMessage = UiSchema.TaggedEnum({
  RequestedOpen: {},
  RequestedClose: {},
  ClickedClear: {},
});
type ActivityControlMessage = typeof ActivityControlMessage.Type;

export class ClearActivity extends Command.Service<ClearActivity>()("vscope/ClearActivity", {
  success: Schema.Void,
  error: RpcFailed,
}) {
  static readonly layer = this.toLayer(
    rpcCommand((rpc) => rpc["activity.clear"](), {
      id: "activity",
      title: "Couldn't clear activity",
    }),
  );
}

// The daemon's warnings and errors, newest first, behind a badge.
export const ActivityControlNoDeps = Html.component({
  name: "ActivityControl",
  model: Schema.Struct({ open: Schema.Boolean }),
  message: ActivityControlMessage,
  queries: { app: runtimeApp },
  restore: false,
}).make({
  init: () => ({ open: false }),
  update: {
    RequestedOpen: ($) => $.evolve({ open: true }),
    RequestedClose: ($) => $.evolve({ open: false }),
    ClickedClear: ($) => $.run(ClearActivity.make().pipe(quiet)),
  },
  view: (h, model) => {
    const activity = appOf(h.queries.app)?.activity ?? [];
    const count = activity.length;
    const label =
      count === 0 ? "Activity" : `Activity, ${count} ${count === 1 ? "event" : "events"}`;
    return StyledPopover(h, {
      open: model.open,
      side: "bottom",
      align: "end",
      onOpen: () => ActivityControlMessage.RequestedOpen(),
      onClose: () => ActivityControlMessage.RequestedClose(),
      popupStyles: [appStyles.popoverPanel, appStyles.activityPopover],
      popupLabel: "Runtime activity",
      trigger: (popover) =>
        popover
          .trigger({
            element: sx(
              h.button.attr("aria-label", label).attr("title", label),
              appStyles.controlShape,
              appStyles.btn,
              model.open && appStyles.btnActive,
              appStyles.activityButton,
            ),
          })
          .children(
            "Activity",
            count > 0
              ? sx(
                  h.span,
                  appStyles.activityBadge,
                  activity.some((entry) => entry.level === "error")
                    ? null
                    : appStyles.activityBadgeWarning,
                ).children(count > 99 ? "99+" : String(count))
              : null,
          ),
      content: (popover) => [
        sx(h.div, appStyles.popoverHeader).children(
          h.div(
            popover.title(sx(h.h2, appStyles.cardTitle)).children("Activity"),
            sx(h.p, appStyles.activityHint).children("Runtime warnings and errors · newest first"),
          ),
          Button(h, { small: true })
            .disabled(count === 0 || h.isRunning(ClearActivity))
            .on("click", ActivityControlMessage.ClickedClear())
            .children(ButtonLabel(h, "Clear")),
        ),
        count === 0
          ? sx(h.div, appStyles.activityEmpty).children("No warnings or errors.")
          : sx(h.div.attr("role", "list"), appStyles.activityList).children(
              activity.map((entry) =>
                sx(h.div.key(entry.id).attr("role", "listitem"), appStyles.activityEntry).children(
                  sx(h.div, appStyles.activityEntryHeader).children(
                    sx(
                      h.span,
                      appStyles.activityLevel,
                      entry.level === "error"
                        ? appStyles.activityLevelError
                        : appStyles.activityLevelWarning,
                    ).children(entry.level),
                    sx(h.time.attr("datetime", entry.createdAt), appStyles.activityTime).children(
                      formatDate(entry.createdAt),
                    ),
                  ),
                  sx(h.p, appStyles.activityMessage).children(entry.message),
                ),
              ),
            ),
      ],
    });
  },
});

export const ActivityControl = ActivityControlNoDeps.pipe(Component.provide(ClearActivity.layer));
