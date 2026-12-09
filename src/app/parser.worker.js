// PDF.js's parser thread, with two adjustments for this reader.
export * from 'pdfjs-dist/build/pdf.worker.min.mjs';

if (typeof WorkerGlobalScope !== 'undefined') {
  // The parser assembles decoded images on scratch canvases, and finds the
  // largest canvas it may use by reading a pixel back from one. Left to the
  // browser those canvases live on the GPU, although pages are painted in
  // memory: each image is uploaded only to be read back, which waits on the GPU
  // process (longest while the app is starting) and rounds semi-transparent
  // images differently from the in-memory path. Kept in memory they cost
  // nothing extra, and the GPU is left to the page-turn animation.
  const getContext = OffscreenCanvas.prototype.getContext;
  OffscreenCanvas.prototype.getContext = function (type, options) {
    return getContext.call(this, type, type === '2d' ? { ...options, willReadFrequently: true } : options);
  };

  // A document that is closed while it is still loading makes the parser
  // abandon the load by throwing inside a promise that nothing awaits. That is
  // its ordinary way out, not an error to report.
  addEventListener('unhandledrejection', event => { if (event.reason?.message === 'Worker was terminated') event.preventDefault(); });
}
