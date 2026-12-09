import React, { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { covers, detailRegion, MAX_ZOOM, MIN_ZOOM, pageRaster } from './raster.js';

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

export function BookView({ pdf, initialPage, apiRef, onChange, onError }) {
  const host = useRef(null);
  useEffect(() => {
    let renderer;
    let active = true;
    import('./BookRenderer.js').then(async ({ BookRenderer }) => {
      if (!active) return;
      // Building the GPU context occupies this thread for a moment. The first
      // pages are asked for before that, and the engines given the file data
      // they need, so those pages are being decoded meanwhile.
      const early = BookRenderer.request(host.current, pdf, initialPage);
      await pdf.fed();
      try {
        if (!active) return;
        renderer = new BookRenderer(host.current, pdf, initialPage, onChange, onError);
        apiRef.current = renderer;
      } catch {
        onError(new Error('3D rendering is unavailable. Switch to scroll view.'));
      } finally { early.abort(); }
    }).catch(() => { if (active) onError(new Error('Unable to start 3D view. Switched to scroll view.')); });
    return () => { active = false; renderer?.destroy(); if (apiRef.current === renderer) apiRef.current = null; };
  }, [pdf]);
  return <div ref={host} className="book-view" tabIndex={-1} data-busy="true" aria-label="PDF book" />;
}

// The rasters of one page in the scroll view: a whole-page canvas at the exact
// device size of the page and, once the page is magnified beyond the
// whole-page limit, a second canvas with only the visible part at full detail.
function pageSurface({ pdf, number, element, holder, view, setAspect, setError }) {
  let active = true, visible = false, aspect = pdf.aspect;
  let base = null, baseRequest = null, detail = null, detailRequest = null;

  // The page at the settled zoom, in device pixels.
  const wanted = () => {
    const fullWidth = view.fullWidth();
    const fullHeight = Math.max(1, Math.round(fullWidth / aspect));
    return { fullWidth, fullHeight, ...pageRaster(fullWidth, fullHeight, aspect) };
  };
  const clearDetail = () => {
    detailRequest?.controller.abort();
    detailRequest = null;
    if (detail) { detail.lease.canvas.remove(); detail.lease.release(true); detail = null; }
  };
  const surface = {
    load() {
      if (!active || !visible || !view.fullWidth()) return;
      const { width } = wanted();
      if (base?.width === width) { baseRequest?.controller.abort(); baseRequest = null; view.scheduleDetail(); return; }
      if (baseRequest?.width === width) return;
      baseRequest?.controller.abort();
      const controller = new AbortController();
      baseRequest = { controller, width };
      setError(false);
      pdf.acquire(number, { width }, controller.signal).then(lease => {
        if (!active || baseRequest?.controller !== controller) { lease.release(); return; }
        baseRequest = null;
        if (Math.abs(lease.aspect - aspect) > 1e-6) { aspect = lease.aspect; setAspect(aspect); }
        lease.canvas.className = 'page-base';
        lease.canvas.setAttribute('aria-label', `Page ${number}`);
        // Display the leased raster itself instead of copying its pixels. The
        // previous size stays on screen until this one replaces it.
        const previous = base;
        base = { lease, width };
        holder.prepend(lease.canvas);
        if (previous) { previous.lease.canvas.remove(); previous.lease.release(); }
        view.scheduleDetail();
      }).catch(error => {
        if (!active || baseRequest?.controller !== controller) return;
        baseRequest = null;
        if (error.name !== 'AbortError') setError(true);
      });
    },
    updateDetail(viewport) {
      if (!active || !visible || !base) return;
      const want = wanted();
      if (want.full) { clearDetail(); return; }
      const rect = element.getBoundingClientRect();
      if (!rect.width) return;
      const scale = want.fullWidth / rect.width;
      const seen = [(viewport.left - rect.left) * scale, (viewport.top - rect.top) * scale, (viewport.right - rect.left) * scale, (viewport.bottom - rect.top) * scale];
      const cell = { width: want.fullWidth, height: want.fullHeight };
      const region = detailRegion(seen, cell, view.detailMargin(), view.detailPixels());
      if (!region) { clearDetail(); return; }
      const current = detailRequest || detail;
      if (current && current.cell.width === cell.width && covers(current.region, seen, cell)) return;
      detailRequest?.controller.abort();
      const controller = new AbortController();
      detailRequest = { controller, region, cell };
      pdf.acquire(number, { width: cell.width, region }, controller.signal).then(lease => {
        if (!active || detailRequest?.controller !== controller) { lease.release(true); return; }
        detailRequest = null;
        const canvas = lease.canvas;
        canvas.className = 'page-detail';
        canvas.setAttribute('aria-hidden', 'true');
        // Percentages keep the region in place while a zoom is still in flight.
        Object.assign(canvas.style, { left: `${region.x / cell.width * 100}%`, top: `${region.y / lease.cellHeight * 100}%`,
          width: `${region.width / cell.width * 100}%`, height: `${region.height / lease.cellHeight * 100}%` });
        const previous = detail;
        detail = { lease, region, cell };
        holder.append(canvas);
        if (previous) { previous.lease.canvas.remove(); previous.lease.release(true); }
      }).catch(() => { if (detailRequest?.controller === controller) detailRequest = null; });
    },
    dispose() { active = false; stop(); unobserve(); },
  };
  const stop = () => {
    view.surfaces.delete(surface);
    baseRequest?.controller.abort();
    baseRequest = null;
    clearDetail();
    // An unused whole-page raster stays cached for a return visit.
    if (base) { base.lease.canvas.remove(); base.lease.release(); base = null; }
  };
  const unobserve = view.observe(element, isVisible => {
    visible = isVisible;
    if (visible) { view.surfaces.add(surface); surface.load(); }
    else stop();
  });
  return surface;
}

const ScrollPage = memo(function ScrollPage({ pdf, number, view }) {
  const element = useRef(null);
  const holder = useRef(null);
  const [aspect, setAspect] = useState(pdf.aspect);
  const [error, setError] = useState(false);
  useEffect(() => pageSurface({ pdf, number, element: element.current, holder: holder.current, view, setAspect, setError }).dispose, [pdf, number, view]);
  return <div ref={element} className="scroll-page" style={{ '--aspect': aspect }} data-page={number}>
    <div ref={holder} className="page-canvas" />
    {error && <span className="page-error" role="alert">Page {number} could not be rendered.</span>}
  </div>;
});

export function ScrollView({ pdf, initialPage, apiRef, onChange }) {
  const root = useRef(null);
  const [zoom, setZoom] = useState(1);
  const [width, setWidth] = useState(0);
  const [scale, setScale] = useState(() => window.devicePixelRatio || 1);
  // The column is a whole number of device pixels wide, and so is every page.
  const column = Math.max(1, Math.round(width * zoom * scale));
  const sharp = useRef(0);
  const viewport = useRef({ width: 0, height: 0 });
  // One observer for the document; only nearby pages hold rasters.
  const view = useMemo(() => {
    const callbacks = new Map();
    let observer, timer;
    return {
      surfaces: new Set(),
      fullWidth: () => sharp.current,
      detailMargin: () => Math.round(512 * (window.devicePixelRatio || 1)),
      detailPixels: () => Math.max(2e6, viewport.current.width * viewport.current.height * (window.devicePixelRatio || 1) ** 2 * 1.5),
      observe(element, callback) {
        observer ||= new IntersectionObserver(entries => {
          for (const entry of entries) callbacks.get(entry.target)?.(entry.isIntersecting);
        }, { root: root.current, rootMargin: '700px 0px' });
        callbacks.set(element, callback);
        observer.observe(element);
        return () => {
          observer.unobserve(element);
          callbacks.delete(element);
          if (!callbacks.size) { observer.disconnect(); observer = null; }
        };
      },
      scheduleDetail(delay = 90) {
        clearTimeout(timer);
        timer = setTimeout(() => {
          const rect = root.current?.getBoundingClientRect();
          if (rect) for (const surface of this.surfaces) surface.updateDetail(rect);
        }, delay);
      },
      refresh() { for (const surface of this.surfaces) surface.load(); this.scheduleDetail(); },
      dispose() { clearTimeout(timer); },
    };
  }, [pdf]);
  useEffect(() => () => view.dispose(), [view]);

  const page = useRef(initialPage);
  const zoomRef = useRef(1);
  const pendingJump = useRef(initialPage);
  const anchor = useRef(null);
  const emit = () => onChange({ page: page.current, total: pdf.total, zoom: zoomRef.current, atStart: page.current === 1, atEnd: page.current === pdf.total });
  const jump = number => {
    const value = Math.max(1, Math.min(pdf.total, Math.round(number)));
    if (!Number.isFinite(value)) return;
    const node = root.current.querySelector(`[data-page="${value}"]`);
    // Until the view has been measured there are no pages to scroll to; the
    // first layout goes to the page instead.
    if (node) root.current.scrollTop = node.offsetTop - 20;
    else pendingJump.current = value;
    page.current = value;
    emit();
  };
  // Zoom about a point of the viewport (by default the line the page counter
  // reads from), keeping whatever is under it where it is.
  const zoomTo = (value, clientX, clientY) => {
    const next = clamp(value, MIN_ZOOM, MAX_ZOOM);
    if (next === zoomRef.current) return;
    const element = root.current, pages = element.firstElementChild;
    const rect = element.getBoundingClientRect();
    const x = clientX === undefined ? element.clientWidth / 2 : clientX - rect.left;
    const y = clientY === undefined ? element.clientHeight * .3 : clientY - rect.top;
    const position = element.scrollTop + y;
    let node = pages.firstElementChild;
    for (const candidate of pages.children) { if (candidate.offsetTop > position) break; node = candidate; }
    anchor.current = { node, x, y, across: (element.scrollLeft + x - pages.offsetLeft) / pages.offsetWidth, down: (position - node.offsetTop) / node.offsetHeight };
    pendingJump.current = null;
    zoomRef.current = next;
    setZoom(next);
    emit();
  };
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      pendingJump.current = page.current;
      viewport.current = entry.contentRect;
      setScale(window.devicePixelRatio || 1);
      setWidth(Math.max(120, Math.min(900, entry.contentRect.width - 48)));
    });
    observer.observe(root.current);
    const controller = {
      next: () => jump(page.current + 1), prev: () => jump(page.current - 1), goTo: jump,
      setZoom: value => zoomTo(value),
      fitToWindow: () => zoomTo(1),
      fitToScreen: () => {
        const node = root.current.querySelector(`[data-page="${page.current}"]`);
        const naturalHeight = node ? node.offsetHeight / zoomRef.current : root.current.clientHeight;
        anchor.current = null;
        pendingJump.current = page.current;
        zoomRef.current = Math.max(MIN_ZOOM, Math.min(1, (root.current.clientHeight - 40) / naturalHeight));
        root.current.scrollLeft = 0;
        setZoom(zoomRef.current);
        emit();
      },
    };
    apiRef.current = controller;
    emit();
    return () => { observer.disconnect(); if (apiRef.current === controller) apiRef.current = null; };
  }, [pdf]);
  useLayoutEffect(() => {
    if (!width) return;
    const element = root.current, pages = element.firstElementChild;
    if (anchor.current) {
      const { node, x, y, across, down } = anchor.current;
      anchor.current = null;
      element.scrollTop = node.offsetTop + down * node.offsetHeight - y;
      element.scrollLeft = pages.offsetLeft + across * pages.offsetWidth - x;
    } else if (pendingJump.current) { jump(pendingJump.current); pendingJump.current = null; }
  }, [width, zoom]);
  // Rasters follow once the size holds still; until then the existing ones
  // simply stretch. The first size is taken at once.
  useEffect(() => {
    if (!width) return;
    const update = () => { sharp.current = column; view.refresh(); };
    if (!sharp.current) { update(); return; }
    const timer = setTimeout(update, 140);
    return () => clearTimeout(timer);
  }, [column, view]);

  const frame = useRef(null);
  useEffect(() => () => cancelAnimationFrame(frame.current), []);
  const onScroll = () => {
    view.scheduleDetail();
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => {
      const position = root.current.scrollTop + root.current.clientHeight * .3;
      const pages = root.current.querySelectorAll('[data-page]');
      let current = 1;
      for (const node of pages) { if (node.offsetTop > position) break; current = Number(node.dataset.page); }
      if (current !== page.current) { page.current = current; emit(); }
    });
  };
  // Free zoom and pan: ctrl+wheel or a pinch zooms about the pointer, and
  // dragging with the mouse moves the document in any direction.
  useEffect(() => {
    const element = root.current;
    let drag = null;
    const onWheel = event => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientHeight : 1;
      const speed = Math.abs(event.deltaY) < 40 ? .01 : .0015;
      zoomTo(zoomRef.current * Math.exp(-event.deltaY * unit * speed), event.clientX, event.clientY);
    };
    const onDown = event => {
      if (event.pointerType !== 'mouse' || event.button > 1) return;
      // Leave the scrollbars to the browser.
      const rect = element.getBoundingClientRect();
      if (event.clientX - rect.left >= element.clientWidth || event.clientY - rect.top >= element.clientHeight) return;
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY, left: element.scrollLeft, top: element.scrollTop };
      element.setPointerCapture(event.pointerId);
      element.classList.add('is-panning');
      event.preventDefault();
    };
    const onMove = event => {
      if (drag?.id !== event.pointerId) return;
      element.scrollLeft = drag.left - (event.clientX - drag.x);
      element.scrollTop = drag.top - (event.clientY - drag.y);
    };
    const onUp = event => {
      if (drag?.id !== event.pointerId) return;
      drag = null;
      element.classList.remove('is-panning');
      if (element.hasPointerCapture(event.pointerId)) element.releasePointerCapture(event.pointerId);
    };
    // Keep Chromium's middle-click autoscroll from taking over the drag.
    const onMiddle = event => { if (event.button === 1) event.preventDefault(); };
    const events = [['wheel', onWheel, { passive: false }], ['pointerdown', onDown], ['pointermove', onMove], ['pointerup', onUp], ['pointercancel', onUp], ['lostpointercapture', onUp], ['mousedown', onMiddle]];
    for (const [type, handler, options] of events) element.addEventListener(type, handler, options);
    return () => { for (const [type, handler, options] of events) element.removeEventListener(type, handler, options); };
  }, [pdf]);

  return <div ref={root} className="scroll-view" onScroll={onScroll} tabIndex={-1} aria-label="PDF scroll view. Scroll to read; drag to pan; hold Ctrl and scroll, or pinch, to zoom.">
    <div className="scroll-pages" style={{ width: column / scale, '--column': column, '--scale': scale }}>
      {width > 0 && Array.from({ length: pdf.total }, (_, index) => <ScrollPage key={index} pdf={pdf} number={index + 1} view={view} />)}
    </div>
  </div>;
}
