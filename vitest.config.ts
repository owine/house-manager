import { defineConfig } from 'vitest/config';
import { dotenvFallbacks } from './vitest.env.ts';

// One config, two test surfaces. Unit and integration are split by directory
// path in the package.json scripts (test:unit / test:integration). This is
// simpler than Vitest's `projects` feature and avoids version-coupling.
export default defineConfig(({ mode }) => ({
  resolve: {
    alias: { '@': new URL('./', import.meta.url).pathname },
  },
  test: {
    // Lets a test exercise a real getEnv() consumer instead of mocking
    // @/lib/env. See vitest.env.ts for why this isn't automatic.
    env: dotenvFallbacks(mode),
    globals: false,
    environment: 'node',
    setupFiles: ['./vitest.setup.ts'],
    // Lazily shares one Postgres across integration files. Starts nothing, and
    // needs no Docker, until an integration file asks -- so unit runs are
    // unaffected. Rationale in the file.
    globalSetup: ['./tests/integration/global-setup.ts'],
    include: [
      'tests/unit/**/*.test.ts',
      'tests/integration/**/*.test.ts',
      // e2e helpers (e.g. mock-oidc) get pure-unit coverage here. Playwright
      // specs use `.spec.ts`, so this `.test.ts` glob never collides with them.
      'tests/e2e/**/*.test.ts',
      'lib/**/*.test.ts',
      'lib/**/*.test.tsx',
      'worker/**/*.test.ts',
      'components/**/*.test.tsx',
      // Colocated tests for route-group components (tabs, cards). The rest of
      // `app/**` is deliberately absent from `coverage.include` below, so adding
      // tests here exercises app code without pulling 42 untested page.tsx files
      // into the coverage denominator and sinking the floor. Only `app/api/**`
      // is included: route handlers are auth and mutation boundaries, and the
      // integration suite drives them directly.
      'app/**/*.test.tsx',
    ],
    // Integration suites need long timeouts for Testcontainers cold start.
    // The unit-only run uses --testTimeout via the script, but defaults are
    // generous enough not to hurt.
    testTimeout: 60_000,
    hookTimeout: 120_000,
    coverage: {
      provider: 'v8',
      // lcov feeds the Codecov upload in CI's `coverage` job (coverage/lcov.info).
      reporter: ['text', 'json', 'html', 'lcov'],
      include: ['lib/**', 'worker/**', 'components/**', 'app/api/**'],
      exclude: [
        'lib/zenstack/**',
        '**/*.test.ts',
        '**/*.test.tsx',
        '**/*.d.ts',
        '**/*.config.*',
        '**/*.md',
      ],
      // Measured minus 2, rounded down (71.68 / 62.65 / 64.8 / 73.26 when last
      // raised). The floor only ratchets up: never lower it to pass CI.
      thresholds: {
        statements: 69,
        branches: 60,
        functions: 62,
        lines: 71,
      },
    },
  },
}));
