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

const plain = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/** Whether an outline entry is the paper's own title, not a section. */
export const isPaperTitle = (title: string, paperTitle: string): boolean =>
  plain(title) === plain(paperTitle);

/**
 * Section headings in reading order, without the paper's own title. When the
 * paper numbers its headings, an unnumbered one nested below them is a boxed
 * statement or run-in title, not a section, so it is left out; top-level ones
 * ("References") stay.
 */
function collectSections(
  outline: readonly SDTOutlineItem[],
  paperTitle: string,
): DocumentLayout["sections"] {
  const all: { title: string; blockIndex: number; depth: number }[] = [];
  const walk = (items: readonly SDTOutlineItem[], depth: number) => {
    for (const { title, ref, children } of items) {
      const blockIndex = ref?.[0];
      const isTitle = isPaperTitle(title ?? "", paperTitle);
      if (title?.trim() && blockIndex !== undefined && !isTitle) {
        all.push({ title, blockIndex, depth });
      }
      // Sections nested under the paper's title are still top-level ones
      if (children) walk(children, isTitle ? depth : depth + 1);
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

/**
 * Layout of a document. Only top-level blocks are needed: Zotero gives each
 * one, lists included, its area on the page, and outline items refer to them.
 */
export function buildLayout(
  structure: SDTStructure,
  paperTitle: string,
): DocumentLayout {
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
  return {
    pages,
    sections: collectSections(structure.catalog?.outline ?? [], paperTitle),
  };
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
/** Figure blocks this close together count as panels of one figure. */
const PANEL_GAP = 12;

/** A caption that could be a figure's, and where it is relative to it. */
interface Link {
  caption: LayoutBlock;
  side: "above" | "below" | "left" | "right";
}

/** Whether a figure and caption are of a kind: tables go with tables. */
const matches = (figure: LayoutBlock, { caption }: Link) =>
  (figure.type === "table") !== caption.label!.startsWith("Figure");

/** Whether another figure separates a figure from a caption. */
function isSeparated(
  figure: LayoutBlock,
  caption: LayoutBlock,
  figures: readonly LayoutBlock[],
  vertical: boolean,
): boolean {
  const [lo, hi] = vertical ? ([1, 3] as const) : ([0, 2] as const);
  const [first, second] =
    figure.rect[lo] < caption.rect[lo]
      ? [figure.rect, caption.rect]
      : [caption.rect, figure.rect];
  return figures.some((other) => {
    if (other === figure) return false;
    const toFigure = gaps(other.rect, figure.rect);
    const toCaption = gaps(other.rect, caption.rect);
    const across = vertical ? "dx" : "dy";
    return (
      other.rect[lo] >= first[hi] &&
      other.rect[hi] <= second[lo] &&
      toFigure[across] === 0 &&
      toCaption[across] === 0 &&
      Math.max(toFigure.dx, toFigure.dy) > PANEL_GAP
    );
  });
}

/** How a caption could belong to a figure; null when it can't. */
function link(
  figure: LayoutBlock,
  caption: LayoutBlock,
  figures: readonly LayoutBlock[],
): Link | null {
  const { dx, dy } = gaps(figure.rect, caption.rect);
  // Too far away, or only diagonal
  if (Math.max(dx, dy) > MAX_CAPTION_GAP || (dx > 0 && dy > 0)) return null;
  if (isSeparated(figure, caption, figures, dx === 0)) return null;
  const isAfter = (lo: 0 | 1, hi: 2 | 3) =>
    caption.rect[lo] + caption.rect[hi] > figure.rect[lo] + figure.rect[hi];
  const side =
    dx > 0
      ? isAfter(0, 2)
        ? "right"
        : "left"
      : isAfter(1, 3)
        ? "above"
        : "below";
  return { caption, side };
}

/**
 * Which caption belongs to which figure or table on a page. Distance alone
 * can't tell: between two stacked figures, the caption belongs to the upper
 * one in some papers and the lower one in others. So start from figures with
 * one possible caption; each one settled rules its caption out for figures on
 * the caption's other sides. Figures on the same side are panels sharing it.
 * Figures left with several possible captions, or none, get no entry.
 */
function assignCaptions(
  blocks: readonly LayoutBlock[],
): Map<LayoutBlock, LayoutBlock> {
  const figures = blocks.filter(
    (b) => b.type === "image" || b.type === "table",
  );
  const captions = blocks.filter((b) => b.label);
  const possible = new Map(
    figures.map((f) => [
      f,
      captions.map((c) => link(f, c, figures)).filter((l) => l !== null),
    ]),
  );
  // Zotero can take a table for an image and vice versa, so a caption of the
  // other kind is possible too, but only if nothing of its own kind is near
  const wanted = new Set(
    [...possible].flatMap(([f, links]) =>
      links.filter((l) => matches(f, l)).map((l) => l.caption),
    ),
  );
  const open = new Map(
    [...possible].map(([f, links]) => {
      const matching = links.filter((l) => matches(f, l));
      return [
        f,
        matching.length
          ? matching
          : links.filter((l) => !wanted.has(l.caption)),
      ];
    }),
  );

  const settled = new Map<LayoutBlock, Link>();
  for (;;) {
    const single: [LayoutBlock, Link][] = [];
    for (const [figure, links] of open) {
      if (settled.has(figure)) continue;
      const left = links.filter(
        (l) =>
          ![...settled.values()].some(
            (s) => s.caption === l.caption && s.side !== l.side,
          ),
      );
      if (left.length === 1) single.push([figure, left[0]!]);
    }
    // Figure captions usually go below, which also decides between two
    // figures that both have only the caption between them
    const isUsual = (l: Link) =>
      l.side === "below" && l.caption.label!.startsWith("Figure");
    const next =
      single.find(([, l]) => isUsual(l)) ??
      single.find(
        ([, l]) =>
          !single.some(([, o]) => o.caption === l.caption && o.side !== l.side),
      );
    if (!next) break;
    settled.set(...next);
  }
  return new Map([...settled].map(([figure, l]) => [figure, l.caption]));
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
  const owned = assignCaptions(blocks);
  const isShown = (b: LayoutBlock) =>
    overlap(region, b.rect) > Math.min(area(region), area(b.rect)) / 2;
  const shown = blocks.filter(
    (b) => (b.type === "image" || b.type === "table") && isShown(b),
  );
  const join = (captions: LayoutBlock[]) =>
    [...new Set(captions.map((c) => c.label))].join(", ") || undefined;

  const captions = blocks.filter((b) => b.label);
  const ofShown = new Set(shown.map((f) => owned.get(f)));
  const fromFigures = join(captions.filter((c) => ofShown.has(c)));
  if (fromFigures) return fromFigures;

  const covered = captions.filter(
    (c) => overlap(region, c.rect) > area(c.rect) / 2,
  );
  if (!shown.length) return join(covered);
  // The figure shown has no caption of its own. One in the region is likely
  // its, unless it's another figure's or there are several.
  const ofOthers = new Set(owned.values());
  const free = covered.filter((c) => !ofOthers.has(c));
  return free.length === 1 ? join(free) : undefined;
}

/**
 * Title of the section a page region falls in: the last heading at or before
 * the region's block in reading order. Undefined before the first heading.
 */
export function sectionAt(
  layout: DocumentLayout,
  pageIndex: number,
  region: Rect,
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
  return layout.sections.findLast((s) => s.blockIndex <= index)?.title;
}
