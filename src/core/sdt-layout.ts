/**
 * Where a grab sits in a paper's structure (see spec: grab-provenance): which
 * numbered figure or table it shows, and which section it falls in. Built on
 * Zotero's Structured Document Text, whose blocks are in reading order, so
 * lookups hold up in multi-column papers where page height alone misleads.
 * Pure — no Zotero imports.
 */
import type { SDTNode, SDTOutlineItem, SDTStructure } from "./sdt-sentences";

/** A PDF-unit rect [x0, y0, x1, y1] (origin bottom-left). */
export type Rect = [number, number, number, number];

/** One block's area on one page. */
interface LayoutBlock {
  /** Position in reading order: the index into `structure.content`. */
  index: number;
  type: string | undefined;
  rect: Rect;
  /** For numbered captions, e.g. "Figure 1". */
  label?: string;
}

export interface DocumentLayout {
  /** Blocks per page, in reading order, without headers and footers. */
  pages: Map<number, LayoutBlock[]>;
  /** Section headings, in reading order. */
  sections: { title: string; blockIndex: number }[];
}

/** "Figure 1", "Fig. 2.3", "TABLE IV", "Table A.1", "Figure S2", ... */
const CAPTION_LABEL =
  /^\s*(Figure|Fig|FIGURE|FIG|Table|TABLE|Algorithm|ALGORITHM)\b\.?\s*((?:[A-Z]\.?)?\d+(?:[.\-\u2013]\d+)*|[IVXLC]+\b)/;

/** Normalized label of a numbered caption, or undefined for other text. */
export function captionLabel(text: string): string | undefined {
  const match = CAPTION_LABEL.exec(text);
  if (!match) return undefined;
  const kind = match[1]!.toLowerCase();
  const name = kind.startsWith("fig")
    ? "Figure"
    : kind === "table"
      ? "Table"
      : "Algorithm";
  return `${name} ${match[2]!}`;
}

function nodeText(node: SDTNode): string {
  return node.text ?? (node.content ?? []).map(nodeText).join("");
}

/** A numbered heading: "2.1. Models", "A. Proofs", "A.1 Lemmas", "IV. Data". */
const NUMBERED_HEADING =
  /^\s*(?:\d+(?:\.\d+)*\.?|[A-Z](?:\.\d+)+\.?|[A-Z]\.|[IVX]+\.)\s/;

/**
 * Section headings in reading order. When the paper numbers its headings, an
 * unnumbered one nested below them is a boxed statement or run-in title, not
 * a section, so it is left out; top-level ones ("References") stay.
 */
function collectSections(
  outline: readonly SDTOutlineItem[],
): DocumentLayout["sections"] {
  const all: { title: string; blockIndex: number; depth: number }[] = [];
  const walk = (items: readonly SDTOutlineItem[], depth: number) => {
    for (const { title, ref, children } of items) {
      const blockIndex = ref?.[0];
      if (title?.trim() && blockIndex !== undefined) {
        all.push({ title, blockIndex, depth });
      }
      if (children) walk(children, depth + 1);
    }
  };
  walk(outline, 0);
  const isNumbered = (s: { title: string }) => NUMBERED_HEADING.test(s.title);
  // One match alone may be a title that starts with a number ("3 Lessons")
  const paperNumbers = all.filter(isNumbered).length > 1;
  return all
    .filter((s) => !paperNumbers || s.depth === 0 || isNumbered(s))
    .sort((a, b) => a.blockIndex - b.blockIndex)
    .map(({ title, blockIndex }) => ({ title, blockIndex }));
}

export function buildLayout(structure: SDTStructure): DocumentLayout {
  const pages: DocumentLayout["pages"] = new Map();
  for (const [index, node] of structure.content.entries()) {
    if (node.flowClass === "excluded") continue;
    const label =
      node.type === "caption" ? captionLabel(nodeText(node)) : undefined;
    for (const [pageIndex, x0, y0, x1, y1] of node.anchor?.pageRects ?? []) {
      const block: LayoutBlock = {
        index,
        type: node.type,
        rect: [x0, y0, x1, y1],
        ...(label ? { label } : {}),
      };
      const list = pages.get(pageIndex);
      if (list) list.push(block);
      else pages.set(pageIndex, [block]);
    }
  }
  return { pages, sections: collectSections(structure.catalog?.outline ?? []) };
}

const area = (r: Rect) => Math.max(0, r[2] - r[0]) * Math.max(0, r[3] - r[1]);

const overlap = (a: Rect, b: Rect) =>
  area([
    Math.max(a[0], b[0]),
    Math.max(a[1], b[1]),
    Math.min(a[2], b[2]),
    Math.min(a[3], b[3]),
  ]);

/** Horizontal and vertical gaps between two rects; 0 where they overlap. */
const gaps = (a: Rect, b: Rect) => ({
  dx: Math.max(0, b[0] - a[2], a[0] - b[2]),
  dy: Math.max(0, b[1] - a[3], a[1] - b[3]),
});

/** Farthest a caption can be from its figure, in PDF units (2/3 inch). */
const MAX_CAPTION_GAP = 48;
/** Captions whose distances differ by less than this are a toss-up. */
const TIE_MARGIN = 3;

interface Candidate {
  label: string;
  gap: number;
  side: "above" | "below" | "beside";
}

/** How a caption sits against a figure; null when too far or only diagonal. */
function relate(figure: Rect, caption: LayoutBlock): Candidate | null {
  const { dx, dy } = gaps(figure, caption.rect);
  const gap = Math.max(dx, dy);
  if (!caption.label || gap > MAX_CAPTION_GAP || (dx > 0 && dy > 0)) {
    return null;
  }
  const figureMid = (figure[1] + figure[3]) / 2;
  const captionMid = (caption.rect[1] + caption.rect[3]) / 2;
  const side = dx > 0 ? "beside" : captionMid > figureMid ? "above" : "below";
  return { label: caption.label, gap, side };
}

/** The nearest candidate's label, unless another label is just as near. */
function nearest(candidates: readonly Candidate[]): string | undefined {
  const [best, ...rest] = [...candidates].sort((a, b) => a.gap - b.gap);
  if (!best) return undefined;
  const rival = rest.find((c) => c.label !== best.label);
  return rival && rival.gap - best.gap < TIE_MARGIN ? undefined : best.label;
}

/**
 * Label of the figure or table a page region shows, e.g. "Figure 1", whether
 * or not the region includes the caption. Undefined when the region shows
 * neither, or when it is unclear which caption applies: a wrong number is
 * worse than none.
 */
export function figureLabel(
  layout: DocumentLayout,
  pageIndex: number,
  region: Rect,
): string | undefined {
  const blocks = layout.pages.get(pageIndex) ?? [];
  const captions = blocks.filter((b) => b.label);

  const covered = captions.filter(
    (c) => overlap(region, c.rect) > area(c.rect) / 2,
  );
  if (covered.length) {
    return [...new Set(covered.map((c) => c.label))].join(", ");
  }

  const figures = blocks.filter(
    (b) => b.type === "image" || b.type === "table",
  );
  const shown = figures.filter(
    (f) => overlap(region, f.rect) > Math.min(area(region), area(f.rect)) / 2,
  );
  if (!shown.length) return undefined;

  const candidates: Candidate[] = [];
  for (const caption of captions) {
    // The region counts too: it can span parts the layout model split up
    const best = [region, ...shown.map((f) => f.rect)]
      .map((rect) => relate(rect, caption))
      .filter((c) => c !== null)
      .sort((a, b) => a.gap - b.gap)[0];
    if (!best) continue;
    // Figure captions go below their figure. One in any other place may be
    // the neighbor's, so it only counts if no other figure is nearer to it.
    if (best.side !== "below" && best.label.startsWith("Figure")) {
      const taken = figures.some((f) => {
        if (shown.includes(f)) return false;
        const other = relate(f.rect, caption);
        return (
          other !== null &&
          (other.gap < best.gap ||
            (other.side === "below" && best.side === "above"))
        );
      });
      if (taken) continue;
    }
    candidates.push(best);
  }

  // Tables and figures can neighbor each other: try the matching kind first
  const wantsTable = shown.every((f) => f.type === "table");
  const matching = candidates.filter(
    (c) => c.label.startsWith("Figure") !== wantsTable,
  );
  const pool = matching.length ? matching : candidates;
  if (pool.every((c) => c.label.startsWith("Figure"))) {
    const usual = pool.filter((c) => c.side !== "above");
    return nearest(usual.length ? usual : pool);
  }
  // Table captions go above or below depending on the venue, so different
  // ones on both sides can't be told apart
  const labelsOn = (side: Candidate["side"]) =>
    pool.filter((c) => c.side === side).length > 0;
  if (labelsOn("above") && labelsOn("below")) return undefined;
  return nearest(pool);
}

const plain = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/**
 * Title of the section a page region falls in: the last heading at or before
 * the region's block in reading order. Undefined before the first heading;
 * the paper's own title doesn't count as one.
 */
export function sectionAt(
  layout: DocumentLayout,
  pageIndex: number,
  region: Rect,
  paperTitle: string,
): string | undefined {
  let block: LayoutBlock | undefined;
  let bestOverlap = 0;
  let bestGap = Infinity;
  for (const b of layout.pages.get(pageIndex) ?? []) {
    const shared = overlap(region, b.rect);
    const { dx, dy } = gaps(region, b.rect);
    const gap = Math.hypot(dx, dy);
    // Most-overlapped block; if the region touches none, the closest one
    if (shared > bestOverlap || (bestOverlap === 0 && gap < bestGap)) {
      block = b;
      bestOverlap = shared;
      bestGap = gap;
    }
  }
  if (!block) return undefined;
  const { index } = block;
  return layout.sections.findLast(
    (s) => s.blockIndex <= index && plain(s.title) !== plain(paperTitle),
  )?.title;
}
