import fs from 'node:fs';
import { PDFDocument } from 'pdf-lib';

const SCAN_WINDOW_BYTES = 128 * 1024;
const PDF_LIB_MAX_BYTES = 3 * 1024 * 1024; // Cap full AST parse on small VPS to protect CPU/RAM

/**
 * Scan raw PDF bytes (latin1) for /Pages /Count in either key order,
 * or count leaf /Type /Page dictionary entries as fallback.
 */
export function extractPdfPageCountFromText(text: string): { pagesTreeCount: number; leafPageCount: number } {
  let maxTreeCount = 0;

  // 1. Check any dictionary object containing /Type /Pages in either order with /Count
  const forwardMatches = text.matchAll(/\/Type\s*\/Pages(?![a-zA-Z])[\s\S]{0,400}?\/Count\s+(\d+)/g);
  for (const m of forwardMatches) {
    const n = parseInt(m[1], 10);
    if (!Number.isNaN(n) && n > maxTreeCount) maxTreeCount = n;
  }

  const reverseMatches = text.matchAll(/\/Count\s+(\d+)[\s\S]{0,400}?\/Type\s*\/Pages(?![a-zA-Z])/g);
  for (const m of reverseMatches) {
    const n = parseInt(m[1], 10);
    if (!Number.isNaN(n) && n > maxTreeCount) maxTreeCount = n;
  }

  // 2. Count leaf page dictionaries (/Type /Page but NOT /Type /Pages)
  const leafMatches = text.match(/\/Type\s*\/Page(?![a-zA-Z])/g);
  const leafPageCount = leafMatches ? leafMatches.length : 0;

  return { pagesTreeCount: maxTreeCount, leafPageCount };
}

/**
 * Count pages of a PDF stored on local disk with low RAM overhead.
 * Reads head 128 KB + tail 128 KB first; only invokes pdf-lib on <= 15 MB files if needed.
 */
export async function countPdfPagesFromFile(filePath: string, knownSize?: number): Promise<number> {
  let handle: fs.promises.FileHandle | null = null;
  try {
    const stat = await fs.promises.stat(filePath);
    const fileSize = knownSize || stat.size;
    if (fileSize <= 0) return 1;

    handle = await fs.promises.open(filePath, 'r');
    const headLen = Math.min(fileSize, SCAN_WINDOW_BYTES);
    const headBuf = Buffer.allocUnsafe(headLen);
    await handle.read(headBuf, 0, headLen, 0);

    const headStats = extractPdfPageCountFromText(headBuf.toString('latin1'));
    let bestTree = headStats.pagesTreeCount;
    let totalLeaves = headStats.leafPageCount;

    if (fileSize > headLen) {
      const tailLen = Math.min(fileSize - headLen, SCAN_WINDOW_BYTES);
      const tailOffset = Math.max(headLen, fileSize - tailLen);
      const tailBuf = Buffer.allocUnsafe(tailLen);
      await handle.read(tailBuf, 0, tailLen, tailOffset);

      const tailStats = extractPdfPageCountFromText(tailBuf.toString('latin1'));
      if (tailStats.pagesTreeCount > bestTree) bestTree = tailStats.pagesTreeCount;
      totalLeaves += tailStats.leafPageCount;
    }

    if (bestTree > 0) return bestTree;
    if (totalLeaves > 0 && fileSize > PDF_LIB_MAX_BYTES) return totalLeaves;

    if (fileSize <= PDF_LIB_MAX_BYTES) {
      const fullBuf = await fs.promises.readFile(filePath);
      const doc = await PDFDocument.load(fullBuf, { ignoreEncryption: true, updateMetadata: false });
      const count = doc.getPageCount();
      if (count > 0) return count;
    }

    if (totalLeaves > 0) return totalLeaves;
  } catch (_) {
    // Fall back cleanly to 1 if file is unreadable or non-standard
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
  return 1;
}
