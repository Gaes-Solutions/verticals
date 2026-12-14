import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/field-encryption.test.ts"],
    setupFiles: [],
  },
});
