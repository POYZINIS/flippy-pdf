// Sizing and budgets for page rasters. Pages are rendered at the exact device
// pixel size they occupy on screen, so nothing is resampled at rest; these
// limits only bound how much is kept or rendered at once.
const MiB = 1024 ** 2;
const memory = globalThis.navigator?.deviceMemory || 4;
const cores = globalThis.navigator?.hardwareConcurrency || 4;
const roomy = memory >= 8, tight = memory < 4;

export const MIN_ZOOM = .35;
// Detail rendering keeps text sharp at any magnification, so deep zoom is useful.
export const MAX_ZOOM = 8;

// The largest whole-page raster. Beyond it only the visible part of a page is
// rendered at full resolution (see the detail layers in the two views).
export const MAX_PAGE_PIXELS = (roomy ? 8 : tight ? 3 : 5) * 1e6;
// Neighbouring book pages kept ready on the GPU.
export const PRELOAD_BYTES = (roomy ? 320 : tight ? 48 : 128) * MiB;
// Recently used rasters kept for instant return visits.
export const IDLE_BYTES = (roomy ? 192 : tight ? 24 : 64) * MiB;
// Independent PDF engines, each with its own parser and renderer thread.
export const ENGINES = roomy && cores >= 8 ? 3 : !tight && cores >= 4 ? 2 : 1;
// Pages per engine whose decoded images stay available for re-rendering.
export const HOT_PAGES = roomy ? 3 : 2;

// Whole-page raster for a page displayed at width x height device pixels.
// `full` is false when the display size exceeds the whole-page limit; the
// raster is then the same for every such size, so zooming further in never
// renders the whole page again.
export function pageRaster(width, height, aspect = width / height, maxDimension = 16384) {
  width = Math.max(1, Math.round(width));
  height = Math.max(1, Math.round(height));
  if (width * height <= MAX_PAGE_PIXELS && width <= maxDimension && height <= maxDimension) return { width, height, full: true };
  const limited = Math.max(1, Math.floor(Math.min(Math.sqrt(MAX_PAGE_PIXELS / aspect), maxDimension, maxDimension / aspect)));
  return { width: Math.max(1, Math.round(limited * aspect)), height: limited, full: false };
}

// The part of a page (in its own full-resolution pixels) worth rendering for a
// visible rectangle: the rectangle plus a margin for small pans, bounded.
export function detailRegion(visible, page, margin, maxPixels) {
  let [left, top, right, bottom] = visible;
  left = Math.max(0, Math.floor(left)); top = Math.max(0, Math.floor(top));
  right = Math.min(page.width, Math.ceil(right)); bottom = Math.min(page.height, Math.ceil(bottom));
  if (right <= left || bottom <= top) return null;
  while (margin > 0) {
    const width = Math.min(page.width, right + margin) - Math.max(0, left - margin);
    const height = Math.min(page.height, bottom + margin) - Math.max(0, top - margin);
    if (width * height <= maxPixels) break;
    margin = Math.floor(margin / 2);
  }
  const x = Math.max(0, left - margin), y = Math.max(0, top - margin);
  return { x, y, width: Math.min(page.width, right + margin) - x, height: Math.min(page.height, bottom + margin) - y };
}

// Whether a rendered region still covers everything of the page that is visible.
export function covers(region, visible, page) {
  if (!region) return false;
  const left = Math.max(0, Math.floor(visible[0])), top = Math.max(0, Math.floor(visible[1]));
  const right = Math.min(page.width, Math.ceil(visible[2])), bottom = Math.min(page.height, Math.ceil(visible[3]));
  return right <= left || bottom <= top || (region.x <= left && region.y <= top && region.x + region.width >= right && region.y + region.height >= bottom);
}
