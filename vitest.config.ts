import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    setupFiles: ["./packages/ui/src/testSetup.ts"],
  },
});
