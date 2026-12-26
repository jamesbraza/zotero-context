/**
 * Sentence ranges over Zotero's Structured Document Text (see spec:
 * text-grab). Pure — no Zotero imports — so the viewer-agnostic core stays
 * reusable; the adapter maps the resulting SDT ranges to page geometry.
 *
 * SDT is Zotero's layout-model text layer: typed blocks in reading order,
 * each a tree of nodes whose leaves are text nodes. A block split across
 * columns/pages is a *part chain* linked by previousPart/nextPart, so
 * sentences are found over each chain's joined text, then cut back into
 * per-part ranges (parts need not be adjacent in content order).
 *
 * Written against the SDT schema (zotero/structured-document-text, schema
 * 1.x); no code is copied from that repo.
 */
import { getSentenceBoundaries } from "sentencex-ts";

/** Path of child indices from `structure.content` down to a node. */
type RefPath = number[];

/** SDT content point: a text node's RefPath plus a UTF-16 offset into it. */
type SDTPoint = number[];

interface SDTRange {
  start: SDTPoint;
  end: SDTPoint;
}

/** The subset of the SDT node schema this module reads. */
export interface SDTNode {
  type?: string;
  text?: string;
  content?: SDTNode[];
  flowClass?: "auxiliary" | "excluded";
  previousPart?: RefPath;
  nextPart?: RefPath;
  anchor?: {
    /** PDF text nodes carry a text map: a JSON array of glyph runs. */
    textMap?: string;
    /** PDF blocks carry their area per page: [pageIndex, x0, y0, x1, y1]. */
    pageRects?: [number, number, number, number, number][];
  };
  style?: { sup?: boolean };
}

export interface SDTOutlineItem {
  title?: string;
  /** The heading's block. */
  ref?: RefPath;
  children?: SDTOutlineItem[];
}

export interface SDTStructure {
  content: SDTNode[];
  catalog?: { outline?: SDTOutlineItem[] };
  metadata?: { source?: { properties?: Record<string, unknown> } };
}

export interface SentenceRange {
  /** Whitespace-collapsed sentence text, as grabbed. */
  text: string;
  /** One SDT range per chain part the sentence touches, in reading order. */
  parts: SDTRange[];
}

/** Block types with no snappable prose (element grabs cover them). */
const SKIPPED_TYPES = new Set(["image"]);

interface LeafBlock {
  ref: RefPath;
  node: SDTNode;
}

/** A text node's span within a chain's joined text. */
interface Mapping {
  partIndex: number;
  ref: RefPath;
  absStart: number;
  absEnd: number;
  /** Superscript-styled text node (footnote or citation markers). */
  sup: boolean;
}

interface Chain {
  text: string;
  mappings: Mapping[];
}

const refKey = (ref: readonly number[]) => ref.join(".");

const isTextNode = (n: SDTNode) => typeof n.text === "string";

/**
 * Leaf blocks (nodes whose children include text nodes) in document order.
 * Excluded flow (running headers/footers, page numbers) is pruned with its
 * whole subtree; auxiliary flow (footnotes, captions) stays snappable.
 */
function collectLeafBlocks(structure: SDTStructure): LeafBlock[] {
  const out: LeafBlock[] = [];
  const walk = (nodes: SDTNode[], prefix: RefPath) => {
    nodes.forEach((node, i) => {
      if (isTextNode(node) || !Array.isArray(node.content)) return;
      if (node.flowClass === "excluded") return;
      if (node.type && SKIPPED_TYPES.has(node.type)) return;
      const ref = [...prefix, i];
      if (node.content.some(isTextNode)) out.push({ ref, node });
      else walk(node.content, ref);
    });
  };
  walk(structure.content, []);
  return out;
}

/** Group leaf blocks into part chains, ordered by each chain's first part. */
function buildChains(leaves: LeafBlock[]): LeafBlock[][] {
  const byKey = new Map(leaves.map((l) => [refKey(l.ref), l]));
  const used = new Set<string>();
  const chains: LeafBlock[][] = [];
  const follow = (start: LeafBlock) => {
    const chain: LeafBlock[] = [];
    let cur: LeafBlock | undefined = start;
    while (cur && !used.has(refKey(cur.ref))) {
      used.add(refKey(cur.ref));
      chain.push(cur);
      cur = cur.node.nextPart
        ? byKey.get(refKey(cur.node.nextPart))
        : undefined;
    }
    return chain;
  };
  for (const leaf of leaves) {
    const prev = leaf.node.previousPart;
    // A chain root: no predecessor, or one we can't reach (pruned/broken)
    if (!prev || !byKey.has(refKey(prev))) {
      if (!used.has(refKey(leaf.ref))) chains.push(follow(leaf));
    }
  }
  // Leftovers sit on a predecessor cycle — start chains wherever they begin
  for (const leaf of leaves) {
    if (!used.has(refKey(leaf.ref))) chains.push(follow(leaf));
  }
  return chains;
}

/** Bit in a text-map run's header (its first element) marking that the
 * run's last character was a soft hyphen, which SDT drops from the text. */
const RUN_LAST_IS_SOFT_HYPHEN = 1;

/** Whether SDT removed a soft hyphen from the end of this text node, per the
 * last run of its text map. Missing or malformed maps read as false. */
function endsWithRemovedSoftHyphen(node: SDTNode | undefined): boolean {
  const map = node?.anchor?.textMap;
  if (typeof map !== "string") return false;
  try {
    const runs: unknown = JSON.parse(map);
    const last: unknown = Array.isArray(runs) ? runs.at(-1) : undefined;
    const header: unknown = Array.isArray(last) ? last[0] : undefined;
    return (
      typeof header === "number" && (header & RUN_LAST_IS_SOFT_HYPHEN) !== 0
    );
  } catch {
    return false;
  }
}

const HYPHEN_END = /[-\u2010\u2011]$/;
/** A part ending in a slash or opening bracket continues the same token. */
const OPENER_END = /[/([{]$/;
/** A part starting with closing or continuing punctuation attaches to the
 * text before it. A period followed by a digit isn't one: it's a decimal
 * starting a new token (".5"), unless it continues a number (see below). */
const CLOSER_START = /^(?:[,;:!?)\]}/]|\.(?!\d))/;

/**
 * Joined text of a chain plus per-text-node spans. Part breaks are column or
 * page breaks inside a block, so the join rebuilds the word or space the
 * break interrupted: nothing when the boundary already has whitespace or SDT
 * removed a soft hyphen there (SDT removes line-break hyphens itself and
 * flags them, so a hyphen still ending a part is a real one and is kept:
 * "state-of-the-art"); nothing after a hyphen, slash, or opening bracket, or
 * before closing punctuation, so a split compound, URL, or parenthetical
 * stays whole ("https://example.org/models"); nothing before a decimal
 * that continues a number ("3" + ".5"); otherwise the parts join with a
 * space.
 */
function chainText(parts: LeafBlock[]): Chain {
  let text = "";
  const mappings: Mapping[] = [];
  let prevLastNode: SDTNode | undefined;
  parts.forEach((part, partIndex) => {
    const nodes = part.node.content ?? [];
    const textNodes = nodes.filter((n) => isTextNode(n) && n.text);
    // The part's whole text, not just its first node: a leading "." and the
    // digits after it can sit in separate nodes
    const nextText = textNodes.map((n) => n.text).join("");
    if (partIndex > 0 && text && nextText) {
      if (/\s$/.test(text) || /^\s/.test(nextText)) {
        // Boundary already spaced
      } else if (endsWithRemovedSoftHyphen(prevLastNode)) {
        // SDT already removed the line-break hyphen: rejoin the word
      } else if (
        HYPHEN_END.test(text) ||
        OPENER_END.test(text) ||
        CLOSER_START.test(nextText) ||
        (/\d$/.test(text) && /^\.\d/.test(nextText))
      ) {
        // The break falls inside a token: join without a space
      } else {
        text += " ";
      }
    }
    nodes.forEach((node, i) => {
      if (!isTextNode(node) || !node.text) return;
      mappings.push({
        partIndex,
        ref: [...part.ref, i],
        absStart: text.length,
        absEnd: text.length + node.text.length,
        sup: node.style?.sup === true,
      });
      text += node.text;
    });
    if (textNodes.length) prevLastNode = textNodes.at(-1);
  });
  return { text, mappings };
}

/** Cut an absolute [start, end) span of a chain into per-part SDT ranges. */
function spanToParts(chain: Chain, start: number, end: number): SDTRange[] {
  const ranges: SDTRange[] = [];
  let openPart = -1;
  for (const m of chain.mappings) {
    if (m.absEnd <= start || m.absStart >= end || m.absEnd <= m.absStart) {
      continue;
    }
    const lo = Math.max(start, m.absStart) - m.absStart;
    const hi = Math.min(end, m.absEnd) - m.absStart;
    const last = ranges.at(-1);
    if (last && openPart === m.partIndex) {
      last.end = [...m.ref, hi];
    } else {
      openPart = m.partIndex;
      ranges.push({ start: [...m.ref, lo], end: [...m.ref, hi] });
    }
  }
  return ranges;
}

/** Characters a footnote or citation marker is made of. */
const MARKER_CHAR =
  /[0-9*\u2020\u2021\u00A7\u00B6\u00B9\u00B2\u00B3\u2070\u2074-\u2079]/;
/** Separators allowed between marker characters ("1,2", "3-5"). */
const MARKER_SEPARATOR = /[\s,;\-\u2010-\u2015]/;
/** Characters that are superscript on their own, without a superscript style. */
const SUPERSCRIPT_CHAR = /[\u00B9\u00B2\u00B3\u2070\u2074-\u2079]/;

function isMarkerRun(run: string): boolean {
  let hasMarker = false;
  for (const ch of run) {
    if (MARKER_CHAR.test(ch)) hasMarker = true;
    else if (!MARKER_SEPARATOR.test(ch)) return false;
  }
  return hasMarker;
}

/**
 * The chain text with superscript footnote and citation markers replaced by
 * spaces, for sentence splitting only. A marker right after sentence-ending
 * punctuation ("First sentence.¹ Second sentence.") makes the splitter read
 * the period as a decimal point, merging the sentences; same-length masking
 * hides it without moving any offsets, so sentences are still cut from the
 * original text and keep their markers. Ported from zotero/reader's
 * `maskSuperscriptMarkers` (src/common/read-aloud/sdt-segments.ts, AGPL).
 */
function maskMarkers(chain: Chain): string {
  const { text, mappings } = chain;
  const sup = new Array<boolean>(text.length).fill(false);
  for (const m of mappings) if (m.sup) sup.fill(true, m.absStart, m.absEnd);
  for (let i = 0; i < text.length; i++) {
    if (SUPERSCRIPT_CHAR.test(text.charAt(i))) sup[i] = true;
  }
  let masked: string[] | null = null;
  let i = 0;
  while (i < text.length) {
    if (!sup[i]) {
      i++;
      continue;
    }
    const start = i;
    // A run may include separators, but only between superscript characters
    while (
      i < text.length &&
      (sup[i] || (MARKER_SEPARATOR.test(text.charAt(i)) && sup[i + 1]))
    ) {
      i++;
    }
    if (isMarkerRun(text.slice(start, i))) {
      // UTF-16 units, matching the offsets everything else uses
      masked ??= text.split("");
      masked.fill(" ", start, i);
    }
  }
  return masked ? masked.join("") : text;
}

/** Document language for the segmenter: the source's declared language
 * (base subtag), else English (sentencex falls back sensibly). */
export function sdtLanguage(structure: SDTStructure): string {
  const props = structure.metadata?.source?.properties;
  const lang = props?.language ?? props?.Language ?? props?.["dc:language"];
  if (typeof lang === "string" && /^[A-Za-z]{2,3}\b/.test(lang)) {
    return lang.slice(0, lang.search(/[^A-Za-z]|$/)).toLowerCase();
  }
  return "en";
}

/** Sentence ranges for a whole SDT document, in reading order. */
export function sdtSentenceRanges(
  structure: SDTStructure,
  lang = sdtLanguage(structure),
): SentenceRange[] {
  const out: SentenceRange[] = [];
  for (const parts of buildChains(collectLeafBlocks(structure))) {
    const chain = chainText(parts);
    if (!chain.text.trim()) continue;
    // Split a marker-masked copy; cut sentences from the original text
    for (const b of getSentenceBoundaries(lang, maskMarkers(chain))) {
      // Trim the boundary's surrounding whitespace before mapping, so
      // highlight rects hug the sentence's glyphs
      const raw = chain.text.slice(b.startIndex, b.endIndex);
      const lead = raw.length - raw.trimStart().length;
      const trail = raw.length - raw.trimEnd().length;
      const start = b.startIndex + lead;
      const end = b.endIndex - trail;
      if (end <= start) continue;
      const ranges = spanToParts(chain, start, end);
      if (!ranges.length) continue;
      out.push({
        text: chain.text.slice(start, end).replace(/\s+/g, " "),
        parts: ranges,
      });
    }
  }
  return out;
}
