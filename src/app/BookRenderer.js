import * as THREE from 'three';
import { animate } from 'animejs';
import { covers, detailRegion, MAX_ZOOM, MIN_ZOOM, pageRaster, PRELOAD_BYTES } from './raster.js';

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const TURN_MS = 850;
const CAMERA_DISTANCE = 5000;
const DETAIL_MARGIN = 128;
// What is on screen comes first, then a sharper whole page, then neighbours.
const VISIBLE = 0, REFINE = 1, PREPARE = 2;
// Neighbouring spreads to keep ready, nearest and travel direction first.
const LOOKAHEAD = [1, -1, 2, 3, -2];

// Where everything goes, in device pixels. Needs no GPU.
function measure(host, aspect, limit, entry) {
  const rect = host.getBoundingClientRect();
  const width = rect.width, height = rect.height;
  if (!width || !height) return null;
  const scale = window.devicePixelRatio || 1;
  // The observer reports the exact device-pixel box. It is only trusted
  // when it agrees with the scale factor (emulated scales do not reach it).
  const measured = entry?.devicePixelContentBoxSize?.[0];
  const box = measured && Math.abs(measured.inlineSize - width * scale) < 2 && Math.abs(measured.blockSize - height * scale) < 2 ? measured : null;
  const bufferWidth = clamp(Math.round(box ? box.inlineSize : width * scale), 1, limit);
  const bufferHeight = clamp(Math.round(box ? box.blockSize : height * scale), 1, limit);
  const single = width < 650;
  // Device pixels per CSS pixel; pointer input is the only thing in CSS pixels.
  const ratio = bufferHeight / height;
  // Reserve enough height for perspective expansion as the paper lifts.
  const distance = CAMERA_DISTANCE * ratio;
  const available = bufferHeight - 40 * ratio;
  const safeHeight = available * distance / (distance + aspect * available);
  const fit = Math.max(10 * ratio, Math.min(safeHeight, (bufferWidth - 60 * ratio) / (aspect * (single ? 1 : 2))));
  return { width, height, bufferWidth, bufferHeight, single, ratio, fit };
}

// A page's size on screen, in whole device pixels.
function displayOf(fit, zoom, aspect) {
  const height = Math.max(1, Math.round(fit * zoom));
  return { width: Math.max(1, Math.round(height * aspect)), height };
}

// Pages side by side: the cover alone, then pairs. Narrow windows show one.
function spreadsOf(total, single) {
  if (single) return Array.from({ length: total }, (_, i) => [null, i + 1]);
  const spreads = [[null, 1]];
  for (let page = 2; page <= total; page += 2) spreads.push([page, page + 1 <= total ? page + 1 : null]);
  return spreads;
}

// An actual flexible sheet: 64 columns follow an arc whose curvature relaxes
// at both ends of a turn. Front and back keep independent PDF textures.
//
// The scene is measured in device pixels. At rest every page is a whole number
// of pixels wide and tall, sits on whole pixels, and is textured with a raster
// of exactly that size, so the GPU shows the PDF's pixels unresampled.
export class BookRenderer {
  // Setting up the GPU occupies the main thread for a moment. Asking for the
  // first pages before that lets the engines decode them in the meantime; the
  // book then joins these same requests. Returns their AbortController.
  static request(host, document, page) {
    const early = new AbortController();
    const layout = measure(host, document.aspect, 16384);
    if (layout) {
      const display = displayOf(layout.fit, 1, document.aspect);
      const { width, height } = pageRaster(display.width, display.height, document.aspect, 16384);
      for (const number of spreadsOf(document.total, layout.single).find(spread => spread.includes(page)) || []) {
        if (number) document.acquire(number, { width, height }, early.signal, VISIBLE).then(lease => lease.release(), () => {});
      }
    }
    return early;
  }

  constructor(host, document, page, onChange, onError) {
    this.host = host;
    this.document = document;
    this.onChange = onChange;
    this.onError = onError;
    this.page = page;
    this.zoom = 1;
    this.pan = { x: 0, y: 0 };
    this.textures = new Map();
    this.pending = new Map();
    this.retired = new Set();
    this.needed = new Set();
    this.required = new Set();
    this.shown = null;
    this.queued = 0;
    this.streak = 0;
    this.preloadVersion = 0;
    this.version = 0;
    this.disposed = false;
    // Multisampling a display beyond 4K costs hundreds of MiB for edges that
    // are already too fine to see; everything else stays at native resolution.
    const screenPixels = screen.width * screen.height * (window.devicePixelRatio || 1) ** 2;
    this.renderer = new THREE.WebGLRenderer({ antialias: screenPixels <= 10e6, alpha: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(1);
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.maxTexture = this.renderer.capabilities.maxTextureSize;
    this.anisotropy = this.renderer.capabilities.getMaxAnisotropy();
    this.canvas = this.renderer.domElement;
    this.canvas.setAttribute('aria-label', 'PDF book. Drag a page to turn; drag empty space or use the middle mouse button to pan; scroll to zoom.');
    host.append(this.canvas);
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(30, 1, 1, 10000);
    this.group = new THREE.Group();
    this.scene.add(this.group);
    this.scene.add(new THREE.AmbientLight(0xffffff, 2.5));
    const light = new THREE.DirectionalLight(0xffffff, 1.2);
    light.position.set(-400, 600, 1000);
    this.scene.add(light);
    // Paper white stands in for a page whose raster is still on its way.
    this.blank = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
    this.blank.colorSpace = THREE.SRGBColorSpace;
    this.blank.needsUpdate = true;
    this.geometry = this.unflipped(new THREE.PlaneGeometry(1, 1));
    this.left = this.flatPage(-1);
    this.right = this.flatPage(1);
    this.sheetGeometry = new THREE.PlaneGeometry(1, 1, 64, 12);
    // Where each vertex sits on the sheet (0..1 across and up), used to bend it.
    this.sheetGrid = this.sheetGeometry.attributes.uv.clone();
    this.unflipped(this.sheetGeometry);
    // Matte paper only needs diffuse lighting. Avoid the physically based
    // material's global specular lookup texture and its per-renderer listeners.
    this.front = new THREE.Mesh(this.sheetGeometry, new THREE.MeshLambertMaterial({ side: THREE.FrontSide, map: this.blank }));
    this.back = new THREE.Mesh(this.sheetGeometry, new THREE.MeshLambertMaterial({ side: THREE.BackSide, map: this.blank }));
    this.front.frustumCulled = this.back.frustumCulled = false;
    this.front.renderOrder = this.back.renderOrder = 2;
    // Mirror the back's UV, so its text reads normally when the sheet lands.
    this.back.material.onBeforeCompile = shader => {
      shader.fragmentShader = shader.fragmentShader.replace('#include <map_fragment>', '#ifdef USE_MAP\n vec4 sampledDiffuseColor = texture2D(map, vec2(1.0 - vMapUv.x, vMapUv.y));\n diffuseColor *= sampledDiffuseColor;\n#endif');
    };
    this.group.add(this.front, this.back);
    this.front.visible = this.back.visible = false;
    this.onWheel = event => {
      event.preventDefault();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? host.clientHeight : 1;
      // A trackpad pinch arrives as small ctrl+wheel steps.
      const speed = event.ctrlKey && Math.abs(event.deltaY) < 40 ? .01 : .0015;
      this.setZoom(this.zoom * Math.exp(-event.deltaY * unit * speed), event.clientX, event.clientY);
    };
    this.onDown = event => this.pointerDown(event);
    this.onMove = event => this.pointerMove(event);
    this.onUp = event => this.pointerUp(event);
    this.onContext = event => event.preventDefault();
    // Keep Chromium's middle-click autoscroll from stealing the pointer mid-pan.
    this.onMiddleDown = event => { if (event.button === 1) event.preventDefault(); };
    this.onLost = event => { if (this.drag?.id === event.pointerId) this.pointerUp(event, true); };
    this.onContextLost = event => { event.preventDefault(); if (!this.disposed) this.onError(new Error('3D rendering stopped. Switched to scroll view.')); };
    this.canvas.addEventListener('webglcontextlost', this.onContextLost);
    host.addEventListener('wheel', this.onWheel, { passive: false });
    host.addEventListener('pointerdown', this.onDown);
    host.addEventListener('pointermove', this.onMove);
    host.addEventListener('pointerup', this.onUp);
    host.addEventListener('pointercancel', this.onLost);
    host.addEventListener('lostpointercapture', this.onLost);
    host.addEventListener('contextmenu', this.onContext);
    host.addEventListener('mousedown', this.onMiddleDown);
    this.warmUp();
    this.observer = new ResizeObserver(entries => this.resize(entries[0]));
    // The exact number of device pixels the canvas covers, which CSS pixels
    // times the scale factor only approximates at 125% or 150% scaling.
    try { this.observer.observe(host, { box: 'device-pixel-content-box' }); } catch { this.observer.observe(host); }
    this.resize();
  }

  // Rasters are uploaded as they are, top row first, which skips a per-upload
  // flip of every pixel. The texture coordinates are flipped once instead.
  unflipped(geometry) {
    const uv = geometry.attributes.uv;
    for (let i = 0; i < uv.count; i++) uv.setY(i, 1 - uv.getY(i));
    return geometry;
  }

  flatPage(side) {
    const mesh = new THREE.Mesh(this.geometry, new THREE.MeshBasicMaterial({ color: 0xffffff, map: this.blank }));
    mesh.visible = false;
    // The sharp part of a page that is magnified beyond its whole-page raster.
    const detail = new THREE.Mesh(this.geometry, new THREE.MeshBasicMaterial({ color: 0xffffff, map: this.blank, depthTest: false, depthWrite: false }));
    detail.visible = false;
    detail.renderOrder = 1;
    mesh.userData = { side, page: null, detail: { mesh: detail, page: null, texture: null, region: null, cell: null, controller: null } };
    this.group.add(mesh, detail);
    return mesh;
  }

  // Build both page programs and their GPU pipelines now, so the first page
  // turn does not stall on shader compilation.
  warmUp() {
    const meshes = [this.left, this.right, this.left.userData.detail.mesh, this.right.userData.detail.mesh, this.front, this.back];
    for (const mesh of meshes) mesh.visible = true;
    this.group.scale.setScalar(0);
    this.renderer.setSize(1, 1, false);
    this.renderer.render(this.scene, this.camera);
    for (const mesh of meshes) mesh.visible = false;
  }

  spreads() {
    if (this.spreadCache?.single !== this.single) this.spreadCache = { single: this.single, pages: spreadsOf(this.document.total, this.single) };
    return this.spreadCache.pages;
  }

  resize(entry) {
    if (this.disposed) return;
    const layout = measure(this.host, this.document.aspect, this.maxTexture, entry);
    if (!layout) return;
    if (this.turn || layout.single !== this.single) this.cancelTurn();
    Object.assign(this, layout);
    this.renderer.setSize(this.bufferWidth, this.bufferHeight, false);
    // One world unit is one device pixel on the page plane. The camera keeps
    // its distance in CSS pixels, so the paper lifts the same at any scale.
    const distance = CAMERA_DISTANCE * this.ratio;
    this.camera.position.z = distance;
    this.camera.near = this.ratio;
    this.camera.far = distance * 2;
    this.camera.aspect = this.bufferWidth / this.bufferHeight;
    this.camera.fov = 2 * Math.atan(this.bufferHeight / (2 * distance)) * 180 / Math.PI;
    this.camera.updateProjectionMatrix();
    this.showPage(this.page);
  }

  get display() { return displayOf(this.fit, this.zoom, this.document.aspect); }

  // The whole-page raster for that size: identical until a page is magnified
  // past the whole-page limit, after which the detail layer supplies the rest.
  // A turn keeps the size it started with.
  get target() {
    if (this.turn) return this.turn.raster;
    const { width, height } = this.display;
    const raster = pageRaster(width, height, this.document.aspect, this.maxTexture);
    raster.key = `${raster.width}x${raster.height}`;
    return raster;
  }

  setNeeded(pages, anchor = this.index) {
    this.required = new Set(pages.filter(Boolean));
    this.needed = new Set(this.required);
    const { width, height } = this.target;
    const bytes = width * height * 4 * 4 / 3;
    let available = PRELOAD_BYTES;
    const direction = this.travel || 1;
    // Keep the surrounding spreads within a byte budget for pages outside the
    // visible/turning set. High zoom automatically reduces the lookahead.
    preload: for (const offset of LOOKAHEAD) {
      for (const page of this.spreads()[anchor + offset * direction] || []) {
        if (!page || this.needed.has(page)) continue;
        if (bytes > available) break preload;
        available -= bytes;
        this.needed.add(page);
      }
    }
    this.prune();
  }

  // Drop work and textures nothing needs. Pages still on screen keep theirs
  // until their replacements arrive.
  prune() {
    const key = this.target.key;
    const visible = new Set([...(this.shown || []), ...(this.turn ? [...this.turn.sheet, ...this.turn.flat] : [])]);
    for (const [page, pending] of this.pending) {
      if (!this.needed.has(page) || pending.key !== key) { this.pending.delete(page); pending.controller.abort(); }
    }
    for (const [page, texture] of this.textures) {
      if (!this.needed.has(page) && !visible.has(page)) { this.textures.delete(page); this.retired.add(texture); }
    }
    this.releaseRetired();
  }

  // A single turn animates undisturbed: the spreads beyond it are already
  // loaded, so further preparation waits until the sheet lands. Chained turns
  // keep preparing, because they are about to need those pages.
  preload() {
    if (this.turn && !this.streak && !this.queued) { this.host.dataset.preload = 'false'; return; }
    const jobs = [...this.needed].filter(page => !this.required.has(page)).map(page => this.ensure(page, PREPARE).catch(() => null));
    const version = ++this.preloadVersion;
    this.host.dataset.preload = String(jobs.length > 0);
    // A speculative failure is retried when that page is requested.
    if (jobs.length) Promise.all(jobs).then(() => { if (!this.disposed && version === this.preloadVersion) this.host.dataset.preload = 'false'; });
  }

  getCacheStats() {
    const textures = [...this.textures.entries()];
    return { textures: textures.length, preloadLimit: PRELOAD_BYTES,
      preloadBytes: textures.filter(([page]) => !this.required.has(page)).reduce((sum, [, texture]) => sum + texture.userData.bytes, 0) };
  }

  releaseRetired() {
    const inUse = new Set([this.left, this.right, this.front, this.back].filter(mesh => mesh.visible).map(mesh => mesh.material.map));
    for (const texture of this.retired) {
      if (!inUse.has(texture)) { texture.dispose(); this.retired.delete(texture); }
    }
  }

  // Hand a finished raster to the GPU; its canvas is released straight away,
  // so the only copy of a page on display is the one on the graphics card.
  upload(lease, mipmaps) {
    const texture = new THREE.CanvasTexture(lease.canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.flipY = false;
    // Mipmaps and anisotropic filtering keep text clean while the sheet is
    // seen at an angle; a flat page samples the full-size level unchanged.
    texture.generateMipmaps = mipmaps;
    texture.minFilter = mipmaps ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
    texture.anisotropy = mipmaps ? this.anisotropy : 1;
    texture.userData = { bytes: lease.canvas.width * lease.canvas.height * 4 * (mipmaps ? 4 / 3 : 1) };
    try { this.renderer.initTexture(texture); }
    finally { texture.image = null; lease.release(true); }
    return texture;
  }

  // The texture for a page at the current raster size, rendering it if needed.
  ensure(page, priority = VISIBLE) {
    if (!page) return Promise.resolve(null);
    const { width, height, key } = this.target;
    const existing = this.textures.get(page);
    if (existing?.userData.key === key) return Promise.resolve(existing);
    const waiting = this.pending.get(page);
    if (waiting?.key === key) {
      if (priority < waiting.priority) { waiting.priority = priority; this.document.promote(page, { width, height }, priority); }
      return waiting.promise;
    }
    waiting?.controller.abort();
    const controller = new AbortController();
    const entry = { key, priority, controller };
    entry.promise = this.document.acquire(page, { width, height }, controller.signal, priority).then(lease => {
      if (this.disposed || this.pending.get(page) !== entry) { lease.release(); return null; }
      this.pending.delete(page);
      const texture = this.upload(lease, true);
      texture.userData.key = key;
      const previous = this.textures.get(page);
      if (previous) this.retired.add(previous);
      this.textures.set(page, texture);
      this.apply();
      return texture;
    }, error => {
      if (this.pending.get(page) === entry) this.pending.delete(page);
      if (error.name !== 'AbortError') throw error;
      return null;
    });
    this.pending.set(page, entry);
    return entry.promise;
  }

  want(page, priority = VISIBLE) { this.ensure(page, priority).catch(error => { if (!this.disposed) this.onError(error); }); }

  async showPage(page) {
    const version = ++this.version;
    const spreads = this.spreads();
    this.index = Math.max(0, spreads.findIndex(spread => spread.includes(page)));
    this.current = spreads[this.index];
    this.page = this.current[0] || this.current[1];
    this.emit();
    this.host.dataset.busy = 'true';
    this.setNeeded(this.current);
    try {
      await Promise.all(this.current.map(number => this.ensure(number, VISIBLE)));
      if (this.disposed || version !== this.version) return;
      this.shown = this.current;
      this.host.dataset.busy = 'false';
      this.prune();
      this.apply();
      this.emit();
      this.preload();
      this.updateDetail();
    } catch (error) { if (!this.disposed && version === this.version) this.onError(error); }
  }

  // Put the textures that exist right now onto the meshes that show them.
  apply() {
    const turn = this.turn;
    const [left, right] = turn ? turn.flat : this.shown || [null, null];
    for (const [mesh, page] of [[this.left, left], [this.right, right]]) {
      mesh.visible = Boolean(page);
      mesh.userData.page = page;
      mesh.material.map = this.textures.get(page) || this.blank;
    }
    this.front.visible = this.back.visible = Boolean(turn);
    this.front.material.map = turn && this.textures.get(turn.sheet[0]) || this.blank;
    this.back.material.map = turn && this.textures.get(turn.sheet[1]) || this.blank;
    this.releaseRetired();
    this.updateTransform();
  }

  updateTransform() {
    if (!this.fit) return;
    const { width, height } = this.display;
    const aspect = this.pageAspect = width / height;
    // Center an isolated cover/back cover in the viewport.
    const centerFor = pages => !pages?.[0] ? -width / 2 : !pages?.[1] ? width / 2 : 0;
    const center = this.single ? 0 : this.turn
      ? centerFor(this.current) * (1 - this.turn.progress) + centerFor(this.turn.target) * this.turn.progress
      : centerFor(this.shown || this.current);
    let x = this.pan.x * this.ratio + center, y = this.pan.y * this.ratio;
    if (!this.turn) {
      // At rest the page edges land on whole device pixels.
      const snapX = value => Math.round(value + this.bufferWidth / 2) - this.bufferWidth / 2;
      const snapY = value => Math.round(value + this.bufferHeight / 2) - this.bufferHeight / 2;
      x = this.single ? snapX(x - width / 2) + width / 2 : snapX(x);
      y = snapY(y + height / 2) - height / 2;
    }
    this.group.scale.setScalar(height);
    this.group.position.set(x, y, 0);
    for (const mesh of [this.left, this.right]) {
      const { side, detail } = mesh.userData;
      const edge = this.single ? -aspect / 2 : side < 0 ? -aspect : 0;
      mesh.scale.set(aspect, 1, 1);
      mesh.position.set(edge + aspect / 2, 0, 0);
      // A detail raster covers a region of the page it was rendered for. It
      // stays in place, merely scaled, while a newer one is on its way.
      detail.mesh.visible = !this.turn && mesh.visible && Boolean(detail.texture) && detail.page === mesh.userData.page;
      if (!detail.mesh.visible) continue;
      const { region, cell } = detail;
      detail.mesh.scale.set(region.width / cell.width * aspect, region.height / cell.height, 1);
      detail.mesh.position.set(edge + (region.x + region.width / 2) / cell.width * aspect, .5 - (region.y + region.height / 2) / cell.height, 0);
    }
    this.draw();
  }

  draw() {
    if (this.disposed) return;
    this.renderer.render(this.scene, this.camera);
    this.host.dataset.pan = `${Math.round(this.pan.x)},${Math.round(this.pan.y)}`;
  }

  // Magnified past the whole-page raster, render just the part of each page
  // that is on screen at the exact device resolution and lay it over the page.
  updateDetail() {
    if (this.disposed || this.turn || !this.shown) return;
    const display = this.display, full = this.target.full;
    for (const mesh of [this.left, this.right]) {
      const { side, detail } = mesh.userData;
      const page = mesh.visible ? mesh.userData.page : null;
      const left = this.bufferWidth / 2 + this.group.position.x + (this.single ? -display.width / 2 : side < 0 ? -display.width : 0);
      const top = this.bufferHeight / 2 - this.group.position.y - display.height / 2;
      const visible = [-left, -top, this.bufferWidth - left, this.bufferHeight - top];
      const region = page && !full ? detailRegion(visible, display, Math.round(DETAIL_MARGIN * this.ratio), this.bufferWidth * this.bufferHeight) : null;
      if (!region) { this.clearDetail(detail); continue; }
      const current = detail.pendingFor || (detail.texture && detail);
      if (current && current.page === page && current.cell.width === display.width && current.cell.height === display.height && covers(current.region, visible, display)) continue;
      detail.controller?.abort();
      const controller = detail.controller = new AbortController();
      detail.pendingFor = { page, region, cell: display };
      this.host.dataset.detail = 'pending';
      this.document.acquire(page, { width: display.width, height: display.height, region }, controller.signal, VISIBLE).then(lease => {
        if (this.disposed || detail.controller !== controller) { lease.release(true); return; }
        detail.controller = detail.pendingFor = null;
        const texture = this.upload(lease, false);
        detail.texture?.dispose();
        Object.assign(detail, { texture, page, region, cell: display });
        detail.mesh.material.map = texture;
        this.updateTransform();
        this.settleDetail();
      }).catch(() => { if (detail.controller === controller) { detail.controller = detail.pendingFor = null; this.settleDetail(); } });
    }
    this.settleDetail();
  }

  settleDetail() {
    if (this.disposed) return;
    const details = [this.left.userData.detail, this.right.userData.detail];
    this.host.dataset.detail = details.some(detail => detail.controller) ? 'pending' : details.some(detail => detail.texture) ? 'sharp' : 'none';
  }

  clearDetail(detail) {
    detail.controller?.abort();
    detail.texture?.dispose();
    detail.mesh.material.map = this.blank;
    detail.mesh.visible = false;
    Object.assign(detail, { texture: null, page: null, region: null, cell: null, controller: null, pendingFor: null });
  }

  emit() {
    if (!this.disposed) this.onChange({ page: this.page, total: this.document.total, zoom: this.zoom, atStart: this.index === 0, atEnd: this.index === this.spreads().length - 1 });
  }

  setZoom(value, clientX, clientY) {
    const next = clamp(value, MIN_ZOOM, MAX_ZOOM);
    const rect = this.host.getBoundingClientRect();
    const x = clientX === undefined ? 0 : clientX - rect.left - this.width / 2;
    const y = clientY === undefined ? 0 : this.height / 2 - (clientY - rect.top);
    const ratio = next / this.zoom;
    this.pan.x = x - (x - this.pan.x) * ratio;
    this.pan.y = y - (y - this.pan.y) * ratio;
    this.zoom = next;
    this.updateTransform();
    this.emit();
    this.refreshResolution();
  }

  // Existing textures follow a zoom or pan at once; sharper ones replace them
  // as soon as the view holds still, and at intervals during a long gesture.
  refreshResolution(delay = 100) {
    clearTimeout(this.resolutionTimer);
    const now = performance.now();
    this.resolutionSince ??= now;
    this.resolutionTimer = setTimeout(() => {
      this.resolutionSince = null;
      if (this.disposed || this.turn) return;
      // Past the whole-page limit the detail layer is what makes the view
      // sharp. It is asked for first, so it gets the engines that still hold
      // these pages decoded; the larger whole page follows.
      this.updateDetail();
      if (this.host.dataset.busy === 'true') return;
      const { key, full } = this.target;
      if (!this.current.some(page => page && this.textures.get(page)?.userData.key !== key)) return;
      this.setNeeded(this.current);
      for (const page of this.required) this.want(page, full ? VISIBLE : REFINE);
      this.preload();
    }, Math.max(0, Math.min(delay, this.resolutionSince + 220 - now)));
  }

  fitToWindow() { this.pan = { x: 0, y: 0 }; this.zoom = 1; this.updateTransform(); this.emit(); this.refreshResolution(); }
  fitToScreen() { this.fitToWindow(); }
  goTo(page) { if (!Number.isFinite(page)) return; this.cancelTurn(); this.showPage(clamp(Math.round(page), 1, this.document.total)); }
  next() { this.requestTurn(1); }
  prev() { this.requestTurn(-1); }

  // A button, key or click asked for a turn. It always does something at once:
  // start a turn, hurry the one in flight, or go straight to a loading spread.
  requestTurn(direction) {
    if (this.disposed) return;
    const turn = this.turn;
    if (!turn) {
      if (this.host.dataset.busy === 'true') {
        const target = this.spreads()[this.index + direction];
        if (target) { this.travel = direction; this.showPage(target[0] || target[1]); }
        return;
      }
      this.streak = 0;
      this.startTurn(direction);
      return;
    }
    if (this.drag || turn.completing === undefined) return;
    if (direction !== turn.direction) {
      // Changing one's mind: forget the queued turn, or bring this sheet back.
      if (this.queued) this.queued = 0;
      else if (turn.completing) this.finishTurn(false, this.quick());
      return;
    }
    if (turn.completing && this.spreads()[this.index + 2 * direction]) { this.queued = direction; this.preload(); }
    this.finishTurn(true, this.quick());
  }

  // Milliseconds for a whole turn while turns are being chained; it shortens
  // the longer a key is held.
  quick() { return Math.max(120, 300 - 45 * this.streak); }

  turnPages(direction, current, target) {
    if (this.single) return direction === 1 ? { sheet: [current[1], target[1]], flat: [null, target[1]] } : { sheet: [target[1], current[1]], flat: [null, target[1]] };
    return direction === 1 ? { sheet: [current[1], target[0]], flat: [current[0], target[1]] } : { sheet: [target[1], current[0]], flat: [target[0], current[1]] };
  }

  // The sheet moves on the frame the turn is asked for. Pages that are not
  // decoded yet start as blank paper and fill in as soon as they arrive.
  startTurn(direction, interactive = false, duration) {
    if (this.turn || this.disposed || this.host.dataset.busy === 'true') return false;
    const target = this.spreads()[this.index + direction];
    if (!target) return false;
    const raster = this.target;
    const turn = { direction, progress: 0, target, raster, ...this.turnPages(direction, this.current, target) };
    this.turn = turn;
    this.travel = direction;
    clearTimeout(this.resolutionTimer);
    this.setNeeded([...turn.sheet, ...turn.flat], this.index + direction);
    for (const page of this.required) this.want(page);
    this.preload();
    this.apply();
    this.bend(0);
    if (!interactive) this.finishTurn(true, duration);
    return true;
  }

  bend(progress) {
    if (!this.turn) return;
    this.turn.progress = progress;
    // Both directions use the same physical sheet, traversed in reverse.
    const p = this.turn.direction === 1 ? progress : 1 - progress;
    const angle = Math.PI * p;
    const curl = Math.sin(Math.PI * p) * 1.65;
    const width = this.pageAspect;
    const positions = this.sheetGeometry.attributes.position;
    const uv = this.sheetGrid;
    for (let i = 0; i < positions.count; i++) {
      const u = uv.getX(i), v = uv.getY(i);
      // Integrate the changing tangent along the paper's width. Arc length
      // stays constant, so the sheet bends without stretching its text.
      const base = angle - curl * .55;
      const a = base + curl * u;
      const x = curl < .0001 ? u * width * Math.cos(angle) : width * (Math.sin(a) - Math.sin(base)) / curl;
      const z = curl < .0001 ? u * width * Math.sin(angle) : width * (Math.cos(base) - Math.cos(a)) / curl;
      const corner = Math.sin(Math.PI * p) * Math.pow(u, 2) * (v - .5) * .065;
      const offset = this.single ? (this.turn.direction === 1 ? -width / 2 : width / 2) : 0;
      positions.setXYZ(i, x + offset, v - .5, Math.max(0, z) + corner + .003);
    }
    positions.needsUpdate = true;
    this.sheetGeometry.computeVertexNormals();
    this.host.dataset.turn = progress.toFixed(3);
    this.updateTransform();
  }

  // Animate the sheet to its landing (or back). A duration means the turn is
  // being hurried along: it is the time a whole turn would take.
  finishTurn(complete, duration) {
    const turn = this.turn;
    if (!turn) return;
    turn.completing = complete;
    this.animation?.pause();
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const distance = Math.abs((complete ? 1 : 0) - turn.progress);
    this.animation = animate(turn, {
      progress: complete ? 1 : 0,
      duration: reduced ? 0 : duration ? Math.max(50, duration * distance) : Math.max(180, TURN_MS * distance),
      ease: duration ? 'outSine' : 'inOutSine',
      onUpdate: () => this.bend(turn.progress),
      onComplete: () => { if (!this.disposed && this.turn === turn) this.land(turn, complete); },
    });
  }

  land(turn, complete) {
    this.turn = null;
    delete this.host.dataset.turn;
    if (complete) {
      this.index += turn.direction;
      this.current = turn.target;
      this.page = this.current[0] || this.current[1];
      this.shown = this.current;
    }
    const direction = complete ? this.queued : 0;
    this.queued = 0;
    if (direction && this.spreads()[this.index + direction]) {
      // Another turn is waiting: carry straight on, a little faster each time.
      this.streak++;
      this.emit();
      if (this.startTurn(direction, false, this.quick())) return;
    }
    this.streak = 0;
    this.showPage(this.page);
  }

  cancelTurn() {
    this.animation?.pause();
    const turning = Boolean(this.turn);
    this.turn = null;
    this.drag = null;
    this.queued = 0;
    delete this.host.dataset.turn;
    this.host.classList.remove('is-panning');
    // Put the resting spread back on the flat pages.
    if (turning && !this.disposed) this.apply();
  }

  hitTest(event) {
    const rect = this.host.getBoundingClientRect();
    const height = this.display.height;
    const x = ((event.clientX - rect.left) * this.ratio - this.bufferWidth / 2 - this.group.position.x) / height;
    const y = (this.bufferHeight / 2 - (event.clientY - rect.top) * this.ratio - this.group.position.y) / height;
    const w = this.pageAspect;
    const onPage = Math.abs(y) <= .5 && (this.single
      ? this.right.visible && Math.abs(x) <= w / 2
      : (this.left.visible && x >= -w && x < 0) || (this.right.visible && x >= 0 && x <= w));
    const direction = x > 0 ? 1 : -1;
    const canTurn = Boolean(this.spreads()[this.index + direction]);
    return { onPage, direction, canTurn };
  }

  pointerDown(event) {
    if (event.button > 1) return;
    if (this.turn) {
      // A click on the paper while it turns asks for the next turn as well.
      if (event.button === 0 && !this.drag) { const { onPage, direction } = this.hitTest(event); if (onPage) this.requestTurn(direction); }
      return;
    }
    this.host.focus();
    const { onPage, direction, canTurn } = this.hitTest(event);
    // Left-click is exclusively for turning on paper, including at boundaries
    // and with modifier keys. Only empty space can start a left-button pan.
    if (event.button === 0 && onPage && !canTurn) return;
    const mode = event.button === 0 && onPage ? 'turn' : 'pan';
    this.host.style.cursor = '';
    this.drag = { id: event.pointerId, x: event.clientX, y: event.clientY, pan: { ...this.pan }, mode, direction, moved: false };
    this.host.setPointerCapture(event.pointerId);
    if (mode === 'turn') this.startTurn(direction, true);
    else this.host.classList.add('is-panning');
    event.preventDefault();
  }

  pointerMove(event) {
    const drag = this.drag;
    if (!drag) {
      if (!this.turn) {
        const { onPage, canTurn } = this.hitTest(event);
        this.host.style.cursor = onPage ? (canTurn ? 'pointer' : 'default') : 'grab';
      }
      return;
    }
    if (drag.id !== event.pointerId) return;
    const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
    if (drag.mode === 'pan') {
      this.pan = { x: drag.pan.x + dx, y: drag.pan.y - dy };
      this.updateTransform();
      this.refreshResolution(70);
    } else if (this.turn) {
      this.bend(clamp(-dx * drag.direction * this.ratio / (this.display.width * 1.6), 0, 1));
    }
  }

  pointerUp(event, cancelled = false) {
    const drag = this.drag;
    if (!drag || event.pointerId !== drag.id) return;
    this.drag = null;
    this.host.classList.remove('is-panning');
    if (this.host.hasPointerCapture(event.pointerId)) this.host.releasePointerCapture(event.pointerId);
    if (drag.mode !== 'turn') return;
    if (this.turn) this.finishTurn(!cancelled && (!drag.moved || this.turn.progress > .32));
    // The spread was still loading when the page was clicked: go there directly.
    else if (!cancelled && !drag.moved) this.requestTurn(drag.direction);
  }

  destroy() {
    this.disposed = true;
    this.preloadVersion++;
    clearTimeout(this.resolutionTimer);
    this.cancelTurn();
    this.observer.disconnect();
    for (const [event, handler] of [['wheel', this.onWheel], ['pointerdown', this.onDown], ['pointermove', this.onMove], ['pointerup', this.onUp], ['pointercancel', this.onLost], ['lostpointercapture', this.onLost], ['contextmenu', this.onContext], ['mousedown', this.onMiddleDown]]) this.host.removeEventListener(event, handler);
    this.pending.forEach(pending => pending.controller.abort());
    this.pending.clear();
    for (const mesh of [this.left, this.right]) { this.clearDetail(mesh.userData.detail); mesh.userData.detail.mesh.material.dispose(); }
    this.textures.forEach(texture => texture.dispose());
    this.retired.forEach(texture => texture.dispose());
    this.textures.clear();
    this.retired.clear();
    this.blank.dispose();
    this.geometry.dispose();
    this.sheetGeometry.dispose();
    [this.left, this.right, this.front, this.back].forEach(mesh => mesh.material.dispose());
    this.renderer.dispose();
    this.canvas.removeEventListener('webglcontextlost', this.onContextLost);
    this.renderer.forceContextLoss();
    this.canvas.width = this.canvas.height = 1;
    this.canvas.remove();
  }
}
