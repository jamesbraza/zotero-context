import { GrabTrail } from "../core/trail";
import { sectionLabelFromTitle, type PaperInfo } from "../core/provenance";
import {
  figureLabel,
  isPaperTitle,
  sectionAt,
  type DocumentLayout,
  type Rect,
} from "../core/sdt-layout";
import type { GrabSource } from "../core/types";
import {
  getLayout,
  getOutlineEntries,
  waitForViewInitialized,
  type OutlineEntry,
} from "../adapter/reader";
import { withTimeout } from "../utils/timeout";

type ReaderInstance = _ZoteroTypes.ReaderInstance;

/** Session-wide grab trail (see spec: grab-trail). In-memory only. */
export const trail = new GrabTrail();

const paperInfos = new Map<string, PaperInfo>();

/** Citation metadata for every paper seen this session, by paperId. */
export function paperInfoMap(): ReadonlyMap<string, PaperInfo> {
  return paperInfos;
}

/** Full session reset: the trail and the metadata gathered alongside it.
 * Repopulation is automatic — every grab re-runs paperInfoFromItem. */
export function clearSession(): void {
  trail.clear();
  paperInfos.clear();
}

export interface PaperRef {
  /** Stable paper identity for the trail (top-level item key). */
  paperId: string;
  info: PaperInfo;
}

/** A cache of one load per reader. A null result is uncached — it can mean
 * "reader still initializing" as well as "not available" — so the next call
 * retries instead of losing it for the session. */
function perReader<T>(load: (reader: ReaderInstance) => Promise<T | null>) {
  const cache = new WeakMap<object, Promise<T | null>>();
  return (reader: ReaderInstance): Promise<T | null> => {
    let p = cache.get(reader);
    if (!p) {
      p = load(reader).then((value) => {
        if (!value) cache.delete(reader);
        return value;
      });
      cache.set(reader, p);
    }
    return p;
  };
}

function paperTitle(reader: ReaderInstance): string {
  const attachment = reader.itemID && Zotero.Items.get(reader.itemID);
  return attachment
    ? fieldText(attachment.parentItem ?? attachment, "title")
    : "";
}

const layoutFor = perReader((reader) => getLayout(reader, paperTitle(reader)));
const outlineFor = perReader(async (reader) => {
  const entries = await getOutlineEntries(reader);
  const title = paperTitle(reader);
  return entries?.filter((e) => !isPaperTitle(e.title, title)) ?? null;
});

/** The layout when it can name sections, else the outline to use instead. */
async function loadLocators(reader: ReaderInstance): Promise<{
  layout: DocumentLayout | null;
  outline: OutlineEntry[] | null;
}> {
  const layout = await layoutFor(reader);
  // Building an outline takes seconds, so only when the layout has none
  const outline = layout?.sections.length ? null : await outlineFor(reader);
  return { layout, outline };
}

/** Load what locates a grab in the background, so grabs are answered from
 * cache. Waits for the view: before that there is nothing to load. */
export async function prefetchLocators(reader: ReaderInstance): Promise<void> {
  if (await waitForViewInitialized(reader)) await loadLocators(reader);
}

/** Grab delivery must never wait on locator work longer than this. */
const LOCATE_TIMEOUT_MS = 250;

/**
 * The section a grab falls in and the figure or table it shows, each
 * undefined when unknown. Uses the document's structured text, whose blocks
 * are in reading order; without it, only the section is looked up, in the PDF
 * outline. When loading is slow, both are left out rather than delaying the
 * grab (spec: grab-provenance), so locators degrade to page-only.
 */
export async function locateGrab(
  reader: ReaderInstance,
  pageIndex: number,
  region: Rect,
): Promise<Pick<GrabSource, "section" | "figure">> {
  const loaded = await withTimeout(loadLocators(reader), LOCATE_TIMEOUT_MS);
  // Only the outline may be what's slow: figures need just the layout
  const layout = loaded
    ? loaded.layout
    : await withTimeout(layoutFor(reader), 0);
  const title = layout?.sections.length
    ? sectionAt(layout, pageIndex, region)
    : loaded?.outline && sectionFromOutline(loaded.outline, pageIndex, region);
  return {
    section: title ? sectionLabelFromTitle(title) : undefined,
    figure: layout ? figureLabel(layout, pageIndex, region) : undefined,
  };
}

/**
 * Fallback section lookup by height on the page: the last section starting
 * before the grab. On the grab's own page, a section counts only if its
 * heading sits at or above the grab's top edge (PDF y is bottom-left origin:
 * larger y = higher on the page). Unaware of columns.
 */
function sectionFromOutline(
  entries: readonly OutlineEntry[],
  pageIndex: number,
  region: Rect,
): string | undefined {
  // The scan below assumes cross-page reading order, which outline traversal
  // order follows in practice but does not guarantee; the stable page sort
  // enforces it while keeping same-page entries in document order
  const sorted = [...entries].sort((a, b) => a.pageIndex - b.pageIndex);
  let best: OutlineEntry | undefined;
  for (const entry of sorted) {
    if (entry.pageIndex > pageIndex) break;
    if (
      entry.pageIndex === pageIndex &&
      entry.y !== null &&
      entry.y < region[3]
    ) {
      // Section heading starts below the grab on the same page
      continue;
    }
    best = entry;
  }
  return best?.title;
}

/**
 * Trail identity + citation metadata for a top-level item, via official
 * Zotero APIs (no reader internals involved).
 */
/** getField is typed `string` but can return non-string values at runtime. */
export function fieldText(
  item: Zotero.Item,
  field: Parameters<Zotero.Item["getField"]>[0],
): string {
  const value: unknown = item.getField(field);
  return typeof value === "string" ? value : "";
}

export function paperInfoFromItem(top: Zotero.Item): PaperRef {
  const year = fieldText(top, "date").match(/\d{4}/)?.[0] ?? "";
  const ref: PaperRef = {
    paperId: `${top.libraryID}/${top.key}`,
    info: {
      title: fieldText(top, "title") || "Untitled",
      creatorSummary: top.firstCreator || "Unknown authors",
      year,
    },
  };
  paperInfos.set(ref.paperId, ref.info);
  return ref;
}

/** Decode a paperId minted by `paperInfoFromItem` back to its Zotero item. */
export function itemForPaperId(paperId: string): Zotero.Item | null {
  const slash = paperId.indexOf("/");
  if (slash <= 0) return null;
  const item = Zotero.Items.getByLibraryAndKey(
    Number(paperId.slice(0, slash)),
    paperId.slice(slash + 1),
  );
  return item || null;
}

/** Resolve a reader attachment's paper (null when the item is missing). */
export function getPaperRef(attachmentItemID: number): PaperRef | null {
  const attachment = Zotero.Items.get(attachmentItemID);
  if (!attachment) return null;
  return paperInfoFromItem(attachment.parentItem ?? attachment);
}
