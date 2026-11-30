import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    exclude: ['**/node_modules/**', '**/dist/**', '**/.worktrees/**'],
    testTimeout: 30000,
    hookTimeout: 30000,
  },
});
