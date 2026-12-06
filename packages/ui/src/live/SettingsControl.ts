import {
  LiveViewSettings,
  NetworkSettings,
  PollingSettings,
  RuntimeSettingsPatchRequest,
  SerialConfig,
  SerialParity,
  Theme,
  type Settings,
} from "@vscope/shared";
import { Layer, Option, Schema } from "effect";
import { Command, Component, UiSchema, Validation, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import { Dialog, DialogDismissReason, ToastProvider } from "effect/ui/kit";

import { RuntimeClientLive, runtimeCall } from "../client.ts";
import { appOf, numberText, runtimeApp } from "../daemon.ts";
import { RuntimeApp } from "../queries.ts";
import { appStyles, sx } from "../styles.ts";
import { Button, ButtonLabel, SelectField, TextField, failureToast } from "../widgets.ts";

const Rule = Validation.Rule;

const RetentionText = Schema.Union([
  Schema.Literals(["never"]),
  numberText(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3650 }))),
]);

const text = {
  baudRate: numberText(SerialConfig.fields.baudRate),
  stateHz: numberText(PollingSettings.fields.stateHz),
  frameHz: numberText(PollingSettings.fields.frameHz),
  serialTimeoutMs: numberText(PollingSettings.fields.serialTimeoutMs),
  retryAttempts: numberText(PollingSettings.fields.retryAttempts),
  retentionDays: Schema.Trim.pipe(Schema.decodeTo(RetentionText)),
  bufferDurationSeconds: numberText(LiveViewSettings.fields.bufferDurationSeconds),
  port: numberText(NetworkSettings.fields.port),
};

export const SettingsForm = Validation.make(
  {
    theme: { value: Theme },
    bufferDurationSeconds: {
      required: "Enter a buffer duration",
      rules: [Rule.fromSchema(text.bufferDurationSeconds, "Between 1 and 3600 seconds")],
    },
    baudRate: {
      required: "Enter a baud rate",
      rules: [Rule.fromSchema(text.baudRate, "A positive integer")],
    },
    dataBits: { value: SerialConfig.fields.dataBits },
    stopBits: { value: SerialConfig.fields.stopBits },
    parity: { value: SerialParity },
    dtr: { value: Schema.Boolean },
    rts: { value: Schema.Boolean },
    stateHz: {
      required: "Enter a state rate",
      rules: [Rule.fromSchema(text.stateHz, "Between 0.1 and 50 Hz")],
    },
    frameHz: {
      required: "Enter a frame rate",
      rules: [Rule.fromSchema(text.frameHz, "Between 0.1 and 100 Hz")],
    },
    serialTimeoutMs: {
      required: "Enter a timeout",
      rules: [Rule.fromSchema(text.serialTimeoutMs, "A positive integer")],
    },
    retryAttempts: {
      required: "Enter a retry count",
      rules: [Rule.fromSchema(text.retryAttempts, "Zero or a positive integer")],
    },
    retentionDays: {
      required: "Enter a retention",
      rules: [Rule.fromSchema(text.retentionDays, "‘never’ or 1–3650 days")],
    },
    port: {
      required: "Enter a port",
      rules: [Rule.fromSchema(text.port, "Between 1 and 65535")],
    },
  },
  { mode: "onChange" },
);
type SettingsForm = typeof SettingsForm.State.Type;
type SettingsValues = SettingsForm["values"];

export const formFromSettings = (settings: Settings): SettingsForm =>
  SettingsForm.init({
    theme: settings.theme,
    bufferDurationSeconds: String(settings.liveView.bufferDurationSeconds),
    baudRate: String(settings.defaultSerialConfig.baudRate),
    dataBits: settings.defaultSerialConfig.dataBits,
    stopBits: settings.defaultSerialConfig.stopBits,
    parity: settings.defaultSerialConfig.parity,
    dtr: settings.defaultSerialConfig.dtr,
    rts: settings.defaultSerialConfig.rts,
    stateHz: String(settings.polling.stateHz),
    frameHz: String(settings.polling.frameHz),
    serialTimeoutMs: String(settings.polling.serialTimeoutMs),
    retryAttempts: String(settings.polling.retryAttempts),
    retentionDays: String(settings.snapshots.retentionDays),
    port: String(settings.network.port),
  });

// The text fields decoded through the same schemas the rules check.
const SettingsText = Schema.Struct(text);

export const settingsPatch = (values: SettingsValues): Option.Option<RuntimeSettingsPatchRequest> =>
  Option.map(Schema.decodeUnknownOption(SettingsText)(values), (parsed) =>
    RuntimeSettingsPatchRequest.make({
      theme: values.theme,
      defaultSerialConfig: {
        baudRate: parsed.baudRate,
        dataBits: values.dataBits,
        stopBits: values.stopBits,
        parity: values.parity,
        dtr: values.dtr,
        rts: values.rts,
      },
      polling: {
        stateHz: parsed.stateHz,
        frameHz: parsed.frameHz,
        serialTimeoutMs: parsed.serialTimeoutMs,
        retryAttempts: parsed.retryAttempts,
      },
      snapshots: { retentionDays: parsed.retentionDays },
      liveView: { bufferDurationSeconds: parsed.bufferDurationSeconds },
      network: { port: parsed.port },
    }),
  );

const TextFieldName = Schema.Literals([
  "bufferDurationSeconds",
  "baudRate",
  "stateHz",
  "frameHz",
  "serialTimeoutMs",
  "retryAttempts",
  "retentionDays",
  "port",
]);
type TextFieldName = typeof TextFieldName.Type;

export const SettingsControlMessage = UiSchema.TaggedEnum({
  RequestedOpen: {},
  RequestedClose: { reason: DialogDismissReason },
  ChangedText: { name: TextFieldName, value: Schema.String },
  ChangedTheme: { theme: Theme },
  ChangedDataBits: { dataBits: SerialConfig.fields.dataBits },
  ChangedStopBits: { stopBits: SerialConfig.fields.stopBits },
  ChangedParity: { parity: SerialParity },
  ToggledDtr: {},
  ToggledRts: {},
  Submitted: {},
  FailedPatch: { reason: Schema.String },
});
type SettingsControlMessage = typeof SettingsControlMessage.Type;

export class PatchSettings extends Command.Service<PatchSettings>()("vscope/PatchSettings", {
  args: { patch: RuntimeSettingsPatchRequest },
  success: Schema.Union([SettingsControlMessage, Component.Noop]),
}) {
  static readonly layer = this.toLayer(
    runtimeCall(
      (rpc, { patch }: { readonly patch: RuntimeSettingsPatchRequest }) =>
        rpc["settings.patch"](patch),
      (reason): SettingsControlMessage => SettingsControlMessage.FailedPatch({ reason }),
    ),
  );
}

// Select values arrive as text; anything that doesn't decode sends nothing.
const decodeSelect = <A>(
  schema: Schema.Codec<A, string>,
  to: (value: A) => SettingsControlMessage,
) => {
  const decode = Schema.decodeOption(schema);
  return (value: string) => Option.getOrUndefined(Option.map(decode(value), to));
};
const numberSelect = <S extends Schema.Codec<number, number>>(to: S) =>
  Schema.NumberFromString.pipe(Schema.decodeTo(to));

const Model = Schema.Struct({
  // The form exists only while the dialog is open, seeded from the daemon's
  // settings when it opens. A pushed settings change never touches it.
  form: Schema.NullOr(SettingsForm.State),
});

export const SettingsControlNoDeps = Html.component({
  name: "SettingsControl",
  model: Model,
  message: SettingsControlMessage,
  queries: { app: runtimeApp },
  restore: false,
}).make({
  init: () => ({ form: null }),
  update: ($, message) => {
    const form = $.model.form;
    const edit = (next: (form: SettingsForm) => SettingsForm) =>
      form === null ? $.model : { form: next(form) };
    return SettingsControlMessage.match(message, {
      RequestedOpen: () => {
        const app = appOf($.queries.app);
        return app === null ? $.model : { form: formFromSettings(app.settings) };
      },
      // A stray press outside keeps edits on screen; Escape and Cancel close.
      RequestedClose: ({ reason }) =>
        reason === "outside-press" && form !== null && form.edited.length > 0
          ? $.model
          : { form: null },
      ChangedText: ({ name, value }) => edit(SettingsForm.change(name, value)),
      ChangedTheme: ({ theme }) => edit(SettingsForm.change("theme", theme)),
      ChangedDataBits: ({ dataBits }) => edit(SettingsForm.change("dataBits", dataBits)),
      ChangedStopBits: ({ stopBits }) => edit(SettingsForm.change("stopBits", stopBits)),
      ChangedParity: ({ parity }) => edit(SettingsForm.change("parity", parity)),
      ToggledDtr: () => edit((current) => SettingsForm.change(current, "dtr", !current.values.dtr)),
      ToggledRts: () => edit((current) => SettingsForm.change(current, "rts", !current.values.rts)),
      Submitted: () => {
        if (form === null) return $.model;
        const submitted = SettingsForm.submit(form);
        return Option.match(Option.flatMap(SettingsForm.validate(submitted).value, settingsPatch), {
          onNone: () => ({ form: submitted }),
          onSome: (patch) => $.set({ form: null }).run(PatchSettings.make({ patch })),
        });
      },
      FailedPatch: ({ reason }) =>
        $.send(ToastProvider, failureToast("settings", "Settings weren't saved", reason)),
    });
  },
  view: (h, model) =>
    Dialog(h, {
      props: { open: model.form !== null },
      onEmit: {
        RequestedOpen: () => SettingsControlMessage.RequestedOpen(),
        RequestedClose: ({ reason }) => SettingsControlMessage.RequestedClose({ reason }),
        Settled: () => undefined,
      },
      view: (dialog) =>
        h.div(
          dialog
            .trigger(
              sx(
                h.button,
                appStyles.controlShape,
                appStyles.btn,
                model.form !== null && appStyles.btnActive,
              ),
            )
            .disabled(appOf(h.queries.app) === null)
            .children("Settings"),
          model.form === null
            ? null
            : dialog.portal(h.div)?.children(
                dialog.backdrop(sx(h.div, appStyles.backdrop)),
                dialog.viewport(h.div).children(
                  dialog.popup(sx(h.div, appStyles.dialog)).children(
                    sx(h.form.attr("novalidate", ""), appStyles.dialogForm)
                      .on("submit", SettingsControlMessage.Submitted(), { preventDefault: true })
                      .children(viewForm(h, dialog, model.form, h.isRunning(PatchSettings))),
                  ),
                ),
              ),
        ),
    }),
});

type H = Html.H<SettingsControlMessage>;
type DialogParts = Parameters<NonNullable<Parameters<typeof Dialog>[1]["view"]>>[0];

const viewForm = (h: H, dialog: DialogParts, form: SettingsForm, saving: boolean) => {
  const { fields } = SettingsForm.validate(form);
  const textField = (name: TextFieldName, label: string, type: "number" | "text" = "number") => {
    const field = fields[name];
    return TextField(h, {
      label,
      type,
      value: field.value,
      error: field._tag === "Invalid" ? field.errors[0] : null,
      onInput: (value) => SettingsControlMessage.ChangedText({ name, value }),
    });
  };
  const checkbox = (label: string, checked: boolean, message: SettingsControlMessage) =>
    sx(h.label, appStyles.checkboxField).children(
      h.input.attr("type", "checkbox").checked(checked).on("change", message),
      h.span(label),
    );
  const section = (title: string, ...content: ReadonlyArray<View.Input<SettingsControlMessage>>) =>
    sx(h.section, appStyles.settingsSection).children(
      sx(h.h3, appStyles.settingsSectionTitle).children(title),
      ...content,
    );
  const reconnectNote = sx(h.p, appStyles.helperText).children(
    "These values are used the next time a device connects.",
  );

  return [
    sx(h.div, appStyles.dialogHeader).children(
      h.div(
        dialog.title(sx(h.h2, appStyles.dialogTitle)).children("Settings"),
        dialog
          .description(sx(h.p, appStyles.helperText))
          .children("Runtime defaults are stored locally and used by the daemon."),
      ),
      sx(h.div, appStyles.cluster).children(
        dialog.close(Button(h, { small: true })).children(ButtonLabel(h, "Cancel")),
        Button(h, { variant: "primary", small: true })
          .attr("type", "submit")
          .disabled(saving)
          .children(ButtonLabel(h, "Apply")),
      ),
    ),
    sx(h.div, appStyles.settingsGrid).children(
      section(
        "Appearance",
        SelectField(h, {
          label: "Theme",
          value: form.values.theme,
          options: Theme.literals.map((theme) => ({
            value: theme,
            label: theme.charAt(0).toUpperCase() + theme.slice(1),
          })),
          onChange: decodeSelect(Theme, (theme) => SettingsControlMessage.ChangedTheme({ theme })),
        }),
      ),
      section("Live view", textField("bufferDurationSeconds", "Buffer duration (seconds)")),
      section(
        "Default serial connection",
        reconnectNote,
        sx(h.div, appStyles.settingsFields).children(
          textField("baudRate", "Baud rate"),
          SelectField(h, {
            label: "Data bits",
            value: String(form.values.dataBits),
            options: SerialConfig.fields.dataBits.literals.map((value) => ({
              value: String(value),
              label: String(value),
            })),
            onChange: decodeSelect(numberSelect(SerialConfig.fields.dataBits), (dataBits) =>
              SettingsControlMessage.ChangedDataBits({ dataBits }),
            ),
          }),
          SelectField(h, {
            label: "Stop bits",
            value: String(form.values.stopBits),
            options: SerialConfig.fields.stopBits.literals.map((value) => ({
              value: String(value),
              label: String(value),
            })),
            onChange: decodeSelect(numberSelect(SerialConfig.fields.stopBits), (stopBits) =>
              SettingsControlMessage.ChangedStopBits({ stopBits }),
            ),
          }),
          SelectField(h, {
            label: "Parity",
            value: form.values.parity,
            options: SerialParity.literals.map((parity) => ({ value: parity, label: parity })),
            onChange: decodeSelect(SerialParity, (parity) =>
              SettingsControlMessage.ChangedParity({ parity }),
            ),
          }),
        ),
        checkbox("Assert DTR", form.values.dtr, SettingsControlMessage.ToggledDtr()),
        checkbox("Assert RTS", form.values.rts, SettingsControlMessage.ToggledRts()),
      ),
      section(
        "Polling",
        reconnectNote,
        sx(h.div, appStyles.settingsFields).children(
          textField("stateHz", "State rate (Hz)"),
          textField("frameHz", "Frame rate (Hz)"),
          textField("serialTimeoutMs", "Serial timeout (ms)"),
          textField("retryAttempts", "Retry attempts"),
        ),
      ),
      section(
        "Snapshots",
        textField("retentionDays", "Retention days", "text"),
        sx(h.p, appStyles.helperText).children("Enter ‘never’ to keep snapshots indefinitely."),
      ),
      section(
        "Network",
        textField("port", "Port"),
        sx(h.p, appStyles.restartNote).children(
          "A port change takes effect after restarting vscope.",
        ),
      ),
    ),
  ];
};

export const SettingsControl = SettingsControlNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(PatchSettings.layer, RuntimeApp.layer).pipe(Layer.provide(RuntimeClientLive)),
  ),
);
