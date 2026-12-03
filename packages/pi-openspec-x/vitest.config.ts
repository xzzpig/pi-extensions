import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Bound SDK fixture CPU/I/O contention; do not widen any test or runtime deadline.
    // This is test-runner concurrency, not an execution/worker policy.
    maxWorkers: 2,
    include: ["test/**/*.test.ts"],
    // Mandatory second suite in package.json uses host SDK aliases, not peer shims.
    exclude: [
      ...configDefaults.exclude,
      "test/native-peer-execute.test.ts",
      "test/goal-workflow-binding-sdk.test.ts",
      "test/plan-entry-sdk.test.ts",
      "test/plan-create-sdk.test.ts",
    ],
  },
});
