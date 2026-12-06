import { vi } from "vitest";

// UI tests run without the StyleX compiler, whose runtime refuses to run
// uncompiled. Class names don't matter to what component tests assert.
vi.mock("@stylexjs/stylex", () => ({
  create: (styles: object) => styles,
  defineVars: (vars: object) => vars,
  createTheme: () => ({}),
  keyframes: () => "keyframes",
  props: () => ({ className: "" }),
}));
