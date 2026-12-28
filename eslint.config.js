// ESLint flat config: @eslint/js recommended + typescript-eslint
// recommendedTypeChecked, errors by default.
//
// Baseline (2026-12-16, when lint joined the CI pr-gate): the rules below had
// pre-existing findings and are warnings until that debt is paid off. Lint
// output reports them; do not add new ones. Promote a rule back to "error"
// once its count reaches zero.
import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

const baselineWarnings = {
  // untyped JSON-RPC / config payloads (mostly tests reading frames as any)
  "@typescript-eslint/no-explicit-any": "warn",
  "@typescript-eslint/no-unsafe-argument": "warn",
  "@typescript-eslint/no-unsafe-assignment": "warn",
  "@typescript-eslint/no-unsafe-member-access": "warn",
  "@typescript-eslint/no-unsafe-return": "warn",
  // String(x) on unknown config/message fields
  "@typescript-eslint/no-base-to-string": "warn",
  // handle.close / deps.sleep passed around; all are arrow functions today
  "@typescript-eslint/unbound-method": "warn",
  "@typescript-eslint/no-unnecessary-type-assertion": "warn",
  "@typescript-eslint/require-await": "warn",
  "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
  "no-useless-assignment": "warn",
  "prefer-const": "warn",
};

export default tseslint.config(
  { ignores: ["dist/**", "coverage/**", "node_modules/**", "**/.claude/worktrees/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      globals: { ...globals.node },
      parserOptions: {
        // src/ is in tsconfig.json; tests are typechecked via tsconfig.test.json.
        // The count only guards lint speed; its default (8) is less than the test files there are.
        projectService: {
          allowDefaultProject: ["test/*.ts", "vitest.config.ts"],
          defaultProject: "tsconfig.test.json",
          maximumDefaultProjectFileMatchCount_THIS_WILL_SLOW_DOWN_LINTING: 16,
        },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: baselineWarnings,
  },
  {
    files: ["**/*.js", "**/*.mjs"],
    ...tseslint.configs.disableTypeChecked,
  },
);
