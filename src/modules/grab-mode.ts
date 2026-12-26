/**
 * Grab mode (see specs: grab-mode, text-grab, area-grab): clicks-not-drags
 * capture in the reader.
 *
 * While active: hovering text glows the sentence under the cursor — click
 * grabs it as text, shift-click extends the range from the last text grab.
 * Clicking outside text anchors an area-grab corner; a second click captures
 * the region as a captioned PNG. Esc cancels the pending corner, then exits.
 * On documents without segment geometry, text-snap silently degrades and
 * area grab remains.
 */
import {
  capturePageRegion,
  clearReaderSelection,
  clientToPdfPoint,
  focusedReader,
  getOpenReaders,
  getPageAt,
  getPageLabel,
  getPageEl,
  getReaderDocument,
  getVisiblePageIndex,
  pdfRectToClientRect,
  readerWindow,
  segmentsUnavailable,
} from "../adapter/reader";
import {
  hitTestTarget,
  joinTargetRange,
  type SnapTarget,
} from "../core/targets";
import type { Rect } from "../core/sdt-layout";
import { deliverGrab } from "./deliver-clipboard";
import {
  getPaperRef,
  locateGrab,
  prefetchLocators,
  trail,
  type PaperRef,
} from "./grab-session";
import { registerChord } from "./hotkeys";
import { guard, notify } from "./notify";
import {
  getPageTargets,
  getSegmentsCached,
  textSnapStateFrom,
  warmSegments,
} from "./segment-cache";
import { logError } from "../utils/log";
import { getPref } from "../utils/prefs";

type ReaderInstance = _ZoteroTypes.ReaderInstance;

/** Per-chat-image cap (claude.ai rejects >5 MB images); undershot slightly. */
const MAX_IMAGE_BYTES = 4_800_000;

interface PendingCorner {
  /** First corner in PDF units (origin bottom-left). Client coordinates go
   * stale on scroll/zoom between the two clicks, so the anchor lives on the
   * page and is reconverted to client space at each use. */
  pdfX: number;
  pdfY: number;
  pageIndex: number;
}

/** Smallest region worth grabbing, so a double click doesn't grab a speck. */
const MIN_REGION_PX = 4;

/** Marker for a page whose snap targets are still being computed. */
const PENDING = "pending" as const;

interface GrabState {
  active: boolean;
  pending: PendingCorner | null;
  previewEl: HTMLElement | null;
  buttonEl: HTMLElement | null;
  /** Whether the document has text segments: false = unavailable (no SDT
   * loader or no usable SDT; permanent, hover gate closes), null = unknown
   * — still loading or a transient miss, so hovers keep trying (see
   * textSnapStateFrom). */
  textSnapReady: boolean | null;
  /** Sentence targets per page, filled lazily as pages are hovered. */
  pageTargets: Map<number, SnapTarget[] | typeof PENDING>;
  glowEls: HTMLElement[];
  hoverKey: string;
  /** Target anchoring shift-click range extension. */
  textAnchor: { pageIndex: number; index: number } | null;
  teardown: (() => void)[];
}

const states = new WeakMap<object, GrabState>();

/** Readers with grab mode currently active — iterable for shutdown teardown
 * (the WeakMap alone cannot be iterated). */
const activeReaders = new Set<ReaderInstance>();

function getState(reader: ReaderInstance): GrabState {
  let s = states.get(reader);
  if (!s) {
    s = {
      active: false,
      pending: null,
      previewEl: null,
      buttonEl: null,
      textSnapReady: null,
      pageTargets: new Map(),
      glowEls: [],
      hoverKey: "",
      textAnchor: null,
      teardown: [],
    };
    states.set(reader, s);
  }
  return s;
}

/**
 * Background warm-up so grab-mode activation is instant (spec: grab-mode
 * performance; pref-gated by warmOnOpen). Promise-driven — no polling — and
 * safe to call repeatedly. Once segments land, snap targets for the visible
 * page ±1 are precomputed so the first hover glows without delay.
 */
function warmReader(reader: ReaderInstance) {
  void prefetchLocators(reader);
  void warmSegments(reader, {
    onReady: () => {
      const visible = getVisiblePageIndex(reader);
      if (visible === null) return;
      for (const page of [visible - 1, visible, visible + 1]) {
        if (page >= 0) void getPageTargets(reader, page);
      }
    },
  });
}

export function registerGrabMode() {
  Zotero.Reader.registerEventListener(
    "renderToolbar",
    (event) => {
      const { reader, doc, append } = event;
      const button = doc.createElement("button");
      button.className = "toolbar-button zotero-context-grab-button";
      button.title =
        "Grab mode (Zotero Context): click text to copy it (shift-click " +
        "extends), or click two corners to copy a region; Esc cancels a " +
        "pending corner, then exits (Ctrl+Alt+G toggles)";
      button.textContent = "⌖";
      button.style.fontSize = "16px";
      button.addEventListener("click", () => {
        toggleGrabMode(reader, button);
      });
      append(button);
      getState(reader).buttonEl = button;
      if (getPref("warmOnOpen")) warmReader(reader);
    },
    addon.data.config.addonID,
  );

  // Toggle hotkey for the focused reader tab (hold-semantics pref is backlog)
  registerChord("g", () => {
    const reader = focusedReader();
    if (reader) toggleGrabMode(reader);
  });

  // renderToolbar has already fired for readers open before a mid-session
  // plugin (re)load — sweep them so they warm too
  if (getPref("warmOnOpen")) {
    for (const reader of getOpenReaders()) warmReader(reader);
  }
}

/** Deactivate grab mode everywhere, or just in one window — called on plugin
 * shutdown so no capture listeners survive on reader documents (they'd
 * otherwise swallow clicks until the tab closes). */
export function deactivateAllGrabModes(win?: Window) {
  for (const reader of [...activeReaders]) {
    if (win && readerWindow(reader) !== win) continue;
    const state = states.get(reader);
    if (!state?.active) continue;
    try {
      deactivate(reader, state);
      syncButton(state);
    } catch (e) {
      // Its tab was closed with grab mode on, so its button is a dead object
      logError("deactivateAllGrabModes", e);
    }
  }
}

function toggleGrabMode(reader: ReaderInstance, button?: HTMLElement | null) {
  const state = getState(reader);
  if (button) state.buttonEl = button;
  if (state.active) {
    deactivate(reader, state);
  } else {
    activate(reader, state);
  }
  syncButton(state);
}

function syncButton(state: GrabState) {
  if (!state.buttonEl) return;
  state.buttonEl.style.backgroundColor = state.active
    ? "var(--color-accent, #4072e5)"
    : "";
}

function activate(reader: ReaderInstance, state: GrabState) {
  const doc = getReaderDocument(reader);
  const root = doc?.documentElement as HTMLElement | null;
  const body = doc?.body;
  if (!doc || !root || !body) {
    notify("Grab mode unavailable in this reader", false);
    return;
  }
  state.active = true;
  state.pending = null;
  state.hoverKey = "";
  state.pageTargets.clear(); // recompute; pages may have rendered since
  activeReaders.add(reader);
  state.teardown.push(() => activeReaders.delete(reader));

  // Warm caches so grab-time work is instant (locating a grab must never
  // delay delivery — spec: grab-provenance)
  void prefetchLocators(reader);
  void getSegmentsCached(reader)
    .then((segments) => {
      if (!state.active) return;
      state.textSnapReady = textSnapStateFrom(
        segments,
        segmentsUnavailable(reader),
      );
      if (segments) {
        // Snap readiness needs no announcement — the hover glow shows it.
        // First hover must not wait on target computation: precompute the
        // visible page ±1 (the rest fill lazily per hover)
        const visible = getVisiblePageIndex(reader);
        if (visible !== null) {
          for (const page of [visible - 1, visible, visible + 1]) {
            if (page >= 0) ensurePageTargets(reader, state, page);
          }
        }
      } else if (state.textSnapReady === false) {
        notify(
          "Text snap unavailable on this document — area grab still works",
          false,
        );
      }
      // Transient miss (textSnapReady left null): stay quiet — the lazy
      // target path retries on hover and snap activates when segments land
    })
    .catch((e: unknown) => {
      logError("segment load", e);
    });

  root.style.cursor = "crosshair";
  state.teardown.push(() => {
    root.style.cursor = "";
  });

  const preview = doc.createElement("div");
  Object.assign(preview.style, {
    position: "fixed",
    border: "2px dashed #4072e5",
    background: "rgba(64,114,229,0.08)",
    pointerEvents: "none",
    zIndex: "99999",
    display: "none",
  });
  body.appendChild(preview);
  state.previewEl = preview;
  state.teardown.push(() => {
    preview.remove();
    state.previewEl = null;
  });
  state.teardown.push(() => {
    clearGlow(state);
  });

  const onClick = (ev: MouseEvent) => {
    ev.preventDefault();
    ev.stopPropagation();
    clearReaderSelection(reader);
    void guard("Grab", () => handleClick(reader, state, ev));
  };
  // The reader starts its own selection on window-capture pointer events,
  // which we cannot preempt — so swallow what we can over pages and clear
  // the reader's selection right after it appears (mouseup + click).
  const onMouseDownUp = (ev: MouseEvent) => {
    if (getPageAt(reader, ev.clientX, ev.clientY)) {
      ev.preventDefault();
      ev.stopPropagation();
      if (ev.type === "mouseup") clearReaderSelection(reader);
    }
  };
  const onMove = (ev: MouseEvent) => {
    if (state.pending) {
      updatePreview(reader, state, ev);
    } else {
      updateHover(reader, state, ev);
    }
  };
  const onScroll = () => {
    clearGlow(state);
  };
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key !== "Escape") return;
    ev.preventDefault();
    ev.stopPropagation();
    if (state.pending) {
      clearPending(state);
    } else {
      deactivate(reader, state);
      syncButton(state);
    }
  };
  doc.addEventListener("click", onClick, true);
  doc.addEventListener("mousedown", onMouseDownUp, true);
  doc.addEventListener("mouseup", onMouseDownUp, true);
  doc.addEventListener("mousemove", onMove, true);
  doc.addEventListener("scroll", onScroll, true);
  doc.addEventListener("keydown", onKey, true);
  state.teardown.push(() => {
    doc.removeEventListener("click", onClick, true);
    doc.removeEventListener("mousedown", onMouseDownUp, true);
    doc.removeEventListener("mouseup", onMouseDownUp, true);
    doc.removeEventListener("mousemove", onMove, true);
    doc.removeEventListener("scroll", onScroll, true);
    doc.removeEventListener("keydown", onKey, true);
  });

  // Drop any pre-existing selection so it can't anchor shift-clicks
  doc.defaultView?.getSelection()?.removeAllRanges();
  clearReaderSelection(reader);
  // No activation toast: the crosshair cursor and tinted toolbar button
  // signal the mode; usage hints live in the button tooltip
}

function deactivate(reader: ReaderInstance, state: GrabState) {
  state.active = false;
  state.pending = null;
  state.hoverKey = "";
  state.textAnchor = null;
  for (const fn of state.teardown.splice(0)) {
    // Each teardown step runs even if an earlier one fails — a partial
    // teardown would leave capture listeners on the reader document
    try {
      fn();
    } catch (e) {
      logError("grab-mode teardown", e);
    }
  }
}

function clearPending(state: GrabState) {
  state.pending = null;
  if (state.previewEl) state.previewEl.style.display = "none";
}

function clearGlow(state: GrabState) {
  for (const el of state.glowEls.splice(0)) el.remove();
  state.hoverKey = "";
}

/**
 * Current client-space position of the pending corner (tracks scroll/zoom),
 * with the freshly-resolved page element — the one stored at click time can
 * be replaced when pdf.js re-renders. Null when the anchor's page is not
 * mounted right now.
 */
function pendingClientPoint(
  reader: ReaderInstance,
  state: GrabState,
): { x: number; y: number; pageEl: Element } | null {
  if (!state.pending) return null;
  const { pdfX, pdfY, pageIndex } = state.pending;
  const pageEl = getPageEl(reader, pageIndex);
  if (!pageEl) return null;
  const r = pdfRectToClientRect(reader, pageEl, pageIndex, [
    pdfX,
    pdfY,
    pdfX,
    pdfY,
  ]);
  return r ? { x: r.left, y: r.top, pageEl } : null;
}

function updatePreview(
  reader: ReaderInstance,
  state: GrabState,
  ev: MouseEvent,
) {
  if (!state.pending || !state.previewEl) return;
  const p = pendingClientPoint(reader, state);
  if (!p) {
    // Anchor page scrolled out of the render window — the preview reappears
    // when it mounts again; the anchor itself stays valid
    state.previewEl.style.display = "none";
    return;
  }
  Object.assign(state.previewEl.style, {
    display: "block",
    left: `${Math.min(p.x, ev.clientX)}px`,
    top: `${Math.min(p.y, ev.clientY)}px`,
    width: `${Math.abs(ev.clientX - p.x)}px`,
    height: `${Math.abs(ev.clientY - p.y)}px`,
  });
}

/** Kick off lazy snap-target computation for a page (no-op when computed or
 * already in flight). Serves both the hover path and the visible ±1 warm
 * prefetch at activation. */
function ensurePageTargets(
  reader: ReaderInstance,
  state: GrabState,
  pageIndex: number,
) {
  if (state.pageTargets.has(pageIndex)) return;
  state.pageTargets.set(pageIndex, PENDING);
  getPageTargets(reader, pageIndex)
    .then((computed) => {
      if (!state.active) return;
      if (computed) {
        state.pageTargets.set(pageIndex, computed);
        // Segments may land via this hover path rather than activation's
        state.textSnapReady ??= true;
      } else {
        state.pageTargets.delete(pageIndex); // retry on next hover
        // The activation-time fetch can race the reader view; if the
        // segments turn out unavailable once the view exists, close the
        // gate here (mirroring activation) — otherwise every hover keeps
        // re-requesting targets that will never come
        if (state.textSnapReady === null && segmentsUnavailable(reader)) {
          state.textSnapReady = false;
          notify(
            "Text snap unavailable on this document — area grab still works",
            false,
          );
        }
      }
    })
    .catch((e: unknown) => {
      state.pageTargets.delete(pageIndex);
      logError(`page targets (p${pageIndex})`, e);
    });
}

type TargetHit =
  | { kind: "hit"; index: number; pageIndex: number; pageEl: Element }
  | { kind: "pending"; pageIndex: number }
  | { kind: "none" };

function targetAt(
  reader: ReaderInstance,
  state: GrabState,
  clientX: number,
  clientY: number,
): TargetHit {
  if (state.textSnapReady === false) return { kind: "none" };
  const hit = getPageAt(reader, clientX, clientY);
  if (!hit) return { kind: "none" };
  const targets = state.pageTargets.get(hit.pageIndex);
  if (targets === undefined) {
    ensurePageTargets(reader, state, hit.pageIndex);
    return { kind: "pending", pageIndex: hit.pageIndex };
  }
  if (targets === PENDING) return { kind: "pending", pageIndex: hit.pageIndex };
  const point = clientToPdfPoint(
    reader,
    hit.pageEl,
    hit.pageIndex,
    clientX,
    clientY,
  );
  if (!point) return { kind: "none" };
  const index = hitTestTarget(targets, point);
  return index >= 0
    ? { kind: "hit", index, pageIndex: hit.pageIndex, pageEl: hit.pageEl }
    : { kind: "none" };
}

function updateHover(reader: ReaderInstance, state: GrabState, ev: MouseEvent) {
  const hit = targetAt(reader, state, ev.clientX, ev.clientY);
  if (hit.kind !== "hit") {
    if (state.hoverKey) clearGlow(state);
    return;
  }
  const key = `${hit.pageIndex}:${hit.index}`;
  if (key === state.hoverKey) return;
  clearGlow(state);
  state.hoverKey = key;

  const doc = getReaderDocument(reader);
  const targets = state.pageTargets.get(hit.pageIndex);
  const target = targets === PENDING ? undefined : targets?.[hit.index];
  if (!doc?.body || !target) return;
  for (const rect of target.rects) {
    const client = pdfRectToClientRect(reader, hit.pageEl, hit.pageIndex, rect);
    if (!client) continue;
    // Halo inset: the glow reads better slightly larger than the text box
    const glow = overlayEl(
      doc,
      {
        left: client.left - 2,
        top: client.top - 2,
        width: client.width + 4,
        height: client.height + 4,
      },
      { background: "rgba(64,114,229,0.18)" },
    );
    doc.body.appendChild(glow);
    state.glowEls.push(glow);
  }
}

interface OverlayRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Fixed-position overlay div, shared by the hover glow and the grab flash
 * so their placement/stacking behavior cannot drift apart. */
function overlayEl(
  doc: Document,
  rect: OverlayRect,
  style: Readonly<Record<string, string>>,
): HTMLElement {
  const el = doc.createElement("div");
  Object.assign(
    el.style,
    {
      position: "fixed",
      left: `${rect.left}px`,
      top: `${rect.top}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
      borderRadius: "3px",
      pointerEvents: "none",
      zIndex: "99998",
    },
    style,
  );
  return el;
}

/** Fade duration of the grab-confirmation flash. */
const FLASH_FADE_MS = 300;
/** DOM lifetime of a flash: the fade plus headroom for it to finish. */
const FLASH_REMOVE_MS = FLASH_FADE_MS + 150;

/**
 * Brief in-place dim flash confirming a successful grab — the quiet
 * replacement for the "copied" toasts. A translucent darkening (rather than
 * a light burst) stays comfortable for night reading. Self-removing on a
 * window-scoped timer (which dies with the document, so a tab closed
 * mid-fade cannot fire removal against a dead wrapper): no teardown
 * bookkeeping, and a flash outliving deactivation by <0.5s is harmless.
 */
function flashRects(doc: Document, rects: readonly OverlayRect[]): void {
  const body = doc.body;
  const win = doc.defaultView;
  if (!body || !win || rects.length === 0) return;
  const els = rects.map((rect) =>
    overlayEl(doc, rect, {
      background: "rgba(0,0,0,0.25)",
      transition: `opacity ${FLASH_FADE_MS}ms ease-out`,
    }),
  );
  for (const el of els) body.appendChild(el);
  // A transition needs a computed "before" style to animate from; reading
  // opacity here computes it before the change below
  // eslint-disable-next-line @typescript-eslint/no-unused-expressions
  if (els[0]) win.getComputedStyle(els[0])?.opacity;
  for (const el of els) el.style.opacity = "0";
  win.setTimeout(() => {
    for (const el of els) el.remove();
  }, FLASH_REMOVE_MS);
}

/** The reader's paper, or null (with a user notice) when unresolvable. */
function resolvePaper(reader: ReaderInstance): PaperRef | null {
  const paper =
    typeof reader.itemID === "number" ? getPaperRef(reader.itemID) : null;
  if (!paper) notify("Grab failed: could not resolve item", false);
  return paper;
}

async function handleClick(
  reader: ReaderInstance,
  state: GrabState,
  ev: MouseEvent,
) {
  // A pending corner always completes (or restarts) the area capture
  if (state.pending) {
    await handleAreaClick(reader, state, ev);
    return;
  }
  let textHit = targetAt(reader, state, ev.clientX, ev.clientY);
  if (textHit.kind === "pending" && state.textSnapReady === true) {
    // Sentences are loaded but this page's targets aren't cached yet (it
    // hasn't been hovered): compute them, then hit-test again, so a click on
    // text grabs the sentence instead of starting an area corner
    const { pageIndex } = textHit;
    const computed = await getPageTargets(reader, pageIndex).catch(
      (e: unknown) => {
        logError(`page targets (p${pageIndex})`, e);
        return null;
      },
    );
    if (!state.active) return;
    if (computed) state.pageTargets.set(pageIndex, computed);
    textHit = targetAt(reader, state, ev.clientX, ev.clientY);
  }
  // A still-"pending" hit falls through to area grab: Zotero may still be
  // building the document's structured text, and that must not block area
  // grab
  if (textHit.kind === "hit") {
    await handleTextClick(reader, state, ev, textHit);
    return;
  }
  await handleAreaClick(reader, state, ev);
}

async function handleTextClick(
  reader: ReaderInstance,
  state: GrabState,
  ev: MouseEvent,
  hit: { index: number; pageIndex: number },
) {
  const cachedTargets = state.pageTargets.get(hit.pageIndex);
  const targets = cachedTargets === PENDING ? undefined : cachedTargets;
  if (!targets?.length) return;
  const index = hit.index;
  // Shift-extension works within one page; a cross-page shift grabs singly
  const anchor =
    ev.shiftKey &&
    state.textAnchor !== null &&
    state.textAnchor.pageIndex === hit.pageIndex
      ? state.textAnchor.index
      : index;
  if (!ev.shiftKey) {
    state.textAnchor = { pageIndex: hit.pageIndex, index };
  }

  const lo = Math.min(anchor, index);
  const text = joinTargetRange(targets, anchor, index);
  if (!text) return;

  // Resolve everything that can bail BEFORE appending to the trail, so a
  // failed grab never burns the first-for-paper citation flag
  const doc = getReaderDocument(reader);
  const paper = resolvePaper(reader);
  if (!doc || !paper) return;

  // lo = min(anchor, index) ≤ index, and index is an in-bounds
  // hitTestTarget result on this same targets array
  const first = targets[lo]!;
  const pageIndex = first.pageIndex;
  const line = first.rects[0];
  // Only the section: a quoted caption already names its figure
  const section = line && (await locateGrab(reader, pageIndex, line)).section;
  const { grab, isFirstForPaper } = trail.append({
    ts: Date.now(),
    kind: "text",
    text,
    source: {
      paperId: paper.paperId,
      pageIndex,
      pageLabel: getPageLabel(reader, pageIndex),
      section,
    },
  });
  await deliverGrab(doc, grab, isFirstForPaper, paper.info);
  // Confirm in place: flash the whole grabbed range (fires only after the
  // clipboard delivery above, so success is what it signals). Reproject
  // through a freshly-resolved page element: pdf.js can recycle the page
  // div during the awaits above (the pendingClientPoint hazard), and a
  // stale element would yield no rects — skip when the page is unmounted.
  const pageEl = getPageEl(reader, hit.pageIndex);
  if (!pageEl) return;
  const hi = Math.max(anchor, index);
  const clientRects: OverlayRect[] = [];
  for (let i = lo; i <= hi; i++) {
    for (const rect of targets[i]?.rects ?? []) {
      const client = pdfRectToClientRect(reader, pageEl, hit.pageIndex, rect);
      if (client) clientRects.push(client);
    }
  }
  flashRects(doc, clientRects);
}

async function handleAreaClick(
  reader: ReaderInstance,
  state: GrabState,
  ev: MouseEvent,
) {
  const hit = getPageAt(reader, ev.clientX, ev.clientY);
  if (!hit) {
    clearPending(state);
    return;
  }
  if (!state.pending || hit.pageIndex !== state.pending.pageIndex) {
    // First corner, or restart on a different page — anchor it on the page
    const pdf = clientToPdfPoint(
      reader,
      hit.pageEl,
      hit.pageIndex,
      ev.clientX,
      ev.clientY,
    );
    if (!pdf) {
      clearPending(state);
      return;
    }
    clearGlow(state);
    state.pending = { pdfX: pdf.x, pdfY: pdf.y, pageIndex: hit.pageIndex };
    updatePreview(reader, state, ev);
    return;
  }

  // Second corner: reconvert the anchor to the CURRENT client space, so a
  // scroll or zoom between the clicks cannot shift the captured region
  const pageIndex = state.pending.pageIndex;
  const anchor = pendingClientPoint(reader, state);
  clearPending(state);
  if (!anchor) {
    notify("Grab failed: could not render region", false);
    return;
  }
  const pageEl = anchor.pageEl;
  const rect = {
    left: Math.min(anchor.x, ev.clientX),
    top: Math.min(anchor.y, ev.clientY),
    width: Math.abs(ev.clientX - anchor.x),
    height: Math.abs(ev.clientY - anchor.y),
  };

  // Convert the region to PDF space NOW: the awaits below can span a scroll
  // or zoom, and the click-time client rect would go stale (the same hazard
  // the anchor reprojection above guards)
  const pdfA = clientToPdfPoint(reader, pageEl, pageIndex, rect.left, rect.top);
  const pdfB = clientToPdfPoint(
    reader,
    pageEl,
    pageIndex,
    rect.left + rect.width,
    rect.top + rect.height,
  );

  const region: Rect | null = pdfA &&
    pdfB && [
      Math.min(pdfA.x, pdfB.x),
      Math.min(pdfA.y, pdfB.y),
      Math.max(pdfA.x, pdfB.x),
      Math.max(pdfA.y, pdfB.y),
    ];

  // Resolve everything that can bail BEFORE appending to the trail
  const png =
    region && Math.min(rect.width, rect.height) >= MIN_REGION_PX
      ? await capturePageRegion(reader, pageIndex, region, MAX_IMAGE_BYTES)
      : null;
  if (!region || !png) {
    notify("Grab failed: could not render region", false);
    return;
  }
  const doc = getReaderDocument(reader);
  const paper = resolvePaper(reader);
  if (!doc || !paper) return;

  const { grab, isFirstForPaper } = trail.append({
    ts: Date.now(),
    kind: "image",
    imageDataUrl: png,
    source: {
      paperId: paper.paperId,
      pageIndex,
      pageLabel: getPageLabel(reader, pageIndex),
      ...(await locateGrab(reader, pageIndex, region)),
    },
  });
  await deliverGrab(doc, grab, isFirstForPaper, paper.info);
  // Confirm in place: reproject the captured region to the CURRENT client
  // space through a freshly-resolved page element; skip when unmounted
  const flashPageEl = getPageEl(reader, pageIndex);
  if (!flashPageEl) return;
  const client = pdfRectToClientRect(reader, flashPageEl, pageIndex, region);
  if (client) flashRects(doc, [client]);
}
