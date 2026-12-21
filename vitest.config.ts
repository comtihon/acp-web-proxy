import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Search only the test directory so nested worktree copies stay out.
    dir: "test",
    // The full CI tier checks the file list in the JSON coverage summary.
    coverage: {
      provider: "v8",
      // Include files the tests never load as well as those they exercise.
      include: ["src/**/*.ts"],
      reporter: ["text-summary", "json-summary"],
    },
  },
});
