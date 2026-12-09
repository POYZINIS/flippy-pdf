import { closeDocument, openDocument, released } from './pdfjs.js';
import { FileTransport } from './FileTransport.js';
import { ENGINES, HOT_PAGES, IDLE_BYTES } from './raster.js';

const GiB = 1024 ** 3;
const CLEANUP_AFTER_PAGES = 200;
const CLEANUP_IDLE_MS = 30000;
const aborted = () => new DOMException('Page no longer needed', 'AbortError');
const keyOf = (number, { width, height, region }) => `${number}:${width}x${height || ''}${region ? `@${region.x},${region.y},${region.width},${region.height}` : ''}`;

// Where a page lands inside the requested cell, in whole device pixels. With a
// height the page is fitted inside width x height (letterboxed on white, as a
// mixed-size page is inside a book sheet); without one it fills the width.
// A region renders only that part of the cell.
function pageLayout(natural, { width, height, region }) {
  const scale = height ? Math.min(width / natural.width, height / natural.height) : width / natural.width;
  const pageWidth = Math.max(1, Math.min(width, Math.round(natural.width * scale)));
  const pageHeight = Math.max(1, height ? Math.min(height, Math.round(natural.height * scale)) : Math.round(natural.height * scale));
  const cellHeight = height || pageHeight;
  const area = region || { x: 0, y: 0, width, height: cellHeight };
  return { scale, pageWidth, pageHeight, cellHeight, width: area.width, height: area.height,
    // Stretch by a fraction of a pixel so the page covers whole pixels exactly.
    transform: [pageWidth / (natural.width * scale), 0, 0, pageHeight / (natural.height * scale),
      Math.round((width - pageWidth) / 2) - area.x, Math.round((cellHeight - pageHeight) / 2) - area.y] };
}

// PDF.js advances a render once per animation frame, which keeps this thread
// responsive when the page is painted here. A page painted on a renderer
// thread gains nothing from that: every step would wait for a frame, and
// nothing would be rendered at all while the window is not being drawn
// (starting up, minimized, covered). Those renders advance at once instead.
function unpace(task) {
  const internal = task._internalRenderTask;
  if (!internal || !('_useRequestAnimationFrame' in internal)) return;
  Object.defineProperty(internal, '_useRequestAnimationFrame', { configurable: true, get: () => !task.isWorkerRendering, set() {} });
}

// One independent PDF.js document: a parser thread, a renderer thread and its
// own reads of the file. An engine paints one page at a time; several engines
// paint several pages at once.
class Engine {
  constructor(owner, index) {
    this.owner = owner;
    this.index = index;
    this.ready = false;
    this.entry = null;
    this.cleaning = false;
    this.rendered = 0;
    // Pages whose operator list and decoded images are still held by PDF.js.
    // Re-rendering one (a zoom, a detail region) only has to repaint.
    this.hot = new Map();
  }

  async open(file) {
    this.transport = new FileTransport(file, error => this.owner.destroy(error));
    await released(this.index);
    if (this.owner.destroyed || this.transport.aborted) throw aborted();
    this.task = openDocument(this.index, this.transport);
    this.pdf = await this.owner.read(this.task.promise);
    this.ready = true;
    return this;
  }

  async render(entry) {
    const owner = this.owner;
    const page = await owner.read(this.pdf.getPage(entry.number));
    if (owner.destroyed || entry.cancelled) throw aborted();
    this.hot.delete(entry.number);
    this.hot.set(entry.number, page);
    const natural = page.getViewport({ scale: 1 });
    const layout = pageLayout(natural, entry.size);
    const canvas = document.createElement('canvas');
    canvas.width = layout.width;
    canvas.height = layout.height;
    try {
      const task = entry.task = page.render({ canvas, viewport: page.getViewport({ scale: layout.scale }), transform: layout.transform });
      unpace(task);
      if (entry.cancelled) task.cancel();
      await owner.read(entry.task.promise);
    } catch (error) { canvas.width = canvas.height = 0; throw error; }
    finally {
      entry.task = null;
      for (const [number, stale] of this.hot) {
        if (this.hot.size <= HOT_PAGES) break;
        this.hot.delete(number);
        stale.cleanup();
      }
    }
    entry.layout = { pageWidth: layout.pageWidth, pageHeight: layout.pageHeight, cellHeight: layout.cellHeight, aspect: natural.width / natural.height };
    return canvas;
  }

  // Fonts and shared resources accumulate across a long document. Give them
  // back now and then, while nothing is being rendered.
  async cleanup() {
    if (!this.ready || this.entry || this.cleaning || this.rendered < CLEANUP_AFTER_PAGES) return;
    this.cleaning = true;
    this.rendered = 0;
    this.hot.clear();
    try { await this.pdf.cleanup(); } catch { /* A render or destruction raced the cleanup. */ }
    finally { this.cleaning = false; this.owner.pump(); }
  }

  destroy() {
    this.ready = false;
    this.transport?.abort();
    this.hot.clear();
    if (this.task) closeDocument(this.index, this.task);
    this.task = null;
  }
}

// Every visible consumer owns a lease on a raster. Unused rasters stay in a
// bounded least-recently-used cache; evicting one frees its pixels at once.
export class PdfDocument {
  constructor() {
    this.cache = new Map();
    this.queue = [];
    this.engines = [];
    this.clock = 0;
    this.destroyed = false;
    this.pendingReads = new Set();
  }

  async open(file) {
    if (this.destroyed) return;
    this.file = file;
    const engine = new Engine(this, 0);
    this.engines.push(engine);
    await engine.open(file);
    if (this.destroyed) return;
    this.total = engine.pdf.numPages;
    const first = await this.read(engine.pdf.getPage(1));
    const viewport = first.getViewport({ scale: 1 });
    this.aspect = viewport.width / viewport.height;
    this.grow();
    return this;
  }

  // Further engines open in the background; the first page never waits for
  // them. Each holds its own view of the file, so very large files get fewer.
  grow() {
    const limit = this.file.size > GiB ? 1 : this.file.size > GiB / 4 ? Math.min(2, ENGINES) : ENGINES;
    while (!this.destroyed && this.engines.length < limit) {
      const engine = new Engine(this, this.engines.length);
      this.engines.push(engine);
      engine.open(this.file).then(() => this.pump(), () => {
        engine.destroy();
        const index = this.engines.indexOf(engine);
        if (index !== -1) this.engines.splice(index, 1);
      });
    }
  }

  read(promise) {
    // PDF.js promises never settle once their document is torn down. Remove
    // settled callbacks, so nothing is retained for every page ever visited.
    return new Promise((resolve, reject) => {
      this.pendingReads.add(reject);
      promise.then(value => { this.pendingReads.delete(reject); resolve(value); },
        error => { this.pendingReads.delete(reject); reject(error); });
    });
  }

  // File data reaches the engines through this thread. This resolves once
  // they have been given what their current work asked for (waiting `patience`
  // ms for a request to appear at all), which is the moment to keep this
  // thread busy with something else without starving them.
  async fed(patience = 12, limit = 80) {
    const started = performance.now();
    while (!this.destroyed) {
      await new Promise(resolve => setTimeout(resolve, 1));
      const now = performance.now(), transports = this.engines.map(engine => engine.transport).filter(Boolean);
      const touched = Math.max(0, ...transports.map(transport => transport.touched));
      const pending = transports.some(transport => transport.pending);
      if (now - started >= limit || (!pending && now - touched >= 4 && (touched >= started || now - started >= patience))) return;
    }
  }

  // size: { width, height?, region? } in device pixels; see pageLayout.
  // priority 0 is on screen now; anything higher is preparation.
  async acquire(number, size, signal, priority = 0) {
    if (this.destroyed || signal?.aborted) throw aborted();
    const key = keyOf(number, size);
    let entry = this.cache.get(key);
    if (!entry) {
      entry = { key, number, size, priority, seq: ++this.clock, refs: 0, bytes: 0, canvas: null, cancelled: false };
      entry.promise = new Promise((resolve, reject) => { entry.resolve = resolve; entry.reject = reject; });
      this.cache.set(key, entry);
      this.queue.push(entry);
    } else if (priority < entry.priority) entry.priority = priority;
    entry.refs++;
    entry.used = ++this.clock;
    let released = false;
    const release = (discard = false) => {
      if (released) return;
      released = true;
      signal?.removeEventListener('abort', release);
      entry.refs--;
      if (discard === true) entry.discard = true;
      entry.used = ++this.clock;
      if (!entry.refs && !entry.canvas) this.cancel(entry);
      if (!entry.refs && entry.canvas && entry.discard) this.free(entry);
      this.trim();
    };
    signal?.addEventListener('abort', release, { once: true });
    this.pump();
    try {
      const canvas = await entry.promise;
      if (released || this.destroyed) throw aborted();
      return { canvas, release, ...entry.layout };
    } catch (error) { release(); throw error; }
  }

  // A raster first requested as preparation is now needed sooner.
  promote(number, size, priority = 0) {
    const entry = this.cache.get(keyOf(number, size));
    if (entry && priority < entry.priority) { entry.priority = priority; this.pump(); }
  }

  cancel(entry) {
    entry.cancelled = true;
    entry.task?.cancel();
    const index = this.queue.indexOf(entry);
    if (index !== -1) { this.queue.splice(index, 1); entry.reject(aborted()); }
    if (this.cache.get(entry.key) === entry) this.cache.delete(entry.key);
  }

  free(entry) {
    if (entry.canvas) { entry.canvas.width = 0; entry.canvas.height = 0; entry.canvas = null; entry.bytes = 0; }
    if (this.cache.get(entry.key) === entry) this.cache.delete(entry.key);
  }

  trim(limit = IDLE_BYTES) {
    const idle = [...this.cache.values()].filter(entry => !entry.refs && entry.canvas).sort((a, b) => a.used - b.used);
    let bytes = idle.reduce((sum, entry) => sum + entry.bytes, 0);
    for (const entry of idle) {
      if (bytes <= limit) break;
      bytes -= entry.bytes;
      this.free(entry);
    }
  }

  // The best queued raster for an idle engine: what is on screen first, then
  // pages this engine still has decoded, then the oldest request.
  pick(engine) {
    const preparing = this.engines.filter(other => other.entry?.priority > 0).length;
    // Keep one engine free of preparation so a page turn never waits behind it.
    const spare = this.engines.length === 1 || preparing < this.engines.length - 1;
    let best = null, bestScore = Infinity;
    for (const entry of this.queue) {
      if (entry.priority > 0 && !spare) continue;
      const owner = this.engines.find(other => other.hot.has(entry.number));
      if (owner && owner !== engine && owner.ready && !owner.entry && !owner.cleaning) continue;
      const score = entry.priority * 1e12 + (owner === engine ? 0 : 1e9) + entry.seq;
      if (score < bestScore) { best = entry; bestScore = score; }
    }
    return best;
  }

  pump() {
    if (this.destroyed) return;
    clearTimeout(this.idleTimer);
    for (const engine of this.engines) {
      if (!engine.ready || engine.entry || engine.cleaning) continue;
      const entry = this.pick(engine);
      if (entry) this.run(engine, entry);
    }
    if (!this.queue.length && !this.engines.some(engine => engine.entry)) {
      this.idleTimer = setTimeout(() => { for (const engine of this.engines) engine.cleanup(); }, CLEANUP_IDLE_MS);
    }
  }

  run(engine, entry) {
    this.queue.splice(this.queue.indexOf(entry), 1);
    engine.entry = entry;
    engine.render(entry).then(canvas => {
      if (this.destroyed || entry.cancelled || !entry.refs) { canvas.width = canvas.height = 0; throw aborted(); }
      entry.canvas = canvas;
      entry.bytes = canvas.width * canvas.height * 4;
      entry.resolve(canvas);
    }).catch(error => {
      if (this.cache.get(entry.key) === entry) this.cache.delete(entry.key);
      entry.reject(entry.cancelled ? aborted() : error);
    }).finally(() => {
      engine.entry = null;
      engine.rendered++;
      this.trim();
      this.pump();
    });
  }

  getMemoryStats() {
    const entries = [...this.cache.values()];
    return {
      rasterBytes: entries.reduce((sum, entry) => sum + entry.bytes, 0),
      idleBytes: entries.filter(entry => !entry.refs).reduce((sum, entry) => sum + entry.bytes, 0),
      idleLimit: IDLE_BYTES, entries: entries.length, queued: this.queue.length,
      running: this.engines.filter(engine => engine.entry).length, engines: this.engines.filter(engine => engine.ready).length,
      leases: entries.reduce((sum, entry) => sum + entry.refs, 0),
      fileBytesRead: this.engines.reduce((sum, engine) => sum + (engine.transport?.bytesRead || 0), 0),
    };
  }

  destroy(error = aborted()) {
    if (this.destroyed) return;
    this.destroyed = true;
    clearTimeout(this.idleTimer);
    for (const reject of this.pendingReads) reject(error);
    this.pendingReads.clear();
    for (const entry of [...this.cache.values()]) { this.cancel(entry); this.free(entry); }
    this.cache.clear();
    this.queue.length = 0;
    for (const engine of this.engines) engine.destroy();
  }
}
