import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const fake = (name) => fileURLToPath(new URL(`./test/fakes/${name}`, import.meta.url));

export default defineConfig({
  resolve: {
    // Exact matches, so the `sdk` alias does not also rewrite `sdk/db`.
    alias: [
      { find: /^sdk$/, replacement: fake('sdk.js') },
      { find: /^sdk\/db$/, replacement: fake('db.js') },
    ],
  },
  test: {
    include: ['test/**/*.test.js'],
  },
});
