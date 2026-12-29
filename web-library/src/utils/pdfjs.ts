import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';

// pdf.js is large, so it's loaded only when a PDF is first opened. Vite turns
// `new Worker(new URL(...))` into its own .js chunk (served with a JavaScript
// MIME type by any nginx, unlike .mjs).
type PdfJs = typeof import('pdfjs-dist');
let pdfjsPromise: Promise<PdfJs> | null = null;
export function loadPdfJs(): Promise<PdfJs> {
  if (!pdfjsPromise) {
    pdfjsPromise = import('pdfjs-dist').then((lib) => {
      lib.GlobalWorkerOptions.workerPort = new Worker(
        new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url),
        { type: 'module' },
      );
      return lib;
    });
  }
  return pdfjsPromise;
}

export interface OpenPdf {
  doc: PDFDocumentProxy;
  pages: PDFPageProxy[];
}

// pdf.js takes over `data`: the array is empty afterwards.
export async function openDocument(data: Uint8Array): Promise<OpenPdf> {
  const pdfjs = await loadPdfJs();
  const assets = `${import.meta.env.BASE_URL}pdfjs/`;
  const doc = await pdfjs.getDocument({
    data,
    cMapUrl: `${assets}cmaps/`,
    standardFontDataUrl: `${assets}standard_fonts/`,
    wasmUrl: `${assets}wasm/`,
    iccUrl: `${assets}iccs/`,
  }).promise;
  const pages = await Promise.all(
    Array.from({ length: doc.numPages }, (_, i) => doc.getPage(i + 1)),
  );
  return { doc, pages };
}
