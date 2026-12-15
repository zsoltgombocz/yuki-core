import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { conditions: ['@yuki/source'] },
  ssr: { resolve: { conditions: ['@yuki/source'] } },
  test: {
    include: ['packages/*/test/**/*.test.ts', 'apps/*/test/**/*.test.ts', 'test/**/*.test.ts'],
    environment: 'node',
    restoreMocks: true,
    coverage: {
      provider: 'v8',
      include: ['packages/*/src/**', 'apps/*/src/**'],
    },
  },
});
