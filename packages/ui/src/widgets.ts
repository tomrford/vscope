import type { Html } from "effect/ui/html";

import { appStyles, sx } from "./styles.ts";

// Stateless view functions shared by the components. Each returns a builder,
// so the caller chains handlers and children, or hands it to a kit part.

export type ButtonVariant = "default" | "primary" | "run" | "stop" | "active";

// Fixed widths keep the dock from reflowing as device-derived labels change.
const controlWidths = {
  runStop: appStyles.controlRunStop,
  triggerAction: appStyles.controlTriggerAction,
  timebase: appStyles.controlTimebase,
  trigger: appStyles.controlTrigger,
  channels: appStyles.controlChannels,
  rt: appStyles.controlRt,
  snapshots: appStyles.controlSnapshots,
  save: appStyles.controlSave,
} as const;
export type ControlWidth = keyof typeof controlWidths;

export interface ButtonOptions {
  readonly variant?: ButtonVariant | undefined;
  readonly small?: boolean | undefined;
  readonly width?: ControlWidth | undefined;
}

export const Button = <M>(h: Html.H<M>, options: ButtonOptions = {}) =>
  sx(
    h.button.attr("type", "button"),
    appStyles.controlShape,
    appStyles.btn,
    options.small === true && appStyles.btnSmall,
    options.variant === "primary" && appStyles.btnPrimary,
    options.variant === "run" && appStyles.btnRun,
    options.variant === "stop" && appStyles.btnStop,
    options.variant === "active" && appStyles.btnActive,
    options.width === undefined ? null : controlWidths[options.width],
  );

// A button's label, clipped to its fixed width.
export const ButtonLabel = <M>(h: Html.H<M>, label: string) =>
  sx(h.span, appStyles.controlLabel).children(label);

export const LinkButton = <M>(
  h: Html.H<M>,
  href: string,
  options: { readonly primary?: boolean; readonly small?: boolean } = {},
) =>
  sx(
    h.a.attr("href", href).attr("target", "_blank"),
    appStyles.controlShape,
    appStyles.btn,
    appStyles.linkBtn,
    options.small === true && appStyles.btnSmall,
    options.primary === true && appStyles.btnPrimary,
  );

export const PanelHeader = <M>(h: Html.H<M>, title: string, meta: string) =>
  sx(h.div, appStyles.popoverHeader).children(
    sx(h.span, appStyles.cardTitle).children(title),
    sx(h.span, appStyles.cardMeta).children(meta),
  );

// A labelled text or number input. `error` marks it invalid and shows why.
export const TextField = <M>(
  h: Html.H<M>,
  options: {
    readonly label: string;
    readonly value: string;
    readonly onInput: (value: string) => M;
    readonly onBlur?: M | undefined;
    readonly onCommit?: ((value: string) => M) | undefined;
    readonly type?: "number" | "text" | undefined;
    readonly error?: string | null | undefined;
    readonly disabled?: boolean | undefined;
    readonly placeholder?: string | undefined;
  },
) => {
  const error = options.error ?? null;
  const input = sx(
    h.input.attr("type", options.type ?? "number"),
    appStyles.controlShape,
    appStyles.input,
    error !== null && appStyles.inputInvalid,
  )
    .value(options.value)
    .attr("aria-invalid", error === null ? undefined : "true")
    .attr("placeholder", options.placeholder)
    .disabled(options.disabled ?? false)
    .on("input", ({ value }) => options.onInput(value));
  const blurred = options.onBlur === undefined ? input : input.on("blur", options.onBlur);
  const committed =
    options.onCommit === undefined
      ? blurred
      : blurred.on("change", ({ value }) => options.onCommit?.(value));
  return sx(h.label, appStyles.field).children(
    sx(h.span, appStyles.fieldLabel).children(options.label),
    committed,
    error === null ? null : sx(h.span, appStyles.fieldError).children(error),
  );
};

export interface SelectOption {
  readonly value: string;
  readonly label: string;
}

export const SelectField = <M>(
  h: Html.H<M>,
  options: {
    readonly label: string;
    readonly value: string;
    readonly options: ReadonlyArray<SelectOption>;
    readonly onChange: (value: string) => M | undefined;
    readonly disabled?: boolean | undefined;
  },
) =>
  sx(h.label, appStyles.field).children(
    sx(h.span, appStyles.fieldLabel).children(options.label),
    sx(h.select, appStyles.controlShape, appStyles.select)
      .value(options.value)
      .disabled(options.disabled ?? false)
      .on("change", ({ value }) => options.onChange(value))
      .children(
        options.options.map((option) =>
          h.option
            .key(option.value)
            .attr("value", option.value)
            .selected(option.value === options.value)
            .children(option.label),
        ),
      ),
  );

export const Spinner = <M>(h: Html.H<M>) =>
  sx(h.span.attr("aria-hidden", "true"), appStyles.spinner);

// What a failed daemon call posts to the app's toasts.
export const failureToast = (id: string, title: string, reason: string) =>
  ({
    _tag: "RequestedAdd",
    toast: { id, title, description: reason, type: "error", priority: "high" },
  }) as const;

// A dock button that opens a popover or dialog: highlighted while open.
export const DockTrigger = <M>(h: Html.H<M>, open: boolean, width: ControlWidth) =>
  Button(h, { variant: open ? "active" : "default", width });

export type Tone = "run" | "acquire" | "halt" | "fault" | "idle";

const toneStyles = {
  run: appStyles.stateRun,
  acquire: appStyles.stateAcquire,
  halt: appStyles.stateHalt,
  fault: appStyles.stateFault,
  idle: appStyles.stateIdle,
} as const;

// The wordmark, with a status line under it, coloured by `tone`.
export const Brand = <M>(h: Html.H<M>, subtitle: string, tone?: Tone) =>
  sx(h.div, appStyles.brand).children(
    sx(h.div, appStyles.brandMark, tone === undefined ? null : toneStyles[tone]),
    sx(h.div, appStyles.brandCopy).children(
      sx(h.h1, appStyles.brandName).children("vscope"),
      sx(h.p, appStyles.brandSub, tone === undefined ? null : toneStyles[tone]).children(subtitle),
    ),
  );
