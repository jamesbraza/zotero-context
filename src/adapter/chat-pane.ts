/**
 * claude.ai beside the PDF (add-chat-links design D5; spec: chat-pane). The
 * only code that knows the reader tab's private layout (`_tabContainer`) and
 * claude.ai's page structure. Failures return null/false, like the reader
 * adapter, so callers can fall back to the clipboard intro.
 *
 * Layout: Zotero 10's reader tab container holds `[browser.reader, popupset]`.
 * The splitter and pane go right after `browser.reader`, not at the end: a
 * splitter resizes its nearest neighbors, and after the popupset it would hand
 * the width the pane gives up to the popupset, leaving a grey gap.
 *
 * Safety: the pane is a remote content <browser> (with Fission, its own
 * isolated `https://claude.ai` content process), so the page can't reach
 * Zotero. Page operations run from a frame script in a sandbox whose
 * principal is the page's, so nothing privileged runs in the page and page
 * CSP doesn't apply. The script ships as a `data:` URI because content
 * processes can't load the plugin's chrome/resource files (spike S1).
 */
import { logError } from "../utils/log";
import { getOpenReaders } from "./reader";

declare const Services: any;
declare const Components: any;

type ReaderInstance = _ZoteroTypes.ReaderInstance;

interface PaneOptions {
  /** Kept at the pane's last width, for rebuilding it in another window. */
  width: number;
  onClose: () => void;
  onResize: (w: number) => void;
}

/** The pane's elements, which are rebuilt when its tab changes windows. */
interface PaneParts {
  splitter: Element;
  container: HTMLElement;
  /** The reader's PDF browser, the splitter's left neighbor. */
  readerBrowser: Element | null;
  title: Element;
  browser: any;
}

export interface ChatPane extends PaneParts {
  reader: ReaderInstance;
  opts: PaneOptions;
  /** Keeps progress listeners alive (they're held weakly). */
  listeners: Set<object>;
  /** The document current before the last loadInPane, so fills wait for
   * the new one instead of acting on the page being replaced. */
  previousDocument?: unknown;
  /** The last loadInPane, to repeat if the page can't move with its tab. */
  requested?: { url: string; triggeringPrincipal?: unknown };
  /** Whether a move broke the pane, rather than anyone closing it. */
  lostInMove?: boolean;
}

const panes = new Map<ReaderInstance, ChatPane>();
const scriptedManagers = new WeakSet<object>();

/** Fills waiting for the page's reply, by ID. Kept apart from the message
 * manager they were sent through, which a pane loses when it moves. */
const fills = new Map<
  string,
  { pane: ChatPane; finish: (result: FillResult) => void }
>();

const MSG_FILL = "zotero-context:fill";
const MSG_FILL_RESULT = "zotero-context:fill-result";

/** Runs in the page's sandbox: wait for claude.ai's editor, attach the PDF
 * through the page's own file input, then type the intro. */
const FILL_SOURCE = `(async () => {
  const { bytes, fileName, text, timeoutMs } = zcArgs;
  const deadline = Date.now() + timeoutMs;
  const find = () => document.querySelector('.ProseMirror[contenteditable="true"]');
  let editor = find();
  while (!editor && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    editor = find();
  }
  if (!editor) return "no-editor";
  if (bytes) {
    const input = document.querySelector('input[type=file][data-testid="file-upload"]');
    if (!input) return "no-file-input";
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], fileName, { type: "application/pdf" }));
    input.files = dt.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }
  editor.focus();
  if (document.execCommand("insertText", false, text)) return "ok";
  // insertText needs keyboard focus; without it, write paragraphs into the
  // editor's DOM, which ProseMirror's DOM observer reads back into its state
  const paragraphs = text.split("\\n").map((line) => {
    const p = document.createElement("p");
    if (line) p.textContent = line;
    else p.append(document.createElement("br"));
    return p;
  });
  editor.replaceChildren(...paragraphs);
  editor.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
  return editor.textContent.includes(text.split("\\n")[0]) ? "ok" : "insert-refused";
})()`;

const FRAME_SCRIPT = `
addMessageListener(${JSON.stringify(MSG_FILL)}, async (msg) => {
  const { id, ...args } = msg.data;
  let result = "error";
  const win = content;
  const sb = Cu.Sandbox(win, { sandboxPrototype: win, wantXrays: false, sameZoneAs: win });
  try {
    sb.zcArgs = Cu.cloneInto(args, sb);
    result = String(await Cu.evalInSandbox(${JSON.stringify(FILL_SOURCE)}, sb));
  } catch (e) {
    result = "error: " + String(e);
  }
  try { Cu.nukeSandbox(sb); } catch (e) {}
  sendAsyncMessage(${JSON.stringify(MSG_FILL_RESULT)}, { id, result });
});`;

// claude.ai has a drag handle of its own a few px inside the page (its sidebar
// edge), so the splitter has to be easy to hit and to tell apart from it.
// Zotero makes splitters here 5px wide and transparent.
// claude.ai drops its handle when the pane is 700px wide or narrower, as does
// claude-code-plans, a third-party web UI similar to claude.ai/code:
// https://github.com/motlin/claude-code-plans/blob/8bf4db514569078b883d2256b1b95de87f3803ce/src/lib/use-phone-sheet.ts#L17-L21
const SPLITTER_WIDTH_PX = 8;
const SPLITTER_CSS = `
.zotero-context-chat-splitter:hover,
.zotero-context-chat-splitter[state="dragging"] {
  background: var(--fill-quarternary, rgba(128, 128, 128, 0.2)) !important;
}`;

function tabContainer(reader: ReaderInstance): Element | null {
  const container = (reader as unknown as { _tabContainer?: Element })
    ._tabContainer;
  return container?.isConnected ? container : null;
}

export function getPane(reader: ReaderInstance): ChatPane | null {
  const pane = panes.get(reader);
  if (pane && !pane.container.isConnected) {
    panes.delete(reader);
    return null;
  }
  return pane ?? null;
}

function createPaneBrowser(doc: Document): any {
  const browser = (
    doc as Document & { createXULElement: (tag: string) => Element }
  ).createXULElement("browser");
  for (const [k, v] of Object.entries({
    type: "content",
    remote: "true",
    remoteType: "web",
    maychangeremoteness: "true",
    messagemanagergroup: "browsers",
    flex: "1",
  })) {
    browser.setAttribute(k, v);
  }
  return browser;
}

/** Build the pane's elements and put them to the right of the PDF in `host`. */
function buildPane(host: Element, opts: PaneOptions): PaneParts {
  const doc = host.ownerDocument as Document & {
    createXULElement: (tag: string) => Element;
  };

  const splitter = doc.createXULElement("splitter");
  splitter.setAttribute("resizebefore", "closest");
  splitter.setAttribute("resizeafter", "closest");
  splitter.classList.add("zotero-context-chat-splitter");
  (splitter as HTMLElement).style.minWidth = `${String(SPLITTER_WIDTH_PX)}px`;
  const splitterStyle = doc.createElement("style");
  splitterStyle.textContent = SPLITTER_CSS;
  splitter.append(splitterStyle);

  const container = doc.createXULElement("vbox") as unknown as HTMLElement;
  container.classList.add("zotero-context-chat-pane");
  container.style.width = `${String(opts.width)}px`;
  container.style.minWidth = "280px";

  const header = doc.createXULElement("hbox") as unknown as HTMLElement;
  header.setAttribute("align", "center");
  header.style.padding = "2px 6px";
  header.style.borderBottom = "1px solid var(--fill-quinary, #ddd)";
  const title = doc.createXULElement("label");
  title.setAttribute("flex", "1");
  title.setAttribute("crop", "end");
  title.setAttribute("value", "claude.ai");
  const close = doc.createElement("button");
  close.textContent = "×";
  close.title = "Close claude.ai pane";
  close.style.cssText =
    "border:none;background:none;font-size:16px;cursor:pointer";
  close.addEventListener("click", opts.onClose);
  header.append(title, close);

  const browser = createPaneBrowser(doc);
  container.append(header, browser);

  splitter.addEventListener("mouseup", () => {
    opts.width = Math.round(container.getBoundingClientRect().width);
    opts.onResize(opts.width);
  });

  // Last, so that a throw above leaves nothing in the tab
  const readerBrowser = host.querySelector(":scope > browser.reader");
  if (readerBrowser) readerBrowser.after(splitter, container);
  else host.append(splitter, container);
  return { splitter, container, readerBrowser, title, browser };
}

/**
 * Add the pane (splitter + header + browser) to the right of the PDF. Idempotent.
 */
export function mountPane(
  reader: ReaderInstance,
  opts: PaneOptions,
): ChatPane | null {
  const existing = getPane(reader);
  if (existing) return existing;
  try {
    const host = tabContainer(reader);
    if (!host) return null;
    const paneOpts = { ...opts };
    const pane: ChatPane = {
      reader,
      opts: paneOpts,
      listeners: new Set(),
      ...buildPane(host, paneOpts),
    };
    panes.set(reader, pane);
    return pane;
  } catch (e) {
    logError("mountPane", e);
    return null;
  }
}

/**
 * Move the pages of panes whose reader tab is now in another window (Zotero
 * 11). Zotero moves only the PDF and then removes the old tab, pane and all,
 * so this has to run before that: synchronously in the new tab's "select"
 * notification, by which time the reader has its new tab container.
 */
export function followMovedTabs(): void {
  for (const pane of [...panes.values()]) {
    const host = tabContainer(pane.reader);
    if (host && pane.container.parentElement !== host) movePane(pane, host);
  }
}

/**
 * Rebuild a pane in another tab container and hand it the live page, so text
 * typed and not sent survives. If Firefox won't hand it over, load the same
 * URL instead. Never throws (Zotero is mid-move) and never leaves a pane to
 * retry: a refused swap can leave both browsers unusable.
 */
function movePane(pane: ChatPane, host: Element): void {
  const { splitter, container, browser: old } = pane;
  let next: PaneParts | null = null;
  try {
    const { browsingContext } = old;
    const current = browsingContext?.currentWindowGlobal;
    const committed = current && current !== pane.previousDocument;
    const requested = pane.requested && {
      ...pane.requested,
      // Read now: a refused swap still exchanges the browsers' URLs
      ...(committed && { url: String(old.currentURI?.spec) }),
    };
    const scripted = scriptedManagers.has(old.messageManager);
    pane.opts.width =
      Math.round(container.getBoundingClientRect().width) || pane.opts.width;
    // Or the page would go on thinking it has the keyboard
    if (old.ownerDocument.activeElement === old) old.blur();

    next = buildPane(host, pane.opts);
    next.title.setAttribute("value", pane.title.getAttribute("value") ?? "");
    // swapDocShells doesn't report a refusal, so check that the page arrived
    old.swapDocShells(next.browser);
    const id: unknown = browsingContext?.id;
    const moved = id !== undefined && next.browser.browsingContext?.id === id;
    if (!moved) {
      const fresh = createPaneBrowser(host.ownerDocument as Document);
      next.browser.replaceWith(fresh);
      next.browser = fresh;
    }
    // The same object, which watchers and callers hold on to
    Object.assign(pane, next);

    if (moved) {
      // The frame script moved with the page, and a second copy would fill
      // the chat box twice. Replies now reach the new message manager
      if (scripted) listenForFills(pane.browser.messageManager);
    } else {
      logError("movePane", new Error("page not moved; reloading it"));
      finishFills(pane, "moved");
      for (const listener of pane.listeners) watchLocation(pane, listener);
      if (requested) {
        loadInPane(pane, requested.url, requested.triggeringPrincipal);
      }
    }
  } catch (e) {
    logError("movePane", e);
    next?.splitter.remove();
    next?.container.remove();
    panes.delete(pane.reader);
    pane.lostInMove = true;
    finishFills(pane, "gone");
  }
  splitter.remove();
  container.remove();
}

const tabGuards = new Map<Window, () => void>();

/**
 * Stop Zotero from unloading a window's reader tabs while they show a pane.
 * It does that to background tabs to save memory (all but the 5 used last, and
 * any unused for a day), which would delete the page and text not yet sent.
 */
export function keepPaneTabsLoaded(win: Window): void {
  const tabs = (win as any).Zotero_Tabs;
  if (tabGuards.has(win) || typeof tabs?.canUnload !== "function") return;
  const original = tabs.canUnload;
  const canUnload = (id: string) =>
    !getPanes(win).some((p) => p.reader.tabID === id && getPane(p.reader)) &&
    original.call(tabs, id);
  tabs.canUnload = canUnload;
  tabGuards.set(win, () => {
    // If another plugin has wrapped ours since, leave it: with no panes, it
    // only passes calls on
    if (tabs.canUnload === canUnload) tabs.canUnload = original;
  });
}

/** Undo keepPaneTabsLoaded everywhere, or just in one window. */
export function releasePaneTabs(win?: Window): void {
  for (const [w, undo] of [...tabGuards]) {
    if (win && w !== win) continue;
    tabGuards.delete(w);
    undo();
  }
}

export function unmountPane(reader: ReaderInstance): void {
  const pane = panes.get(reader);
  panes.delete(reader);
  if (!pane) return;
  finishFills(pane, "gone");
  try {
    pane.listeners.clear();
    pane.splitter.remove();
    pane.container.remove();
    // The splitter fixes a width on the PDF browser; drop it so the PDF fills
    // the tab again
    pane.readerBrowser?.removeAttribute("width");
    (pane.readerBrowser as HTMLElement | null)?.style.removeProperty("width");
  } catch (e) {
    logError("unmountPane", e);
  }
}

/** The window a pane was mounted in, even once its tab has closed or moved. */
export function paneWindow(pane: ChatPane): Window | null {
  return pane.container.ownerDocument?.defaultView ?? null;
}

/** The mounted panes, or just those in one window. */
export function getPanes(win?: Window): ChatPane[] {
  return [...panes.values()].filter((pane) => !win || paneWindow(pane) === win);
}

export function setPaneTitle(pane: ChatPane, text: string): void {
  pane.title.setAttribute("value", text || "claude.ai");
}

/**
 * Navigate the pane. `triggeringPrincipal` defaults to a null principal;
 * tests pass the system principal to load `data:` fixtures, since Firefox
 * blocks content-triggered top-level `data:` navigations (the fixture's own
 * document still gets an unprivileged null principal).
 */
export function loadInPane(
  pane: ChatPane,
  url: string,
  triggeringPrincipal?: unknown,
): boolean {
  try {
    pane.previousDocument = pane.browser.browsingContext?.currentWindowGlobal;
    pane.requested = { url, triggeringPrincipal };
    pane.browser.loadURI(Services.io.newURI(url), {
      triggeringPrincipal:
        triggeringPrincipal ??
        Services.scriptSecurityManager.createNullPrincipal({}),
    });
    return true;
  } catch (e) {
    logError("loadInPane", e);
    return false;
  }
}

const sleep = (ms: number) =>
  new Promise<void>((r) => {
    setTimeout(r, ms);
  });

/** Wait until the pane shows a document from `origin` that has loaded. Says
 * why not otherwise, as a FillResult. */
async function waitForDocument(
  pane: ChatPane,
  origin: string,
  timeoutMs: number,
): Promise<"ok" | "gone" | "no-document"> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (getPane(pane.reader) !== pane) return "gone";
    const spec: string = pane.browser.currentURI?.spec ?? "";
    const loading: boolean =
      pane.browser.webProgress?.isLoadingDocument ?? true;
    const current = pane.browser.browsingContext?.currentWindowGlobal;
    const replaced = !current || current !== pane.previousDocument;
    if (
      replaced &&
      spec.startsWith(origin) &&
      !loading &&
      pane.browser.messageManager
    ) {
      return "ok";
    }
    await sleep(200);
  }
  return "no-document";
}

/** "ok", or why filling failed: "no-document", "no-editor" (e.g. signed
 * out), "no-file-input", "insert-refused", "timeout", "closed" (the pane was),
 * "moved" (its tab was, and the page didn't survive it), or "error: …". */
export type FillResult = string;

const onFillResult = (msg: { data: { id: string; result: string } }) => {
  fills.get(msg.data.id)?.finish(msg.data.result);
};

/** Receive fill results through a message manager with the frame script. */
function listenForFills(mm: any): void {
  mm.addMessageListener(MSG_FILL_RESULT, onFillResult);
  scriptedManagers.add(mm);
}

function finishFills(pane: ChatPane, result: FillResult): void {
  for (const fill of [...fills.values()]) {
    if (fill.pane === pane) fill.finish(result);
  }
}

const REOPEN_TIMEOUT_MS = 5_000;

/**
 * Why a pane went away mid-fill. Zotero closes a tab that is moved while its
 * PDF is still loading and opens the paper anew in the other window, which
 * only differs from closing the tab in that a reader appears for it.
 */
async function whyGone(
  pane: ChatPane,
  readersBefore: Set<ReaderInstance>,
): Promise<"closed" | "moved"> {
  if (pane.lostInMove) return "moved";
  if (getOpenReaders().includes(pane.reader)) return "closed";
  const { itemID } = pane.reader;
  const deadline = Date.now() + REOPEN_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (
      getOpenReaders().some((r) => r.itemID === itemID && !readersBefore.has(r))
    ) {
      return "moved";
    }
    await sleep(200);
  }
  return "closed";
}

/**
 * Put the PDF and intro into claude.ai's chat box. Anything but "ok" means
 * the page wasn't ready or changed shape, so the caller falls back.
 */
export async function fillChatBox(
  pane: ChatPane,
  args: { bytes: Uint8Array | null; fileName: string; text: string },
  opts: { origin?: string; timeoutMs?: number } = {},
): Promise<FillResult> {
  const readersBefore = new Set(getOpenReaders());
  const result = await tryFill(pane, args, opts);
  return result === "gone" ? whyGone(pane, readersBefore) : result;
}

/** fillChatBox, but "gone" if the pane went away for whatever reason. */
async function tryFill(
  pane: ChatPane,
  args: { bytes: Uint8Array | null; fileName: string; text: string },
  opts: { origin?: string; timeoutMs?: number },
): Promise<FillResult> {
  const timeoutMs = opts.timeoutMs ?? 20_000;
  try {
    const ready = await waitForDocument(
      pane,
      opts.origin ?? "https://claude.ai/",
      timeoutMs,
    );
    if (ready !== "ok") return ready;
    // insertText needs the pane focused; the page script falls back if not
    pane.browser.focus();
    const mm = pane.browser.messageManager;
    if (!scriptedManagers.has(mm)) {
      mm.loadFrameScript(
        `data:application/javascript;charset=utf-8,${encodeURIComponent(FRAME_SCRIPT)}`,
        true,
      );
      listenForFills(mm);
    }
    const id = Math.random().toString(36).slice(2);
    return await new Promise<FillResult>((resolve) => {
      const timer = setTimeout(() => {
        // Closing the tab doesn't go through unmountPane
        finish(getPane(pane.reader) === pane ? "timeout" : "gone");
      }, timeoutMs + 5_000);
      const finish = (result: FillResult) => {
        clearTimeout(timer);
        fills.delete(id);
        resolve(result);
      };
      fills.set(id, { pane, finish });
      mm.sendAsyncMessage(MSG_FILL, { id, ...args, timeoutMs });
    });
  } catch (e) {
    logError("fillChatBox", e);
    return `error: ${String(e)}`;
  }
}

const CHAT_URL_RE =
  /^https:\/\/claude\.ai\/chat\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:[?#].*)?$/i;

function watchLocation(pane: ChatPane, listener: object): void {
  pane.browser.addProgressListener(
    listener,
    Components.interfaces.nsIWebProgress.NOTIFY_LOCATION,
  );
}

/**
 * Whether the pane is on this page, whatever its query or fragment. Not if the
 * page failed to load or crashed: its URL is still the browser's, but the
 * document isn't it.
 */
export function paneShows(pane: ChatPane, url: string): boolean {
  const { browser } = pane;
  if (!browser.browsingContext?.currentWindowGlobal) return false;
  const documentUrl: string = browser.documentURI?.spec ?? "";
  if (documentUrl.startsWith("about:")) return false;
  const current: string = browser.currentURI?.spec ?? "";
  const page = (u: string) => u.replace(/[?#].*$/, "");
  return page(current) === page(url);
}

/**
 * Call `onChat` once, for the first top-level claude.ai/chat/<uuid> the pane
 * reaches (the URL appears by pushState on first send; subframes also
 * report locations, so they're ignored). Returns a function that stops
 * watching.
 */
export function watchFirstChat(
  pane: ChatPane,
  onChat: (url: string) => void,
): () => void {
  let done = false;
  const stop = () => {
    if (done) return;
    done = true;
    try {
      pane.browser.removeProgressListener(listener);
    } catch {
      // Browser already gone (pane closed)
    }
    pane.listeners.delete(listener);
  };
  const listener = {
    QueryInterface: ChromeUtils.generateQI([
      "nsIWebProgressListener",
      "nsISupportsWeakReference",
    ]),
    onLocationChange(
      webProgress: { isTopLevel?: boolean } | null,
      _request: unknown,
      location: { spec: string },
    ) {
      if (done || webProgress?.isTopLevel === false) return;
      if (!CHAT_URL_RE.test(location.spec)) return;
      const url = location.spec.replace(/[?#].*$/, "");
      stop();
      onChat(url);
    },
  };
  try {
    pane.listeners.add(listener);
    watchLocation(pane, listener);
  } catch (e) {
    logError("watchFirstChat", e);
    stop();
  }
  return stop;
}

/** The chat's title once claude.ai names it ("<title> - Claude"), or "". */
export async function chatTitle(
  pane: ChatPane,
  timeoutMs = 10_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const raw: string = pane.browser.contentTitle ?? "";
    const m = /^(.*\S)\s+-\s+Claude$/.exec(raw);
    if (m?.[1] && !/^New (?:session|chat)$/i.test(m[1])) return m[1];
    await sleep(500);
  }
  return "";
}
