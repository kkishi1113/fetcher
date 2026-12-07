import { defineConfig } from 'vitest/config';

// オラクル専用の設定。MSW の setup は使わない(ドライバーが fetch を差し替える)
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/oracles/**/*.oracle.ts'],
    restoreMocks: true,
  },
});
