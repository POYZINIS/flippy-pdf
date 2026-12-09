import { defineConfig } from 'vite';
import { cp, readFile } from 'node:fs/promises';
import path from 'node:path';

const PDFJS = path.resolve('node_modules/pdfjs-dist');
// Character maps, the standard 14 fonts, colour profiles and the WebAssembly
// image decoders. PDF.js fetches these at run time; without them documents
// that rely on non-embedded fonts, CJK encodings, JPEG 2000 or JBIG2 render
// wrongly or slowly. They ship with the app, so nothing leaves the machine.
const DIRECTORIES = ['cmaps', 'standard_fonts', 'wasm', 'iccs'];
const skipped = name => name.startsWith('quickjs-eval');

function pdfjsAssets() {
  let output;
  return {
    name: 'pdfjs-assets',
    configResolved(config) { output = path.resolve(config.root, config.build.outDir, 'pdfjs'); },
    configureServer(server) {
      server.middlewares.use('/pdfjs', async (request, response, next) => {
        const [directory, ...rest] = decodeURIComponent(request.url.split('?')[0]).split('/').filter(Boolean);
        const file = path.resolve(PDFJS, directory || '', ...rest);
        if (!DIRECTORIES.includes(directory) || !file.startsWith(path.join(PDFJS, directory) + path.sep)) { next(); return; }
        try {
          const data = await readFile(file);
          response.setHeader('Content-Type', file.endsWith('.wasm') ? 'application/wasm' : file.endsWith('.js') ? 'text/javascript' : 'application/octet-stream');
          response.end(data);
        } catch { next(); }
      });
    },
    async closeBundle() {
      for (const directory of DIRECTORIES) {
        await cp(path.join(PDFJS, directory), path.join(output, directory), { recursive: true, filter: source => !skipped(path.basename(source)) });
      }
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [pdfjsAssets()],
  server: {
    port: 5173,
    open: false,
  },
  build: {
    // PDF.js 6 and the Electron runtime both need a current browser.
    target: 'esnext',
    chunkSizeWarningLimit: 1500,
  },
  worker: { format: 'es' },
  optimizeDeps: {
    include: ['pdfjs-dist'],
  },
});
