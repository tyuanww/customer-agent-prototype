import { resolve } from 'node:path';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { stripCrossOriginAttributes } from './src/shared/file-renderer-html';

export default defineConfig({
  main: {
    // Workspace packages must be inlined. Windows smoke launches out/main
    // without nested apps/desktop/node_modules/@customer-agent/*, and the
    // unsigned package only ships out/** plus package.json.
    // `source` keeps retrieval-core on its TypeScript entry so packaging does
    // not need a separate dist build before electron-vite.
    // dayjs subpath imports omit the .js extension. Electron's ESM loader
    // rejects them when the main bundle leaves dayjs external.
    plugins: [externalizeDepsPlugin({ exclude: ['@customer-agent/contracts', '@customer-agent/content-intake', '@customer-agent/retrieval-core', '@customer-agent/job-roster', '@customer-agent/unified-contracts', 'dayjs'] })],
    resolve: {
      conditions: ['source'],
    },
    ssr: {
      noExternal: ['@customer-agent/retrieval-core', '@customer-agent/content-intake', '@customer-agent/job-roster', '@customer-agent/unified-contracts'],
      resolve: {
        conditions: ['source'],
      },
    },
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/main/main.ts'),
        },
      },
    },
  },
  preload: {
    // product-session pulls the roster through workbench-job. Bundle it.
    // A bare require fails in the unsigned package, and the query window
    // then never receives the open command.
    plugins: [
      externalizeDepsPlugin({ exclude: ['@customer-agent/job-roster', '@customer-agent/unified-contracts'] }),
      {
        name: 'standalone-sandboxed-preloads',
        generateBundle(_options, bundle) {
          for (const output of Object.values(bundle)) {
            if (output.type !== 'chunk') continue;
            const internalImports = [...output.imports, ...output.dynamicImports].filter(name => Object.hasOwn(bundle, name));
            if (internalImports.length) {
              this.error(`Sandboxed preload ${output.fileName} imports bundled chunks (${internalImports.join(', ')}).`);
            }
          }
        },
      },
    ],
    resolve: {
      conditions: ['source'],
    },
    ssr: {
      noExternal: ['@customer-agent/job-roster', '@customer-agent/unified-contracts'],
      resolve: {
        conditions: ['source'],
      },
    },
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/preload/index.ts'),
          login: resolve(__dirname, 'src/preload/login.ts'),
          sop: resolve(__dirname, 'src/preload/sop.ts'),
          dashboard: resolve(__dirname, 'src/preload/dashboard.ts'),
        },
        output: {
          format: 'cjs',
          entryFileNames: '[name].cjs',
        },
      },
    },
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    server: {
      host: '127.0.0.1',
      port: 5173,
      strictPort: true,
      fs: {
        allow: [resolve(__dirname, '../..')],
      },
    },
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/renderer/index.html'),
        },
      },
    },
    resolve: {
      alias: {
        '@shared': resolve(__dirname, 'src/shared'),
        '@renderer': resolve(__dirname, 'src/renderer'),
      },
      // Renderer imports the roster through shared code. `source` resolves
      // the TypeScript entry, so packaging does not need dist built first.
      conditions: ['source'],
    },
    plugins: [
      react(),
      tailwindcss(),
      {
        name: 'strip-crossorigin-for-file-renderer',
        transformIndexHtml(html: string) {
          return stripCrossOriginAttributes(html);
        },
      },
    ],
  },
});
