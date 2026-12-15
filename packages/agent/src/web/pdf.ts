/** Text extracted from a PDF. */
export type PdfText = { title?: string; text: string; totalPages: number; pagesRead: number };

/** Extracts text from PDF bytes (untrusted input). */
export type PdfExtractor = (bytes: Uint8Array, opts: { maxPages: number }) => Promise<PdfText>;

/**
 * {@link PdfExtractor} on `unpdf` (PDF.js serverless build). Loaded lazily so
 * the daemon does not pay for PDF.js until the first PDF.
 */
export const unpdfExtractor: PdfExtractor = async (bytes, opts) => {
  const { getDocumentProxy, extractText, getMeta } = await import('unpdf');
  // PDF.js may detach the buffer it is given; pass a copy.
  const doc = await getDocumentProxy(new Uint8Array(bytes), {
    stopAtErrors: false,
  });
  try {
    const pages = Array.from({ length: Math.min(doc.numPages, opts.maxPages) }, (_, i) => i + 1);
    const { totalPages, text } = await extractText(doc, { pages, mergePages: false });
    let title: string | undefined;
    try {
      const meta = await getMeta(doc);
      const t = meta.info.Title;
      if (typeof t === 'string' && t.trim() !== '') title = t.trim();
    } catch {
      // metadata is optional
    }
    return {
      ...(title !== undefined ? { title } : {}),
      text: text
        .map((p) => p.trim())
        .filter((p) => p !== '')
        .join('\n\n'),
      totalPages,
      pagesRead: pages.length,
    };
  } finally {
    await doc.loadingTask.destroy();
  }
};
