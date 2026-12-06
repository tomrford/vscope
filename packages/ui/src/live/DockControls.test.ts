import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { Component } from "effect/ui";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { ToastProvider } from "effect/ui/kit";
import { Locator, Story } from "effect/ui/testing";
import { vi } from "vitest";

import { config, device, runtimeApp, status } from "../testFixtures.ts";
import { failureToast } from "../widgets.ts";
import { ActivityControlMessage, ActivityControlNoDeps, ClearActivity } from "./ActivityControl.ts";
import {
  ChannelMapControlMessage,
  ChannelMapControlNoDeps,
  SetChannelMap,
} from "./ChannelMapControl.ts";
import { RunControlsNoDeps, RunDevice, StopDevice } from "./RunControls.ts";
import {
  SaveSnapshot,
  SaveSnapshotControlMessage,
  SaveSnapshotControlNoDeps,
} from "./SaveSnapshotControl.ts";
import { SetTiming, TimingControlMessage, TimingControlNoDeps } from "./TimingControl.ts";
import { SetTrigger, TriggerControlMessage, TriggerControlNoDeps } from "./TriggerControl.ts";

// Tests run without the StyleX compiler, whose runtime refuses to run
// uncompiled. Class names don't matter to what a test asserts.
vi.mock("@stylexjs/stylex", () => ({
  create: (styles: object) => styles,
  defineVars: (vars: object) => vars,
  createTheme: () => ({}),
  keyframes: () => "keyframes",
  props: () => ({ className: "" }),
}));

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
      s.click(button("Run")).expectExact(RunDevice).resolve(RunDevice, Component.noop);

      s.loaded("status", status("running"));
      s.expect(button("Stop")).toBeDisabled(false);
      s.expect(button("Trigger")).toBeDisabled(false);

      // A lost link disables every control, whatever the device last reported.
      s.loaded("link", "disconnected");
      s.expect(button("Run")).toBeDisabled();
      s.expect(button("Trigger")).toBeDisabled();

      s.loaded("link", "connected")
        .click(button("Stop"))
        .expectExact(StopDevice)
        .resolve(StopDevice, Component.noop);
    }),
  );

  it.effect("applies a timebase from a form seeded on open, and refuses a blank one", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(TimingControlNoDeps, {});
      s.given((model) => model, halted).send(TimingControlMessage.RequestedOpen());
      expect(s.model.form?.values).toEqual({ total: "2.5", preTrigger: "0.5" });

      s.send(TimingControlMessage.ChangedTotal({ value: " " }))
        .send(TimingControlMessage.Submitted())
        .expectNone();
      expect(s.model.form?.submitted).toBe(true);

      s.send(TimingControlMessage.ChangedTotal({ value: "4" }))
        .send(TimingControlMessage.Submitted())
        .expectExact(SetTiming.make({ totalDurationSeconds: 4, preTriggerSeconds: 0.5 }));
      expect(s.model.form).toBeNull();
      s.resolve(SetTiming, TimingControlMessage.FailedSetTiming({ reason: "device busy" })).sent(
        ToastProvider,
        failureToast("timing", "Timebase not applied", "device busy"),
      );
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
        .resolve(SetTrigger, Component.noop);
    }),
  );

  it.effect("writes only the channels whose mapping changed", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ChannelMapControlNoDeps, {});
      s.given((model) => model, halted).send(ChannelMapControlMessage.RequestedOpen());
      expect(s.model.draft).toEqual([0, 1]);

      // An unchanged map closes without a call.
      s.send(ChannelMapControlMessage.ClickedApply()).expectNone();
      expect(s.model.draft).toBeNull();

      s.send(ChannelMapControlMessage.RequestedOpen())
        .send(ChannelMapControlMessage.ChangedVariable({ channel: 1, variable: 2 }))
        .send(ChannelMapControlMessage.ClickedApply())
        .expectExact(SetChannelMap.make({ writes: [{ channel: 1, variable: 2 }] }))
        .resolve(SetChannelMap, Component.noop);
    }),
  );

  it.effect("needs a snapshot name before saving", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(SaveSnapshotControlNoDeps, {});
      s.given((model) => model, linked)
        .send(SaveSnapshotControlMessage.RequestedOpen())
        .send(SaveSnapshotControlMessage.Submitted())
        .expectNone()
        .send(SaveSnapshotControlMessage.ChangedLabel({ value: "  capture " }))
        .send(SaveSnapshotControlMessage.Submitted())
        .expectExact(SaveSnapshot.make({ label: "capture" }));
      expect(s.model.label).toBeNull();
      s.resolve(SaveSnapshot, SaveSnapshotControlMessage.FailedSave({ reason: "no capture" })).sent(
        ToastProvider,
        failureToast("save-snapshot", "Snapshot not saved", "no capture"),
      );
    }),
  );

  it.effect("clears the daemon's activity and reports a failed clear", () =>
    Effect.gen(function* () {
      const app = runtimeApp({
        activity: [
          {
            id: "activity:1",
            level: "error",
            message: "devices/connect: timed out",
            createdAt: "2026-07-12T00:00:01.000Z",
          },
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
        .resolve(ClearActivity, ActivityControlMessage.FailedClear({ reason: "timed out" }))
        .sent(ToastProvider, failureToast("activity", "Couldn't clear activity", "timed out"));
    }),
  );
});
