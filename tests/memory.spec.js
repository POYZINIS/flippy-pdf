import { test, expect } from '@playwright/test';
import { pdfFile } from './pdf-fixture.js';

test('raster leases share storage, keep recent pages for return visits, and bound unused pixels', async ({ page }) => {
  await page.goto('/');
  const result = await page.evaluate(async data => {
    const { PdfDocument } = await import('/src/app/PdfDocument.js');
    const pdf = await new PdfDocument().open(new File([new Uint8Array(data)], 'Memory.pdf'));
    const held = await pdf.acquire(1, { width: 1024 });
    const duplicate = await pdf.acquire(1, { width: 1024 });
    const shared = held.canvas === duplicate.canvas;
    duplicate.release();
    duplicate.release();
    // A raster released as no longer wanted is freed at once.
    const discarded = await pdf.acquire(1, { width: 512 });
    discarded.release(true);
    const old = [];
    let bounded = true;
    for (let number = 2; number <= 20; number++) {
      const lease = await pdf.acquire(number, { width: 2048 });
      old.push(lease.canvas);
      lease.release();
      const stats = pdf.getMemoryStats();
      bounded &&= stats.idleBytes <= stats.idleLimit;
    }
    const stats = pdf.getMemoryStats();
    const kept = Math.min(old.length, Math.floor(stats.idleLimit / (old.at(-1).width * old.at(-1).height * 4)));
    // The most recent rasters survive, oldest first out.
    const lru = old.every((canvas, index) => (canvas.width > 0) === (index >= old.length - kept));
    const again = await pdf.acquire(20, { width: 2048 });
    const returned = again.canvas === old.at(-1);
    again.release();
    const visibleIntact = held.canvas.width === 1024;
    held.release();
    pdf.destroy();
    return { shared, discarded: discarded.canvas.width === 0, bounded, kept, lru, returned, visibleIntact, leases: stats.leases,
      cleared: [held.canvas, ...old].every(canvas => canvas.width === 0) };
  }, [...pdfFile('Memory.pdf', 20).buffer]);
  expect(result).toMatchObject({ shared: true, discarded: true, bounded: true, lru: true, returned: true, visibleIntact: true, leases: 1, cleared: true });
  expect(result.kept).toBeLessThan(19);
});

test('cancelled queued renders and destruction release work without breaking shared consumers', async ({ page }) => {
  await page.goto('/');
  const result = await page.evaluate(async data => {
    const { PdfDocument } = await import('/src/app/PdfDocument.js');
    const pdf = await new PdfDocument().open(new File([new Uint8Array(data)], 'Cancel.pdf'));
    const size = { width: 2200 };
    const first = new AbortController();
    const one = pdf.acquire(1, size, first.signal).catch(error => error.name);
    const two = pdf.acquire(1, size);
    first.abort();
    const aborted = Array.from({ length: 12 }, (_, i) => {
      const controller = new AbortController();
      const promise = pdf.acquire(i + 2, size, controller.signal).catch(error => error.name);
      controller.abort();
      return promise;
    });
    const lease = await two;
    const sharedSurvived = lease.canvas.width === 2200;
    const cancellations = await Promise.all([one, ...aborted]);
    const afterCancel = pdf.getMemoryStats();
    // Destroy while renders are running and others are still queued.
    const pending = [15, 16, 17, 18, 19].map(number => pdf.acquire(number, size).catch(error => error.name));
    pdf.destroy();
    const destroyed = await Promise.all(pending);
    await new Promise(resolve => setTimeout(resolve, 50));
    return { cancellations, destroyed, sharedSurvived, afterCancel, cleared: lease.canvas.width === 0, stats: pdf.getMemoryStats() };
  }, [...pdfFile('Cancel.pdf', 20).buffer]);
  expect(result.sharedSurvived).toBe(true);
  expect(result.cancellations.every(name => name === 'AbortError')).toBe(true);
  expect(result.destroyed.every(name => name === 'AbortError')).toBe(true);
  expect(result.afterCancel).toMatchObject({ entries: 1, queued: 0, leases: 1 });
  expect(result.cleared).toBe(true);
  expect(result.stats).toMatchObject({ rasterBytes: 0, entries: 0, queued: 0, running: 0 });
});

test('what is on screen is rendered before preparation, on every engine', async ({ page }) => {
  await page.goto('/');
  const result = await page.evaluate(async data => {
    const { PdfDocument } = await import('/src/app/PdfDocument.js');
    const pdf = await new PdfDocument().open(new File([new Uint8Array(data)], 'Order.pdf'));
    // Further engines open in the background.
    const deadline = performance.now() + 10000;
    while (pdf.getMemoryStats().engines < pdf.engines.length && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    const engines = pdf.getMemoryStats().engines;
    const size = { width: 1600 };
    const order = [];
    const leases = [];
    const request = (number, priority, label = number) => pdf.acquire(number, size, undefined, priority).then(lease => { order.push(label); leases.push(lease); });
    const jobs = [];
    for (let number = 2; number <= 15; number++) jobs.push(request(number, 2));
    jobs.push(request(30, 0, 'visible'));
    // A page queued as preparation that is turned to before it was rendered.
    jobs.push(request(15, 2, 'duplicate'));
    pdf.promote(15, size, 0);
    const running = pdf.getMemoryStats().running;
    await Promise.all(jobs);
    const stats = pdf.getMemoryStats();
    leases.forEach(lease => lease.release(true));
    const after = pdf.getMemoryStats();
    pdf.destroy();
    return { engines, running, order, stats, after };
  }, [...pdfFile('Order.pdf', 30).buffer]);
  expect(result.engines).toBeGreaterThan(0);
  // One engine stays free of preparation whenever there is more than one.
  expect(result.running).toBe(result.engines);
  expect(result.order.indexOf('visible')).toBeLessThanOrEqual(result.engines);
  expect(result.order.indexOf(15)).toBeLessThanOrEqual(result.engines + 1);
  expect(result.stats).toMatchObject({ queued: 0, running: 0, leases: 16, entries: 15 });
  expect(result.after).toMatchObject({ rasterBytes: 0, entries: 0, leases: 0 });
});

test('book navigation and zoom retire GPU textures and release all raster leases on exit', async ({ page }) => {
  await page.goto('/');
  const result = await page.evaluate(async data => {
    const [{ PdfDocument }, { BookRenderer }, { MAX_PAGE_PIXELS }] = await Promise.all([import('/src/app/PdfDocument.js'), import('/src/app/BookRenderer.js'), import('/src/app/raster.js')]);
    const pdf = await new PdfDocument().open(new File([new Uint8Array(data)], 'Book.pdf'));
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;inset:0;width:1000px;height:800px';
    document.body.append(host);
    const errors = [];
    const book = new BookRenderer(host, pdf, 1, () => {}, error => errors.push(error.message));
    const settle = async () => {
      const deadline = performance.now() + 10000;
      while (host.dataset.busy !== 'false' || host.dataset.preload === 'true' || host.dataset.detail === 'pending' || book.pending.size || book.turn) {
        if (performance.now() > deadline) throw new Error('Book did not settle');
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    };
    await settle();
    // At rest every page raster is exactly the size it is displayed at.
    const display = book.display;
    const exact = [...book.textures.values()].every(texture => texture.userData.key === `${display.width}x${display.height}`);
    const buffer = [book.canvas.width, book.canvas.height];
    let maxTextures = 0;
    let maxCpuPixels = 0;
    let cacheBounded = true;
    for (const number of [2, 4, 6, 8, 10, 12]) {
      book.goTo(number);
      await settle();
      book.setZoom(number % 4 ? 2.5 : 1);
      await new Promise(resolve => setTimeout(resolve, 260));
      await settle();
      maxTextures = Math.max(maxTextures, book.renderer.info.memory.textures);
      maxCpuPixels = Math.max(maxCpuPixels, pdf.getMemoryStats().rasterBytes);
      cacheBounded &&= book.getCacheStats().preloadBytes <= book.getCacheStats().preloadLimit;
    }
    // Magnified past the whole-page limit, only the visible region is rendered
    // at full resolution; the whole page stays at its capped size.
    book.setZoom(8);
    await new Promise(resolve => setTimeout(resolve, 260));
    await settle();
    const magnified = book.display;
    const details = [book.left, book.right].map(mesh => mesh.userData.detail).filter(detail => detail.texture);
    const deep = {
      state: host.dataset.detail, beyondLimit: magnified.width * magnified.height > MAX_PAGE_PIXELS,
      wholeWithinLimit: [...book.textures.values()].every(texture => { const [width, height] = texture.userData.key.split('x').map(Number); return width * height <= MAX_PAGE_PIXELS * 1.01; }),
      regions: details.length,
      regionsBounded: details.every(detail => detail.region.width * detail.region.height <= book.bufferWidth * book.bufferHeight * 1.5 && detail.cell.width === magnified.width),
      cpuBytes: pdf.getMemoryStats().rasterBytes,
    };
    book.setZoom(1);
    await new Promise(resolve => setTimeout(resolve, 260));
    await settle();
    const detailAfter = host.dataset.detail;
    // A turn to preloaded pages reads nothing, and a zoom while the sheet is
    // in the air must not discard its page textures.
    let reads = 0;
    const acquire = pdf.acquire.bind(pdf);
    pdf.acquire = (...args) => { reads++; return acquire(...args); };
    const started = book.startTurn(1, true);
    const warmTurnReads = reads;
    book.setZoom(1.5);
    const turnTextured = [book.front, book.back].every(mesh => mesh.material.map && mesh.material.map !== book.blank);
    book.finishTurn(true);
    await settle();
    const retired = book.retired.size;
    book.destroy();
    const texturesAfter = book.renderer.info.memory.textures;
    const leasesAfter = pdf.getMemoryStats().leases;
    pdf.destroy();
    host.remove();
    return { errors, exact, buffer, maxTextures, maxCpuPixels, cacheBounded, deep, detailAfter, started, warmTurnReads, retired, texturesAfter, leasesAfter, turnTextured };
  }, [...pdfFile('Book.pdf', 20).buffer]);
  expect(result.errors).toEqual([]);
  expect(result.exact).toBe(true);
  expect(result.buffer).toEqual([1000, 800]);
  // Two visible pages, five neighbouring spreads, blank paper and detail layers.
  expect(result.maxTextures).toBeLessThanOrEqual(16);
  expect(result.cacheBounded).toBe(true);
  expect(result.maxCpuPixels).toBe(0);
  expect(result.deep).toEqual({ state: 'sharp', beyondLimit: true, wholeWithinLimit: true, regions: expect.any(Number), regionsBounded: true, cpuBytes: 0 });
  expect(result.deep.regions).toBeGreaterThan(0);
  expect(result.detailAfter).toBe('none');
  expect(result.started).toBe(true);
  expect(result.warmTurnReads).toBe(0);
  expect(result.turnTextured).toBe(true);
  expect(result.retired).toBe(0);
  expect(result.texturesAfter).toBe(0);
  expect(result.leasesAfter).toBe(0);
});

test('local PDFs open from ranges and keep visible pages while unused rasters are trimmed', async ({ page }) => {
  await page.goto('/');
  const result = await page.evaluate(async data => {
    const { PdfDocument } = await import('/src/app/PdfDocument.js');
    const file = new File([Uint8Array.from(atob(data), character => character.charCodeAt(0))], 'Ranges.pdf');
    file.arrayBuffer = () => { throw new Error('Unexpected whole-file read'); };
    const pdf = await new PdfDocument().open(file);
    const deadline = performance.now() + 10000;
    while (pdf.getMemoryStats().engines < pdf.engines.length && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    const visible = await pdf.acquire(1, { width: 1024 });
    const offscreen = await pdf.acquire(2, { width: 1024 });
    offscreen.release();
    const retained = offscreen.canvas.width;
    pdf.trim(0);
    const stats = pdf.getMemoryStats();
    const result = { bytesRead: stats.fileBytesRead, fileSize: file.size, engines: stats.engines, retained, idleBytes: stats.idleBytes,
      visibleWidth: visible.canvas.width, offscreenWidth: offscreen.canvas.width, pendingReads: pdf.pendingReads.size };
    visible.release();
    pdf.destroy();
    result.cleared = visible.canvas.width === 0;
    return result;
  }, pdfFile('Ranges.pdf', 2, 8 * 1024 ** 2).buffer.toString('base64'));
  // Every engine reads only the parts of the file it needs.
  expect(result.bytesRead).toBeLessThan(result.fileSize / 4);
  expect(result.retained).toBe(1024);
  expect(result.visibleWidth).toBe(1024);
  expect(result.idleBytes).toBe(0);
  expect(result.offscreenWidth).toBe(0);
  expect(result.pendingReads).toBe(0);
  expect(result.cleared).toBe(true);
});

test('failed and cancelled file-range reads terminate cleanly', async ({ page }) => {
  await page.goto('/');
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const result = await page.evaluate(async data => {
    const [{ FileTransport }, { PdfDocument }] = await Promise.all([import('/src/app/FileTransport.js'), import('/src/app/PdfDocument.js')]);
    const file = new File([new Uint8Array(data)], 'Ranges.pdf');
    let callbacks = 0;
    const transport = new FileTransport(file, () => callbacks++);
    transport.transportReady(() => callbacks++);
    transport.requestDataRange(0, file.size);
    transport.abort();
    await new Promise(resolve => setTimeout(resolve, 50));
    file.slice = () => { throw new Error('File is no longer available'); };
    const pdf = new PdfDocument();
    const message = await pdf.open(file).then(() => 'unexpected success', error => error.message);
    return { callbacks, pending: transport.pending, released: transport.file === null,
      message, destroyed: pdf.destroyed, pendingReads: pdf.pendingReads.size };
  }, [...pdfFile().buffer]);
  expect(result).toEqual({ callbacks: 0, pending: 0, released: true, message: 'File is no longer available', destroyed: true, pendingReads: 0 });
  expect(errors).toEqual([]);
});

test('a closed document hands its threads to the next one', async ({ page }) => {
  const warnings = [];
  page.on('console', message => { if (/rendererPorts|Renderer worker/.test(message.text())) warnings.push(message.text()); });
  await page.goto('/');
  const result = await page.evaluate(async data => {
    const { PdfDocument } = await import('/src/app/PdfDocument.js');
    const widths = [];
    for (let round = 0; round < 4; round++) {
      const pdf = await new PdfDocument().open(new File([new Uint8Array(data)], `Round ${round}.pdf`));
      const lease = await pdf.acquire(round + 1, { width: 800 });
      widths.push(lease.canvas.width);
      // Closed and reopened without a pause, as when another file is dropped in.
      pdf.destroy();
    }
    return widths;
  }, [...pdfFile('Rounds.pdf', 6).buffer]);
  expect(result).toEqual([800, 800, 800, 800]);
  expect(warnings).toEqual([]);
});
