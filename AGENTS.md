# vscope

Local daemon and browser UI for embedded-device debugging.

## Commands

Use Node.js 24 and Bun 1.4.4 or later. Bun is the package manager and dev tooling; the shipped runtime is Node.js.
Node.js 26.4 and later can stall serialport callbacks on Windows; see [upstream issue #3148](https://github.com/serialport/node-serialport/issues/3148).

```sh
bun install --frozen-lockfile
bun run dev
bun run check
```

Run `check` before handoff.

## Structure

- `bin/vscope.js` is the CLI entry point.
- `packages/` contains the runtime, UI, and supporting workspace packages.
- `reference/vscope.c` and `reference/vscope.h` define the firmware protocol.

## Learning more about Effect

This repository uses the Effect Typescript library.

Before writing any Effect code, first read `node_modules/effect/AGENTS.md`
**completely**, and follow the links in the file when required.

If you need to learn more about particular Effect apis and concepts that the
guide doesn't cover, search through the source code in `node_modules/effect/src`.

Keep TypeScript strict: no `any`, `as` casts, non-null assertions, `@ts-ignore`/`@ts-expect-error` or `namespace`. Decode values from external boundaries with Schema instead of asserting their types.

## Reference sources

Clone upstream sources into `.repos/` (gitignored) only when needed.

- liveline: https://github.com/benjitaylor/liveline, origin of `packages/liveplot` (snapshot in `THIRD_PARTY_NOTICES.md`).
