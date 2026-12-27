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
import { findOpenReader, revealReader } from "../adapter/reader";
import { composeIntro, newChatUrls } from "../core/chat-start";
import { getPref, setPref } from "../utils/prefs";
import { todayISO } from "./chat-links/dialog";
import { linkChat } from "./chat-links/store";
import { fieldText, paperInfoFromItem } from "./grab-session";
import { notify } from "./notify";
import { clipboardIntro, pdfPathOf } from "./paper-intro";

type ReaderInstance = _ZoteroTypes.ReaderInstance;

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

/** The paper's open reader tab, or a newly opened one. */
async function readerFor(top: Zotero.Item): Promise<ReaderInstance | null> {
  const attachment = await pdfAttachmentOf(top);
  if (!attachment) return null;
  const open = findOpenReader(attachment.id);
  if (open) {
    revealReader(open);
    return open;
  }
  const reader = await Zotero.Reader.open(attachment.id);
  return reader ?? null;
}

async function paneFor(top: Zotero.Item): Promise<ChatPane | null> {
  const reader = await readerFor(top);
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
 * Start a claude.ai chat beside the paper's PDF. Resolves false when the
 * paper has no PDF to show (the caller falls back to the browser).
 */
export async function startPaneChat(top: Zotero.Item): Promise<boolean> {
  const pane = await paneFor(top);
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
  const path = await pdfPathOf(top);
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
    await clipboardIntro(top);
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
