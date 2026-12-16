import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Agent runs can leave a git worktree under .claude/worktrees/ (a full
    // copy of test/); without this vitest would run those stale copies too.
    exclude: ["**/node_modules/**", "**/dist/**", "**/.claude/worktrees/**"],
    // `npm run test:coverage` (CI full tier). Report only, no threshold yet.
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      reporter: ["text-summary", "json-summary"],
    },
  },
});
