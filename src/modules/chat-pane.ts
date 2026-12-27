/**
 * claude.ai in Zotero (spec: chat-pane): a pane beside the PDF that opens
 * only when asked, fills claude.ai's chat box with the PDF and intro, and
 * links the first chat it reaches to the paper.
 */
import {
  type ChatPane,
  chatTitle,
  fillChatBox,
  followMovedTabs,
  getPane,
  getPanes,
  loadInPane,
  mountPane,
  paneWindow,
  setPaneTitle,
  takeUnloadedChat,
  unmountPane,
  watchFirstChat,
} from "../adapter/chat-pane";
import {
  findOpenReader,
  getOpenReaders,
  revealReader,
} from "../adapter/reader";
import { composeIntro, newChatUrls } from "../core/chat-start";
import { getPref, setPref } from "../utils/prefs";
import { focusedMainWindow } from "../utils/windows";
import { todayISO } from "./chat-links/dialog";
import { linkChat } from "./chat-links/store";
import { fieldText, paperInfoFromItem } from "./grab-session";
import { notify } from "./notify";
import { clipboardIntro, pdfPathOf } from "./paper-intro";

type ReaderInstance = _ZoteroTypes.ReaderInstance;

const TAB_LOAD_TIMEOUT_MS = 10_000;

/** Stop-watching handles for chats started in each pane. */
const watchers = new Map<ChatPane, () => void>();

let movesObserver: string | null = null;

/** Keep panes with their reader tabs when those move to another window, or load
 * again after Zotero unloaded them. */
export function registerPaneMoves(): void {
  movesObserver ??= Zotero.Notifier.registerObserver(
    {
      // Without awaiting anything first: Zotero is about to remove the old tab
      notify: (event, _type, ids) => {
        if (event === "select") followMovedTabs();
        // zotero-types lacks "load", which Zotero sends only for tabs
        if ((event as string) === "load") {
          for (const id of ids) reopenChat(String(id));
        }
      },
    },
    ["tab"],
    "zotero-context-chat-pane",
    1, // Before other observers, which might hold up later ones
  );
}

export function unregisterPaneMoves(): void {
  if (movesObserver) Zotero.Notifier.unregisterObserver(movesObserver);
  movesObserver = null;
}

async function pdfAttachmentOf(top: Zotero.Item): Promise<Zotero.Item | null> {
  if (top.isPDFAttachment()) return top;
  const best = await top.getBestAttachment();
  return best && best.isPDFAttachment() ? best : null;
}

/** A reader tab's item is its attachment; chats are about its parent. */
export function topItemOf(reader: ReaderInstance): Zotero.Item | null {
  const attachment = Zotero.Items.get(reader.itemID ?? -1);
  return attachment ? (attachment.parentItem ?? attachment) : null;
}

/** The paper's open reader tab, or a newly opened one. */
async function readerFor(top: Zotero.Item): Promise<ReaderInstance | null> {
  const attachment = await pdfAttachmentOf(top);
  if (!attachment) return null;
  const open = findOpenReader(attachment.id);
  if (open) {
    revealReader(open);
    return open;
  }
  const reader = await Zotero.Reader.open(attachment.id, undefined, {
    // Zotero 11 would open it in a window with a library
    window: focusedMainWindow() ?? undefined,
  } as Parameters<typeof Zotero.Reader.open>[2]);
  if (reader) return reader;
  // The paper has a tab that Zotero hasn't loaded yet (as after a restart), so
  // it only selected the tab, which loads by itself
  const deadline = Date.now() + TAB_LOAD_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const loaded = findOpenReader(attachment.id);
    if (loaded) return loaded;
    await new Promise<void>((r) => {
      setTimeout(r, 100);
    });
  }
  return null;
}

/** The reader a chat was started from, if it can still hold the pane: showing a
 * PDF, and in a tab, which Zotero 10's separate reader windows don't have. */
function startedFrom(reader: ReaderInstance | null): ReaderInstance | null {
  if (!reader?.tabID || !getOpenReaders().includes(reader)) return null;
  const attachment = Zotero.Items.get(reader.itemID ?? -1);
  if (!attachment || !attachment.isPDFAttachment()) return null;
  revealReader(reader);
  return reader;
}

async function paneFor(
  top: Zotero.Item,
  from: ReaderInstance | null = null,
): Promise<ChatPane | null> {
  const reader = startedFrom(from) ?? (await readerFor(top));
  return reader && paneIn(reader);
}

function paneIn(reader: ReaderInstance): ChatPane | null {
  return mountPane(reader, {
    width: getPref("chatPaneWidth"),
    onClose: () => {
      closePane(reader);
    },
    onResize: (w) => {
      if (w > 0) setPref("chatPaneWidth", w);
    },
  });
}

/** Reopen the chat a tab showed when Zotero unloaded it, unless the user has
 * opened another there since. */
function reopenChat(tabID: string): void {
  const url = takeUnloadedChat(tabID);
  const reader = Zotero.Reader.getByTabID(tabID);
  if (!url || !reader || getPane(reader)) return;
  const pane = paneIn(reader);
  if (pane) loadInPane(pane, url);
}

function closePane(reader: ReaderInstance): void {
  const pane = getPane(reader);
  if (pane) {
    watchers.get(pane)?.();
    watchers.delete(pane);
  }
  unmountPane(reader);
}

/**
 * Start a claude.ai chat beside the paper's PDF: the one in `from`, the reader
 * the user started it in, if any. Resolves false when the paper has no PDF to
 * show (the caller falls back to the browser).
 */
export async function startPaneChat(
  top: Zotero.Item,
  from: ReaderInstance | null = null,
): Promise<boolean> {
  const pane = await paneFor(top, from);
  if (!pane) return false;
  watchers.get(pane)?.();
  watchers.delete(pane);
  setPaneTitle(pane, "claude.ai");
  loadInPane(pane, newChatUrls(getPref("chatProject")).web);

  // Link the first chat this start reaches (spec: Pane links its first chat)
  if (getPref("linkChatsOnIntro")) {
    watchers.set(
      pane,
      watchFirstChat(pane, (url) => {
        watchers.delete(pane);
        void (async () => {
          const topic = await chatTitle(pane);
          setPaneTitle(pane, topic);
          const result = await linkChat([top], {
            ref: { kind: "web", tool: "claude", url },
            topic,
            started: todayISO(),
          });
          if (result.created.length) notify("Chat linked to this paper");
        })();
      }),
    );
  }

  const { info } = paperInfoFromItem(top);
  // The PDF beside the pane, which may not be the paper's main one
  const pdf = Zotero.Items.get(pane.reader.itemID ?? -1) || undefined;
  const path = await pdfPathOf(pdf ?? top);
  const bytes = path ? await IOUtils.read(path) : null;
  const filled = await fillChatBox(pane, {
    bytes,
    fileName: path ? PathUtils.filename(path) : "",
    text: composeIntro(info, fieldText(top, "abstractNote").trim()),
  });
  if (filled !== "ok") {
    ztoolkit.log(`claude.ai pane fill failed: ${filled}`);
    notify(
      "Couldn't fill claude.ai's chat box (signed in?) — pasting instead",
      false,
    );
    await clipboardIntro(top, pdf);
  }
  return true;
}

/** Open a linked claude.ai chat in the pane beside its paper's PDF. */
export async function openInPane(
  top: Zotero.Item,
  url: string,
): Promise<boolean> {
  const pane = await paneFor(top);
  if (!pane) return false;
  watchers.get(pane)?.();
  watchers.delete(pane);
  setPaneTitle(pane, "claude.ai");
  return loadInPane(pane, url);
}

/** Close every pane, or just those in one window. */
export function closeAllPanes(win?: Window): void {
  // Not closePane: it misses panes whose tab closed or moved to another window
  // before the first chat was linked, which are gone but still being watched
  for (const [pane, stop] of [...watchers]) {
    if (win && paneWindow(pane) !== win) continue;
    stop();
    watchers.delete(pane);
  }
  for (const pane of getPanes(win)) unmountPane(pane.reader);
}
