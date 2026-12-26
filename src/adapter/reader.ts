/**
 * Reader adapter — the ONLY module allowed to touch Zotero reader private
 * internals (`_internalReader`, `_primaryView`, pdf.js). Everything here may
 * break between Zotero releases. Error contract (degrade + log): expected
 * absences (API missing, page not rendered) are detected by explicit
 * presence checks and return null quietly so callers degrade per the specs;
 * genuine throws are logged via logError and then degrade — never silenced.
 *
 * Access paths verified on Zotero 10.0.8 (spike S3, 2026-11-15 — see
 * openspec/changes/add-context-ferry/design.md).
 */
import { rotateImage, scaleImage } from "../core/image";
import { buildLayout, type DocumentLayout } from "../core/sdt-layout";
import { sdtSentenceRanges, type SDTStructure } from "../core/sdt-sentences";
import { logError } from "../utils/log";
import { focusedMainWindow } from "../utils/windows";

declare const Components: any;

/** A PDF-unit rect [x0, y0, x1, y1] (origin bottom-left). */
type PdfRect = [number, number, number, number];

/** A sentence mapped onto page geometry; spans >1 page at part/page breaks. */
export interface ReaderSentence {
  text: string;
  pages: { pageIndex: number; rects: PdfRect[] }[];
}

type ReaderInstance = _ZoteroTypes.ReaderInstance;

/** The reader's content-side Reader object (zotero/reader `Reader`). */
function getInternalReader(reader: ReaderInstance): any | null {
  return (reader as any)._internalReader ?? null;
}

function getView(reader: ReaderInstance): any | null {
  return getInternalReader(reader)?._primaryView ?? null;
}

/**
 * Resolves once the reader's primary view is fully initialized: pdf document
 * loaded, page count known, initial navigation done. The view resolves
 * `initializedPromise` at the end of its `_init()`, and Zotero core itself
 * awaits this same promise (so it breaking would break Zotero first).
 * Returns false when the chain is absent (version churn) — callers degrade
 * to on-activation warming.
 *
 * NEVER await `_internalReader.initializedPromise` instead: that promise is
 * created but never resolved (zotero/reader#171), so awaiting it hangs
 * forever.
 */
export async function waitForViewInitialized(
  reader: ReaderInstance,
): Promise<boolean> {
  try {
    await reader._initPromise;
    const initialized: unknown = getView(reader)?.initializedPromise;
    if (
      typeof (initialized as { then?: unknown } | undefined)?.then !==
      "function"
    ) {
      return false;
    }
    await initialized;
    return true;
  } catch (e) {
    logError("waitForViewInitialized", e);
    return false;
  }
}

/** Readers whose SDT load completed without a usable document. */
const sdtUnavailable = new WeakSet<object>();
/** Readers whose SDT loaded, but gave no sentences on the page. Its blocks
 * can still locate grabs (see getLayout). */
const sentencesUnavailable = new WeakSet<object>();

/** Whether the reader's Reader has the SDT loader (Zotero version churn). */
const hasSDTLoader = (reader: ReaderInstance) =>
  typeof getInternalReader(reader)?._loadSDT === "function";

/**
 * Whether sentence segments are *permanently* unavailable for this reader:
 * its Reader lacks the SDT loader (Zotero version churn), or an SDT load
 * already completed without usable sentences (password-protected or failed
 * extraction, or a document with no text). `_loadSDT()` only resolves after
 * pack generation finishes, so such a result is final for the reader's
 * lifetime — retrying would just re-run extraction (reopen to retry). A
 * missing view is NOT unavailability — the view appears shortly after
 * Reader.open resolves, so callers must treat that as transient and retry.
 */
export function segmentsUnavailable(reader: ReaderInstance): boolean {
  if (!getView(reader)) return false;
  return (
    !hasSDTLoader(reader) ||
    sdtUnavailable.has(reader) ||
    sentencesUnavailable.has(reader)
  );
}

function addRects(
  byPage: Map<number, PdfRect[]>,
  pageIndex: unknown,
  rects: unknown,
): void {
  if (!Number.isInteger(pageIndex) || !Array.isArray(rects)) return;
  let list = byPage.get(pageIndex as number);
  if (!list) {
    list = [];
    byPage.set(pageIndex as number, list);
  }
  for (const r of rects as PdfRect[]) list.push([r[0], r[1], r[2], r[3]]);
}

/**
 * Zotero's Structured Document Text through the reader's own load
 * (`_loadSDT()` → {structure, mapper}, the layer Read Aloud and Reading Mode
 * use). Null when the view is not up yet (transient), or when the document
 * has no usable SDT, which segmentsUnavailable then reports as final. Throws
 * are left to callers, and so is checking the mapper: only sentences need it.
 *
 * `_loadSDT` resolves a content-compartment object: waive Xrays to read it,
 * and clone the structure into plain privileged data for the core.
 */
async function loadSDT(
  reader: ReaderInstance,
): Promise<{ structure: SDTStructure; mapper: any; win: any } | null> {
  const win = getView(reader)?._iframeWindow;
  if (!win || !hasSDTLoader(reader) || sdtUnavailable.has(reader)) return null;
  const loaded: unknown = await getInternalReader(reader)._loadSDT();
  const sdt = loaded ? Components.utils.waiveXrays(loaded) : null;
  if (!Array.isArray(sdt?.structure?.content)) {
    sdtUnavailable.add(reader);
    return null;
  }
  const structure = JSON.parse(JSON.stringify(sdt.structure)) as SDTStructure;
  return { structure, mapper: sdt.mapper, win };
}

/**
 * The document's blocks and section headings, for locating grabs. Null when
 * SDT is missing (see loadSDT) or the attempt throws (logged).
 */
export async function getLayout(
  reader: ReaderInstance,
  paperTitle: string,
): Promise<DocumentLayout | null> {
  try {
    const sdt = await loadSDT(reader);
    return sdt && buildLayout(sdt.structure, paperTitle);
  } catch (e) {
    logError("getLayout", e);
    return null;
  }
}

/**
 * Sentence segments from Zotero's Structured Document Text: split by
 * core/sdt-sentences, then mapped to page rects by the reader's position
 * mapper. Returns null when the view is not up yet or the attempt throws
 * (logged) — both transient — or when the document has no usable SDT or
 * sentences, which segmentsUnavailable then reports as final.
 *
 * Each range is cloned into the reader window before the mapper gets it.
 */
export async function getSegments(
  reader: ReaderInstance,
): Promise<ReaderSentence[] | null> {
  try {
    const sdt = await loadSDT(reader);
    if (!sdt) return null;
    const { structure, mapper, win } = sdt;
    if (typeof mapper?.sdtToSourcePosition !== "function") {
      sentencesUnavailable.add(reader);
      return null;
    }
    const sentences: ReaderSentence[] = [];
    for (const s of sdtSentenceRanges(structure)) {
      const byPage = new Map<number, PdfRect[]>();
      for (const part of s.parts) {
        const pos = mapper.sdtToSourcePosition(
          Components.utils.cloneInto(part, win),
        );
        const pageIndex: unknown = pos?.pageIndex;
        if (typeof pageIndex !== "number") continue;
        addRects(byPage, pageIndex, pos.rects);
        // The mapper reports a page-crossing range's continuation separately
        if (pos.nextPageRects) {
          addRects(byPage, pageIndex + 1, pos.nextPageRects);
        }
      }
      if (!byPage.size) continue;
      sentences.push({
        text: s.text,
        pages: [...byPage.entries()]
          .sort(([a], [b]) => a - b)
          .map(([pageIndex, rects]) => ({ pageIndex, rects })),
      });
    }
    if (!sentences.length) {
      sentencesUnavailable.add(reader);
      return null;
    }
    return sentences;
  } catch (e) {
    logError("getSegments", e);
    return null;
  }
}

/**
 * One-line snapshot of the SDT machinery's state, for adapter smoke tests:
 * when reader-internals churn breaks segments in CI, the failing assertion
 * carries the why.
 */
export function segmentDiagnostics(reader: ReaderInstance): string {
  try {
    const ir = getInternalReader(reader);
    if (!getView(reader)) return "no view";
    return [
      `loadSDT=${typeof ir?._loadSDT}`,
      `sdt=${ir?._sdt ? "loaded" : ir?._sdtPromise ? "pending" : "none"}`,
    ].join(" ");
  } catch (e) {
    return `diagnostics failed: ${String(e)}`;
  }
}

function getWaivedPdfDocument(reader: ReaderInstance): any | null {
  const view = getView(reader);
  const win = view?._iframeWindow;
  const app = (win?.wrappedJSObject ?? win)?.PDFViewerApplication;
  return app?.pdfDocument ? Components.utils.waiveXrays(app.pdfDocument) : null;
}

/** A flattened outline entry with its resolved zero-based page index. */
export interface OutlineEntry {
  title: string;
  pageIndex: number;
  /**
   * Vertical destination coordinate in PDF units (origin bottom-left, larger
   * = higher on the page), when the destination carries one. Lets callers
   * disambiguate multiple sections starting on the same page.
   */
  y: number | null;
}

/**
 * Flatten the PDF outline and resolve each entry's destination to a page
 * index. Prefers the Zotero pdf.js fork's `getOutline2()` (used by the
 * sidebar), which returns positions pre-resolved and falls back to a
 * *generated* outline when the PDF embeds no bookmarks; the native
 * `getOutline()` + destination resolution is the fallback path. Returns null
 * when no outline exists (callers degrade to page-only locators).
 */
export async function getOutlineEntries(
  reader: ReaderInstance,
): Promise<OutlineEntry[] | null> {
  try {
    const pdfDoc = getWaivedPdfDocument(reader);
    if (typeof pdfDoc?.getOutline2 === "function") {
      const entries: OutlineEntry[] = [];
      // Walks the getOutline2 shape: {title, items, location: {position}}
      const walk = (nodes: any[] | undefined) => {
        for (const node of nodes ?? []) {
          const position = node?.location?.position;
          if (Number.isInteger(position?.pageIndex)) {
            entries.push({
              title: String(node.title ?? ""),
              pageIndex: position.pageIndex,
              y:
                typeof position.rects?.[0]?.[1] === "number"
                  ? position.rects[0][1]
                  : null,
            });
          }
          if (node?.items?.length) walk(node.items);
        }
      };
      walk(await pdfDoc.getOutline2());
      if (entries.length) return entries;
    }
    if (!pdfDoc?.getOutline) return null;
    const outline = await pdfDoc.getOutline();
    if (!outline?.length) return null;

    const flat: { title: string; dest: unknown }[] = [];
    // Walks the native getOutline shape: {title, items, dest} (unresolved)
    const walk = (nodes: any[]) => {
      for (const node of nodes) {
        flat.push({ title: String(node.title ?? ""), dest: node.dest });
        if (node.items?.length) walk(node.items);
      }
    };
    walk(outline);

    const entries: OutlineEntry[] = [];
    for (const { title, dest } of flat) {
      try {
        const explicit =
          typeof dest === "string" ? await pdfDoc.getDestination(dest) : dest;
        const ref = Array.isArray(explicit) ? explicit[0] : null;
        if (!ref) continue;
        const pageIndex = await pdfDoc.getPageIndex(ref);
        if (Number.isInteger(pageIndex) && pageIndex >= 0) {
          // XYZ dests: [ref, {name}, x, y, zoom]; FitH/FitBH: [ref, {name}, y]
          const destName = explicit[1]?.name;
          const rawY =
            destName === "XYZ"
              ? explicit[3]
              : destName === "FitH" || destName === "FitBH"
                ? explicit[2]
                : null;
          entries.push({
            title,
            pageIndex,
            y: typeof rawY === "number" ? rawY : null,
          });
        }
      } catch {
        // skip a single unresolvable destination — expected per-entry
      }
    }
    return entries.length ? entries : null;
  } catch (e) {
    logError("getOutlineEntries", e);
    return null;
  }
}

/** Clear the reader's own text selection and its popup (best effort). */
export function clearReaderSelection(reader: ReaderInstance): void {
  try {
    const view = getView(reader);
    view?._setSelectionRanges?.();
    view?._render?.();
  } catch (e) {
    logError("clearReaderSelection", e);
  }
}

/** The reader iframe's content document (where pages and canvases live). */
export function getReaderDocument(reader: ReaderInstance): Document | null {
  return getView(reader)?._iframeWindow?.document ?? null;
}

export interface PageHit {
  pageIndex: number;
  pageEl: Element;
}

/**
 * The rendered page element under viewer-client coordinates, with its
 * zero-based page index (pdf.js page elements are 1-based via
 * data-page-number).
 */
export function getPageAt(
  reader: ReaderInstance,
  clientX: number,
  clientY: number,
): PageHit | null {
  try {
    const doc = getReaderDocument(reader);
    const el = doc?.elementFromPoint(clientX, clientY);
    const pageEl = el?.closest(".page");
    if (!pageEl) return null;
    const num = Number(pageEl.getAttribute("data-page-number"));
    if (!Number.isFinite(num) || num < 1) return null;
    return { pageIndex: num - 1, pageEl };
  } catch (e) {
    logError("getPageAt", e);
    return null;
  }
}

/** The rendered page element for a page index, if currently mounted (pdf.js
 * virtualizes pages, so elements come and go with scrolling). */
export function getPageEl(
  reader: ReaderInstance,
  pageIndex: number,
): Element | null {
  try {
    const doc = getReaderDocument(reader);
    return (
      doc?.querySelector(`.page[data-page-number="${pageIndex + 1}"]`) ?? null
    );
  } catch (e) {
    logError(`getPageEl(p${pageIndex})`, e);
    return null;
  }
}

/** Human page label for a page index (falls back to 1-based number). */
export function getPageLabel(
  reader: ReaderInstance,
  pageIndex: number,
): string {
  const label = getView(reader)?._pageLabels?.[pageIndex];
  return typeof label === "string" && label ? label : String(pageIndex + 1);
}

/** Zero-based index of the page currently shown in the viewer, or null when
 * the viewer is not up yet (callers skip their page-scoped warm work). */
export function getVisiblePageIndex(reader: ReaderInstance): number | null {
  try {
    const view = getView(reader);
    const win = view?._iframeWindow;
    const app = (win?.wrappedJSObject ?? win)?.PDFViewerApplication;
    const num: unknown = app?.pdfViewer?.currentPageNumber;
    return typeof num === "number" && Number.isInteger(num) && num >= 1
      ? num - 1
      : null;
  } catch (e) {
    logError("getVisiblePageIndex", e);
    return null;
  }
}

/** Readers currently open, from the private registry (empty array on shape
 * change — callers just skip their sweep). */
export function getOpenReaders(): ReaderInstance[] {
  try {
    const readers: unknown = (Zotero.Reader as any)._readers;
    if (!Array.isArray(readers)) return [];
    // Zotero drops a closed tab's reader from the registry only a bit later
    return readers.filter(
      (r: { _isTabClosed?: boolean }) => !r._isTabClosed,
    ) as ReaderInstance[];
  } catch (e) {
    logError("getOpenReaders", e);
    return [];
  }
}

/** The reader in the selected tab of the window the user is in. */
export function focusedReader(): ReaderInstance | null {
  const tabID = focusedMainWindow()?.Zotero_Tabs.selectedID;
  return (tabID && Zotero.Reader.getByTabID(tabID)) || null;
}

/** The window a reader is in (changes if its tab is moved, Zotero 11). */
export function readerWindow(
  reader: ReaderInstance,
): _ZoteroTypes.MainWindow | null {
  return (reader as any)._window ?? null;
}

/**
 * An open reader for an attachment. Zotero 11 can have the same paper open in
 * several windows, so prefer the one the user is looking at, then their window.
 */
export function findOpenReader(itemID: number): ReaderInstance | null {
  const open = getOpenReaders().filter((r) => r.itemID === itemID);
  const focused = focusedReader();
  const win = focusedMainWindow();
  return (
    open.find((r) => r === focused) ??
    open.find((r) => readerWindow(r) === win) ??
    open[0] ??
    null
  );
}

/** Bring a reader to the front: its tab, and the window that tab is in. */
export function revealReader(reader: ReaderInstance): void {
  const win = readerWindow(reader);
  // Zotero 10's separate reader windows have no tab
  if (reader.tabID) win?.Zotero_Tabs.select(reader.tabID);
  win?.focus();
}

/**
 * The pdf.js page object for a page index — its `viewport` carries the
 * authoritative PDF↔viewport transform (crop boxes, rotation, zoom), the
 * same one the reader uses to render selections.
 */
function getPdfJsPage(reader: ReaderInstance, pageIndex: number): any | null {
  const view = getView(reader);
  const win = view?._iframeWindow;
  const app = (win?.wrappedJSObject ?? win)?.PDFViewerApplication;
  const page = app?.pdfViewer?._pages?.[pageIndex];
  return page ? Components.utils.waiveXrays(page) : null;
}

/**
 * The rendered-surface mapping for a page: the canvas's on-screen rect plus
 * the CSS-vs-viewport scale ratio. Zotero zooms pages via CSS variables that
 * can drift from the pdf.js viewport scale (it rerenders lazily), so all
 * PDF↔client conversion must normalize through the canvas's actual CSS size,
 * not trust viewport pixels as CSS pixels.
 */
function getSurface(
  reader: ReaderInstance,
  pageEl: Element,
  pageIndex: number,
): { viewport: any; box: DOMRect; fx: number; fy: number } | null {
  const page = getPdfJsPage(reader, pageIndex);
  const canvas = pageEl.querySelector("canvas");
  if (!page?.viewport || !canvas) return null;
  const box = canvas.getBoundingClientRect();
  if (box.width <= 0 || box.height <= 0) return null;
  const fx = box.width / page.viewport.width;
  const fy = box.height / page.viewport.height;
  if (!Number.isFinite(fx) || !Number.isFinite(fy)) return null;
  return { viewport: page.viewport, box, fx, fy };
}

/** Client coordinates → PDF-unit point (origin bottom-left); null on failure. */
export function clientToPdfPoint(
  reader: ReaderInstance,
  pageEl: Element,
  pageIndex: number,
  clientX: number,
  clientY: number,
): { x: number; y: number } | null {
  try {
    const s = getSurface(reader, pageEl, pageIndex);
    if (!s) return null;
    const [x, y] = s.viewport.convertToPdfPoint(
      (clientX - s.box.x) / s.fx,
      (clientY - s.box.y) / s.fy,
    );
    return { x, y };
  } catch (e) {
    logError(`clientToPdfPoint(p${pageIndex})`, e);
    return null;
  }
}

/** PDF-unit rect [x0, y0, x1, y1] → client-coordinate rect; null on failure. */
export function pdfRectToClientRect(
  reader: ReaderInstance,
  pageEl: Element,
  pageIndex: number,
  rect: [number, number, number, number],
): { left: number; top: number; width: number; height: number } | null {
  try {
    const s = getSurface(reader, pageEl, pageIndex);
    if (!s) return null;
    const [ax, ay] = s.viewport.convertToViewportPoint(rect[0], rect[1]);
    const [bx, by] = s.viewport.convertToViewportPoint(rect[2], rect[3]);
    return {
      left: s.box.x + Math.min(ax, bx) * s.fx,
      top: s.box.y + Math.min(ay, by) * s.fy,
      width: Math.abs(bx - ax) * s.fx,
      height: Math.abs(by - ay) * s.fy,
    };
  } catch (e) {
    logError(`pdfRectToClientRect(p${pageIndex})`, e);
    return null;
  }
}

/** How many times to try shrinking an image that is over the size limit. */
const MAX_SHRINKS = 5;

/**
 * Render a page region (PDF units) to a PNG data URL in the PDF's own colors.
 * The reader draws its color theme (e.g. dark) into the page canvas, so this
 * renders the region again offscreen, without the theme. If that fails, it
 * crops the page canvas, theme and all. A PNG over maxBytes is scaled down
 * to fit, or null if it can't be.
 */
export async function capturePageRegion(
  reader: ReaderInstance,
  pageIndex: number,
  rect: PdfRect,
  maxBytes: number,
): Promise<string | null> {
  let png = await renderPageRegion(reader, pageIndex, rect);
  if (!png) {
    // Resolved only now: the page may have scrolled or re-rendered meanwhile
    const pageEl = getPageEl(reader, pageIndex);
    const client =
      pageEl && pdfRectToClientRect(reader, pageEl, pageIndex, rect);
    png = client && cropPageRegion(reader, pageEl, client);
  }
  const doc = getReaderDocument(reader);
  if (!png || !doc) return null;
  try {
    let fitted = png;
    let scale = 1;
    for (let shrinks = 0; ; shrinks++) {
      const bytes = dataUrlBytes(fitted);
      if (bytes <= maxBytes) return fitted;
      if (shrinks === MAX_SHRINKS) {
        throw new Error(`image still ${bytes} bytes, over ${maxBytes}`);
      }
      // Area scales with the square of the linear scale; undershoot a bit.
      // Only an estimate: smoothing can make flat colors compress worse.
      scale *= Math.sqrt(maxBytes / bytes) * 0.95;
      // From the original each time, so blur doesn't build up
      fitted = await scaleImage(doc, png, scale);
    }
  } catch (e) {
    logError("capturePageRegion", e);
    return null;
  }
}

/**
 * Render a page region through the reader's offscreen renderer, which skips
 * the color theme; null when it is missing or fails. The renderer applies the
 * rotation saved in the PDF (Zotero's Edit → Rotate Page Left/Right), but not
 * pdf.js's view-only one (Shift+R), so that is added here.
 */
async function renderPageRegion(
  reader: ReaderInstance,
  pageIndex: number,
  rect: PdfRect,
): Promise<string | null> {
  try {
    const view = getView(reader);
    const renderer = view?._pdfRenderer;
    if (typeof renderer?.renderRegionCrops !== "function") return null;
    const crops = Components.utils.waiveXrays(
      await renderer.renderRegionCrops(
        pageIndex,
        Components.utils.cloneInto([rect], view._iframeWindow),
      ),
    );
    const png: unknown = crops?.[0];
    if (typeof png !== "string" || !png) return null;
    const win = view._iframeWindow;
    const app = (win.wrappedJSObject ?? win).PDFViewerApplication;
    const degrees: unknown = app?.pdfViewer?.pagesRotation;
    return typeof degrees === "number" && degrees !== 0
      ? await rotateImage(win.document, png, degrees)
      : png;
  } catch (e) {
    logError(`renderPageRegion(p${pageIndex})`, e);
    return null;
  }
}

/**
 * Crop a region of a rendered page to a PNG data URL, as displayed (reader
 * theme included). The rect is given in client (CSS pixel) coordinates;
 * conversion to canvas pixel coordinates accounts for the canvas's internal
 * resolution.
 */
export function cropPageRegion(
  reader: ReaderInstance,
  pageEl: Element,
  rect: { left: number; top: number; width: number; height: number },
): string | null {
  try {
    const canvas = pageEl.querySelector("canvas");
    const doc = getReaderDocument(reader);
    if (!canvas || !doc) return null;
    const canvasBox = canvas.getBoundingClientRect();
    if (canvasBox.width <= 0 || canvasBox.height <= 0) {
      // Unlike getSurface's hover-path bail, a zero-size canvas at grab time
      // is anomalous — log so the "could not render region" notice is
      // diagnosable. Infinity/NaN scales would otherwise pass the sw/sh
      // minimum below and reach drawImage.
      logError("cropPageRegion", new Error("zero-size canvas box"));
      return null;
    }
    const scaleX = canvas.width / canvasBox.width;
    const scaleY = canvas.height / canvasBox.height;
    if (!Number.isFinite(scaleX) || !Number.isFinite(scaleY)) return null;
    const sx = (rect.left - canvasBox.left) * scaleX;
    const sy = (rect.top - canvasBox.top) * scaleY;
    const sw = rect.width * scaleX;
    const sh = rect.height * scaleY;
    if (sw < 4 || sh < 4) return null;

    const out = doc.createElement("canvas");
    out.width = Math.round(sw);
    out.height = Math.round(sh);
    const ctx = out.getContext("2d") as unknown as CanvasRenderingContext2D;
    ctx.drawImage(
      canvas,
      Math.round(sx),
      Math.round(sy),
      out.width,
      out.height,
      0,
      0,
      out.width,
      out.height,
    );
    return out.toDataURL("image/png");
  } catch (e) {
    logError("cropPageRegion", e);
    return null;
  }
}

/** Approximate decoded byte size of a base64 data URL. */
export function dataUrlBytes(dataUrl: string): number {
  const comma = dataUrl.indexOf(",");
  return Math.floor(((dataUrl.length - comma - 1) * 3) / 4);
}

/** Base64 payload of a data URL, or null when there is none. */
export function dataUrlBase64(dataUrl: string): string | null {
  const comma = dataUrl.indexOf(",");
  if (comma < 0 || comma === dataUrl.length - 1) return null;
  return dataUrl.slice(comma + 1);
}
