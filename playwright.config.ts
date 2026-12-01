import { defineConfig } from '@playwright/test';
import { availableParallelism } from 'node:os';

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 30_000,
  expect: { timeout: 8_000 },
  fullyParallel: true,
  workers: Math.min(6, availableParallelism()),
  retries: 0,
  reporter: 'list',
  outputDir: 'test-results',
});
