// Speed and sharpness benchmark for the built reader.
//
//   npm run build && node scripts/bench.mjs [output.json] [dist] [pdf]
//
// Runs headless Chromium on the real GPU at a 4K/150% desktop viewport and
// drives the UI through its DOM only, so results from different versions of
// the reader are comparable.
import { chromium, expect } from '@playwright/test';
import { preview } from 'vite';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const output = process.argv[2] || 'benchmark-results/bench.json';
const bundle = path.resolve(process.argv[3] || 'dist');
const sample = process.argv[4] || 'public/sample.pdf';
const width = Number(process.env.BENCH_WIDTH || 2560), height = Number(process.env.BENCH_HEIGHT || 1440);
const scale = Number(process.env.BENCH_SCALE || 1.5);
const shots = output.replace(/\.json$/, '');

const server = await preview({ configFile: false, build: { outDir: bundle }, preview: { host: '127.0.0.1', port: 0 } });
const browser = await chromium.launch({ channel: 'chromium', args: ['--enable-gpu', '--use-angle=d3d11', '--ignore-gpu-blocklist'] });
const round = value => +value.toFixed(1);

// Edge energy of a screenshot crop: higher means more real detail on screen.
async function sharpness(page, clip, name) {
  const png = await page.screenshot({ clip, path: `${shots}-${name}.png` });
  const probe = await page.context().newPage();
  const value = await probe.evaluate(async data => {
    const image = await createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
    const canvas = new OffscreenCanvas(image.width, image.height);
    const context = canvas.getContext('2d');
    context.drawImage(image, 0, 0);
    const { data: pixels, width, height } = context.getImageData(0, 0, image.width, image.height);
    const luma = new Float32Array(width * height);
    for (let i = 0; i < luma.length; i++) luma[i] = .299 * pixels[i * 4] + .587 * pixels[i * 4 + 1] + .114 * pixels[i * 4 + 2];
    let sum = 0;
    for (let y = 1; y < height - 1; y++) for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      const laplacian = 4 * luma[i] - luma[i - 1] - luma[i + 1] - luma[i - width] - luma[i + width];
      sum += laplacian * laplacian;
    }
    return sum / ((width - 2) * (height - 2));
  }, png.toString('base64'));
  await probe.close();
  return round(value);
}

try {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: scale });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(server.resolvedUrls.local[0]);
  const environment = await page.evaluate(async () => {
    const gl = document.createElement('canvas').getContext('webgl2');
    const frames = [];
    await new Promise(resolve => { let last; const tick = time => { if (last) frames.push(time - last); last = time; frames.length < 40 ? requestAnimationFrame(tick) : resolve(); }; requestAnimationFrame(tick); });
    return { gpu: gl.getParameter(gl.getExtension('WEBGL_debug_renderer_info').UNMASKED_RENDERER_WEBGL), frameMs: frames.sort((a, b) => a - b)[20] };
  });
  await page.waitForTimeout(1500);

  const book = page.locator('.book-view');
  const pageInput = page.getByRole('textbox', { name: 'Page number' });
  const settled = () => page.waitForFunction(() => {
    const host = document.querySelector('.book-view');
    return host?.dataset.busy === 'false' && host.dataset.turn === undefined;
  }, null, { timeout: 60000 });

  // 1. Open: file chosen until the first page is on screen.
  const openStart = Date.now();
  await page.getByLabel('Choose a PDF', { exact: true }).setInputFiles(sample);
  await expect(book).toHaveAttribute('data-busy', 'false', { timeout: 60000 });
  const openMs = Date.now() - openStart;
  const buffer = await page.evaluate(() => {
    const canvas = document.querySelector('.book-view canvas');
    return { width: canvas.width, height: canvas.height, ideal: [Math.round(canvas.clientWidth * devicePixelRatio), Math.round(canvas.clientHeight * devicePixelRatio)] };
  });
  buffer.linearScale = +(buffer.width / buffer.ideal[0]).toFixed(3);

  // 2. Turns after a reading pause: input latency and frame pacing.
  const turn = direction => page.evaluate(direction => new Promise((resolve, reject) => {
    const host = document.querySelector('.book-view');
    const frames = [];
    let started = performance.now(), first, last, running = true;
    const tick = time => { if (last !== undefined) frames.push(time - last); last = time; if (running) requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
    const timeout = setTimeout(() => { observer.disconnect(); running = false; reject(new Error('Turn did not start')); }, 30000);
    const observer = new MutationObserver(() => {
      if (first === undefined && host.dataset.turn !== undefined) first = performance.now() - started;
      if (first !== undefined && host.dataset.turn === undefined) {
        clearTimeout(timeout); observer.disconnect(); running = false;
        const sorted = [...frames].sort((a, b) => a - b), median = sorted[sorted.length >> 1];
        resolve({ readyMs: first, turnMs: performance.now() - started, frames: frames.length, medianFrameMs: median,
          worstFrameMs: sorted.at(-1), slowFrames: frames.filter(frame => frame > median * 1.6).length });
      }
    });
    observer.observe(host, { attributes: true, attributeFilter: ['data-turn'] });
    started = performance.now();
    document.querySelector(`[aria-label="${direction === 1 ? 'Next page' : 'Previous page'}"]`).click();
  }), direction);
  const turns = [];
  for (const direction of [1, 1, 1, -1, 1, 1]) {
    await page.waitForTimeout(2000);
    const result = await turn(direction);
    await settled();
    turns.push({ direction, page: Number(await pageInput.inputValue()), ...Object.fromEntries(Object.entries(result).map(([key, value]) => [key, round(value)])) });
  }

  // 3. Holding the arrow key: how quickly ten spreads go by.
  await page.waitForTimeout(1500);
  await book.focus();
  const before = Number(await pageInput.inputValue());
  const holdStart = Date.now();
  let presses = 0;
  while (Number(await pageInput.inputValue()) < before + 20 && Date.now() - holdStart < 60000) {
    await page.keyboard.press('ArrowRight');
    presses++;
    await page.waitForTimeout(33);
  }
  const holdMs = Date.now() - holdStart;
  await settled();
  const hold = { spreads: (Number(await pageInput.inputValue()) - before) / 2, ms: holdMs, presses };

  // 4. A jump far outside anything preloaded.
  await page.waitForTimeout(1500);
  const jumpStart = Date.now();
  await pageInput.fill('58');
  await pageInput.press('Enter');
  await expect(pageInput).toHaveValue('58');
  await settled();
  const jumpMs = Date.now() - jumpStart;

  // 5. Detail: screenshot crops at fit and at 400% on a text/image page.
  await pageInput.fill('10');
  await pageInput.press('Enter');
  await expect(pageInput).toHaveValue('10');
  await settled();
  await page.waitForTimeout(1500);
  const box = await book.boundingBox();
  const focus = { x: box.x + box.width * .36, y: box.y + box.height * .42 };
  const clip = { x: focus.x - 300, y: focus.y - 200, width: 600, height: 400 };
  const fitSharpness = await sharpness(page, clip, 'fit');
  await page.mouse.move(focus.x, focus.y);
  const zoomStart = Date.now();
  // Seven steps that multiply to exactly 4x (wheel deltas are given in device pixels).
  for (let step = 0; step < 7; step++) { await page.mouse.wheel(0, -132.03 * scale); await page.waitForTimeout(16); }
  await expect(page.getByRole('button', { name: 'Fit to window' })).toHaveText('400%');
  const zoomedAt = Date.now() - zoomStart;
  await page.waitForTimeout(250);
  const zoomSoonSharpness = await sharpness(page, clip, 'zoom-soon');
  await page.waitForTimeout(3000);
  const zoomSharpness = await sharpness(page, clip, 'zoom-settled');
  // Pan while zoomed in, then measure again once the view has settled.
  await page.mouse.move(box.x + 12, box.y + box.height / 2);
  await page.mouse.down({ button: 'middle' });
  await page.mouse.move(box.x + 12 + 900, box.y + box.height / 2 + 500, { steps: 12 });
  await page.mouse.up({ button: 'middle' });
  await page.waitForTimeout(3000);
  const panSharpness = await sharpness(page, clip, 'zoom-panned');

  const result = { sample, viewport: { width, height, scale }, environment, openMs, buffer, turns, hold, jumpMs,
    detail: { fitSharpness, zoomMs: zoomedAt, zoomSoonSharpness, zoomSharpness, panSharpness }, errors };
  await mkdir(path.dirname(output), { recursive: true });
  await writeFile(output, JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
} finally { await browser.close(); await new Promise(resolve => server.httpServer.close(resolve)); }
