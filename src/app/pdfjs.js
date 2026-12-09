import { getDocument, GlobalWorkerOptions, PDFWorker } from 'pdfjs-dist';
import workerUrl from './parser.worker.js?worker&url';
import rendererUrl from 'pdfjs-dist/build/pdf.renderer.min.mjs?url';
import { FILE_CHUNK_SIZE } from './FileTransport.js';

GlobalWorkerOptions.workerSrc = workerUrl;
GlobalWorkerOptions.rendererSrc = rendererUrl;

// How long a closed document may take to let go of its threads.
const STUCK_MS = 800;
// How long the app may sit without a document before its threads are replaced.
const RECYCLE_MS = 10000;
const assets = new URL('pdfjs/', document.baseURI).href;
const parsers = [];
const renderers = [];
const closing = [];
let open = 0;
let recycling;

// Each engine slot owns two threads that outlive any one document: a parser
// (PDF structure, fonts, image decoding) and a renderer (painting pages into
// an OffscreenCanvas). Starting them costs far more than opening a PDF, so
// they are created once and reused for every document.
export function warm(count = 1) {
  for (let index = 0; index < count; index++) {
    if (!parsers[index]) {
      const parser = parsers[index] = new PDFWorker({ name: `pdfthing-parser-${index}` });
      parser.promise.catch(() => { if (parsers[index] === parser) parsers[index] = null; });
    }
    if (renderers[index] === undefined) {
      try { renderers[index] = new Worker(rendererUrl, { type: 'module', name: `pdfthing-renderer-${index}` }); }
      catch { renderers[index] = null; /* PDF.js starts its own, or paints on this thread. */ }
      GlobalWorkerOptions.rendererPorts = renderers.filter(Boolean);
    }
  }
}

// A closed document hands its threads back a moment after it is closed.
// Opening the next one waits for that (a few milliseconds) rather than start
// threads of its own.
export const released = index => Promise.resolve(closing[index]);

export function closeDocument(index, task) {
  const parser = parsers[index];
  let timer;
  const done = closing[index] = Promise.race([
    task.destroy().then(() => true, () => true),
    new Promise(resolve => { timer = setTimeout(resolve, STUCK_MS, false); }),
  ]).then(answered => {
    clearTimeout(timer);
    if (!answered) {
      // The parser is still busy with a page of a document nobody is looking
      // at any more (an enormous image, a damaged file). Replace it instead of
      // queueing the next document behind it, and free its renderer.
      task._rendererWorker?.destroy();
      if (parser && parsers[index] === parser) { parsers[index] = null; parser.destroy(); }
    }
    if (closing[index] === done) closing[index] = null;
    if (!--open) recycling = setTimeout(recycle, RECYCLE_MS);
  });
}

// Threads that have read a document keep what it left behind: grown heaps,
// decoder memory, images cached on the GPU. After a heavy PDF that is over a
// gigabyte. Once the app has had no document for a while they are replaced by
// one fresh pair, which is ready long before the next file is chosen; a file
// opened sooner than that reuses the warm ones.
function recycle() {
  if (open) return;
  for (const parser of parsers.splice(0)) parser?.destroy();
  for (const renderer of renderers.splice(0)) renderer?.terminate();
  GlobalWorkerOptions.rendererPorts = [];
  warm(1);
}

export function openDocument(index, transport) {
  clearTimeout(recycling);
  open++;
  warm(index + 1);
  return getDocument({
    range: transport, rangeChunkSize: FILE_CHUNK_SIZE,
    // Read only what the pages on screen need, however large the file is.
    disableAutoFetch: true, disableStream: true,
    worker: parsers[index] || undefined,
    // Pages are painted on the renderer threads' CPUs. Painting them on the
    // GPU is a little quicker per page, but it shares the GPU's command queue
    // with the compositor and makes page turns drop frames; this way the GPU
    // is left to animation alone. Images still use the browser's native
    // decoders rather than JavaScript.
    enableHWA: false,
    cMapUrl: `${assets}cmaps/`, standardFontDataUrl: `${assets}standard_fonts/`,
    wasmUrl: `${assets}wasm/`, iccUrl: `${assets}iccs/`, useWorkerFetch: true,
  });
}
