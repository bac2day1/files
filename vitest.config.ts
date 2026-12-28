import { defineConfig } from 'vitest/config';

export default defineConfig({
  envDir: false, // Tests supply their own configuration, never the deployment's .env.
  test: { include: ['server/test/**/*.test.ts', 'web/test/**/*.test.ts'], testTimeout: 15000 },
});
