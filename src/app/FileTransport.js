import { PDFDataRangeTransport } from 'pdfjs-dist';

// Large enough that opening a document takes a handful of reads, small enough
// that a page of a multi-gigabyte scan never pulls in more than it needs.
export const FILE_CHUNK_SIZE = 256 * 1024;

// Let PDF.js request slices of the local file instead of materializing a
// whole-file ArrayBuffer before opening. Every engine reads through its own
// transport; the file itself is owned (and closed) by whoever opened it.
export class FileTransport extends PDFDataRangeTransport {
  constructor(file, onError) {
    super(file.size, null, true, file.name);
    this.file = file;
    this.onError = onError;
    this.pending = 0;
    this.bytesRead = 0;
    this.touched = 0;
    this.aborted = false;
  }

  requestDataRange(begin, end) {
    if (this.aborted) return;
    const fail = error => {
      if (this.aborted) return;
      const onError = this.onError;
      this.abort();
      onError(error);
    };
    let read;
    try {
      read = this.file.readRange ? this.file.readRange(begin, end) : this.file.slice(begin, end).arrayBuffer().then(buffer => new Uint8Array(buffer));
    } catch (error) { fail(error); return; }
    this.pending++;
    this.touched = performance.now();
    read.then(data => {
      this.pending--;
      this.touched = performance.now();
      if (this.aborted) return;
      if (data.byteLength !== end - begin) { fail(new Error('The PDF file could not be read completely.')); return; }
      this.bytesRead += data.byteLength;
      try { this.onDataRange(begin, data); } catch (error) { fail(error); }
    }, error => { this.pending--; this.touched = performance.now(); fail(error || new Error('The PDF file could not be read.')); });
  }

  abort() {
    this.aborted = true;
    this.file = this.onError = null;
  }
}
