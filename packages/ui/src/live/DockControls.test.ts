import { describe, expect, it } from "@effect/vitest";
import { RuntimeActivityEntryDto } from "@vscope/shared";
import { Effect } from "effect";
import { Component } from "effect/ui";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator, Story } from "effect/ui/testing";

import { config, device, runtimeApp, status } from "../testFixtures.ts";
import { ActivityControlNoDeps, ClearActivity } from "./ActivityControl.ts";
import {
  ChannelMapControlMessage,
  ChannelMapControlNoDeps,
  DeviceAction,
  RunControlsNoDeps,
  SaveSnapshot,
  SaveSnapshotControlMessage,
  SaveSnapshotControlNoDeps,
  SetChannelMap,
  SetTiming,
  SetTrigger,
  TimingControlMessage,
  TimingControlNoDeps,
  TriggerControlMessage,
  TriggerControlNoDeps,
} from "./DockControls.ts";

const halted = {
  link: "connected",
  activeDevice: device(true),
  status: status("halted", true),
  config: config(),
} as const;

const linked = {
  link: halted.link,
  activeDevice: halted.activeDevice,
  status: halted.status,
} as const;

const button = (name: string) => HtmlLocator.role("button", { name });

describe("dock controls", () => {
  it.effect("enables Run, Stop and Trigger by the device's run state over a live link", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(RunControlsNoDeps, {});
      s.given(() => null, linked);
      s.expect(button("Run")).toBeDisabled(false);
      s.expect(button("Trigger")).toBeDisabled();
      s.click(button("Run"))
        .expectExact(DeviceAction.make({ action: "run" }))
        .resolve(DeviceAction, Component.noop);

      s.loaded("status", status("running"));
      s.expect(button("Stop")).toBeDisabled(false);
      s.expect(button("Trigger")).toBeDisabled(false);

      s.loaded("link", "disconnected");
      s.expect(button("Run")).toBeDisabled();
      s.expect(button("Trigger")).toBeDisabled();

      s.loaded("link", "connected")
        .click(button("Stop"))
        .expectExact(DeviceAction.make({ action: "stop" }))
        .resolve(DeviceAction, Component.noop);
    }),
  );

  it.effect("applies a timebase, keeping the form open until the RPC succeeds", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(TimingControlNoDeps, {});
      s.given((model) => model, halted).send(TimingControlMessage.RequestedOpen());
      expect(s.model.form?.values).toEqual({ total: "2.5", preTrigger: "0.5" });

      s.send(TimingControlMessage.ChangedField({ field: "total", value: " " }))
        .send(TimingControlMessage.Submitted())
        .expectNone();
      expect(s.model.form?.submitted).toBe(true);

      s.send(TimingControlMessage.ChangedField({ field: "total", value: "4" }))
        .send(TimingControlMessage.Submitted())
        .expectExact(SetTiming.make({ totalDurationSeconds: 4, preTriggerSeconds: 0.5 }));
      // Failure (Component.noop) keeps the user's edits open.
      s.resolve(SetTiming, Component.noop);
      expect(s.model.form?.values.total).toBe("4");

      s.send(TimingControlMessage.Submitted())
        .expectExact(SetTiming.make({ totalDurationSeconds: 4, preTriggerSeconds: 0.5 }))
        .resolve(SetTiming, TimingControlMessage.Applied());
      expect(s.model.form).toBeNull();
    }),
  );

  it.effect("applies a trigger only with a finite threshold", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(TriggerControlNoDeps, {});
      s.given((model) => model, halted)
        .send(TriggerControlMessage.RequestedOpen())
        .send(TriggerControlMessage.ChangedThreshold({ value: "   " }))
        .send(TriggerControlMessage.Submitted())
        .expectNone()
        .send(TriggerControlMessage.ChangedThreshold({ value: "-0.75" }))
        .send(TriggerControlMessage.ChangedMode({ mode: "falling" }))
        .send(TriggerControlMessage.Submitted())
        .expectExact(SetTrigger.make({ channel: 1, threshold: -0.75, mode: "falling" }))
        .resolve(SetTrigger, TriggerControlMessage.Applied());
      expect(s.model.form).toBeNull();
    }),
  );

  it.effect("writes only the channels whose mapping changed", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ChannelMapControlNoDeps, {});
      s.given((model) => model, halted).send(ChannelMapControlMessage.RequestedOpen());
      expect(s.model.draft).toEqual([0, 1]);

      s.send(ChannelMapControlMessage.ClickedApply()).expectNone();
      expect(s.model.draft).toBeNull();

      s.send(ChannelMapControlMessage.RequestedOpen())
        .send(ChannelMapControlMessage.ChangedVariable({ channel: 1, variable: 2 }))
        .send(ChannelMapControlMessage.ClickedApply())
        .expectExact(SetChannelMap.make({ writes: [{ channel: 1, variable: 2 }] }))
        .resolve(SetChannelMap, ChannelMapControlMessage.Applied());
      expect(s.model.draft).toBeNull();
    }),
  );

  it.effect("needs a snapshot name before saving and closes on save", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(SaveSnapshotControlNoDeps, {});
      s.given((model) => model, linked)
        .send(SaveSnapshotControlMessage.RequestedOpen())
        .send(SaveSnapshotControlMessage.Submitted())
        .expectNone()
        .send(SaveSnapshotControlMessage.ChangedLabel({ value: "  capture " }))
        .send(SaveSnapshotControlMessage.Submitted())
        .expectExact(SaveSnapshot.make({ label: "capture" }));
      expect(s.model.label).toBe("  capture ");
      s.resolve(SaveSnapshot, SaveSnapshotControlMessage.Saved());
      expect(s.model.label).toBeNull();
    }),
  );

  it.effect("clears the daemon's activity", () =>
    Effect.gen(function* () {
      const app = runtimeApp({
        activity: [
          RuntimeActivityEntryDto.make({
            id: "activity:1",
            level: "error",
            message: "devices/connect: timed out",
            createdAt: "2026-07-12T00:00:01.000Z",
          }),
        ],
      });
      const s = yield* HtmlScene.make(ActivityControlNoDeps, {});
      s.given(() => ({ open: true }), { app })
        .expect(button("Activity, 1 event"))
        .toExist()
        .expect(Locator.text("devices/connect: timed out"))
        .toExist()
        .click(button("Clear"))
        .expectExact(ClearActivity)
        .resolve(ClearActivity, Component.noop);
    }),
  );
});
