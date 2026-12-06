import { describe, expect, it } from "@effect/vitest";
import { DEFAULT_SETTINGS, RuntimeSettingsPatchRequest } from "@vscope/shared";
import { Effect, Option } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { ToastProvider } from "effect/ui/kit";
import { Locator, Story } from "effect/ui/testing";
import { vi } from "vitest";

import { runtimeApp } from "../testFixtures.ts";
import { failureToast } from "../widgets.ts";
import {
  PatchSettings,
  SettingsControlMessage,
  SettingsControlNoDeps,
  SettingsForm,
  formFromSettings,
  settingsPatch,
} from "./SettingsControl.ts";

// Tests run without the StyleX compiler, whose runtime refuses to run
// uncompiled. Class names don't matter to what a test asserts.
vi.mock("@stylexjs/stylex", () => ({
  create: (styles: object) => styles,
  defineVars: (vars: object) => vars,
  createTheme: () => ({}),
  keyframes: () => "keyframes",
  props: () => ({ className: "" }),
}));

const story = () =>
  Story.make(SettingsControlNoDeps, {}).pipe(
    Effect.map((s) => s.given((model) => model, { app: runtimeApp() })),
  );

describe("SettingsControl", () => {
  it.effect("opens on the daemon's settings and keeps edits when they change underneath", () =>
    Effect.gen(function* () {
      const s = yield* story();
      s.send(SettingsControlMessage.RequestedOpen());
      expect(s.model.form?.values.port).toBe("5174");

      s.send(SettingsControlMessage.ChangedText({ name: "port", value: "6000" })).loaded(
        "app",
        runtimeApp({ settings: { ...DEFAULT_SETTINGS, theme: "dark" } }),
      );
      expect(s.model.form?.values.port).toBe("6000");
      expect(s.model.form?.values.theme).toBe("system");

      // A stray press outside keeps the edits; Escape closes.
      s.send(SettingsControlMessage.RequestedClose({ reason: "outside-press" }));
      expect(s.model.form).not.toBeNull();
      s.send(SettingsControlMessage.RequestedClose({ reason: "escape-key" }));
      expect(s.model.form).toBeNull();
    }),
  );

  it.effect("refuses an invalid form and applies a valid one in one call", () =>
    Effect.gen(function* () {
      const s = yield* story();
      s.send(SettingsControlMessage.RequestedOpen())
        .send(SettingsControlMessage.ChangedTheme({ theme: "dark" }))
        .send(SettingsControlMessage.ChangedText({ name: "port", value: "70000" }))
        .send(SettingsControlMessage.Submitted())
        .expectNone();
      const form = s.model.form;
      expect(form === null ? null : SettingsForm.validate(form).fields.port._tag).toBe("Invalid");

      s.send(SettingsControlMessage.ChangedText({ name: "port", value: "6000" }))
        .send(SettingsControlMessage.Submitted())
        .expectExact(PatchSettings);
      expect(s.model.form).toBeNull();
      const patch = s.pending[0]?.command.args;
      expect(patch).toEqual({
        patch: RuntimeSettingsPatchRequest.make({
          theme: "dark",
          defaultSerialConfig: { ...DEFAULT_SETTINGS.defaultSerialConfig },
          polling: { ...DEFAULT_SETTINGS.polling },
          snapshots: { retentionDays: "never" },
          liveView: { bufferDurationSeconds: 30 },
          network: { port: 6000 },
        }),
      });
      s.resolve(PatchSettings, SettingsControlMessage.FailedPatch({ reason: "disk full" })).sent(
        ToastProvider,
        failureToast("settings", "Settings weren't saved", "disk full"),
      );
    }),
  );

  it("checks each field against the daemon's settings schema", () => {
    const form = (patch: Partial<typeof SettingsForm.State.Type.values>) =>
      settingsPatch({ ...formFromSettings(DEFAULT_SETTINGS).values, ...patch });
    expect(Option.isSome(form({}))).toBe(true);
    expect(Option.isNone(form({ baudRate: "0" }))).toBe(true);
    expect(Option.isNone(form({ stateHz: "60" }))).toBe(true);
    expect(Option.isNone(form({ frameHz: "0" }))).toBe(true);
    expect(Option.isNone(form({ serialTimeoutMs: "1.5" }))).toBe(true);
    expect(Option.isNone(form({ retryAttempts: "-1" }))).toBe(true);
    expect(Option.isNone(form({ retentionDays: "forever" }))).toBe(true);
    expect(Option.map(form({ retentionDays: " 30 " }), (patch) => patch.snapshots)).toEqual(
      Option.some({ retentionDays: 30 }),
    );
    expect(Option.isNone(form({ bufferDurationSeconds: "4000" }))).toBe(true);
  });

  it.effect("shows a field's error beside it", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SettingsControlNoDeps, {});
      s.given(() => ({ form: formFromSettings(DEFAULT_SETTINGS) }), { app: runtimeApp() })
        .type(HtmlLocator.role("spinbutton", { name: "Port" }), "70000")
        .expect(Locator.text("Between 1 and 65535"))
        .toExist();
      expect(SettingsControlNoDeps.definition.restore).toBe(false);
    }),
  );
});
