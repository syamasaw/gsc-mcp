import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: { 'cloudflare:workers': fileURLToPath(new URL('./test/stub-cloudflare-workers.ts', import.meta.url)) },
  },
  test: {
    include: ['test/**/*.test.ts'],
    // cloudflare:workers を読む依存は Vite 側で処理させて、上の代用品に差し替える
    server: { deps: { inline: ['@cloudflare/workers-oauth-provider'] } },
  },
});
