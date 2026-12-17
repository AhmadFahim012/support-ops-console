import { defineConfig } from "vitest/config";

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://postgres:postgres@localhost:5433/support_ops_test";

export default defineConfig({
  test: {
    env: { DATABASE_URL: TEST_DATABASE_URL, NODE_ENV: "test" },
    globalSetup: ["./test/global-setup.ts"],
    // Tests share one database and reset it between cases; run files serially.
    fileParallelism: false,
    testTimeout: 30_000,
  },
});
