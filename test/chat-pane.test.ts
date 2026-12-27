import { assert } from "chai";
import {
  getPane,
  guardPaneTabs,
  loadInPane,
  releasePaneTabs,
  unmountPane,
} from "../src/adapter/chat-pane";
import {
  findOpenReader,
  getReaderDocument,
  readerWindow,
  waitForViewInitialized,
} from "../src/adapter/reader";
import {
  openInPane,
  registerPaneMoves,
  startPaneChat,
  unregisterPaneMoves,
} from "../src/modules/chat-pane";
import {
  browserOf,
  importTinyPdf,
  mount,
  pageTitle,
  paneWithDraft,
  until,
} from "./pane-fixtures";

type ReaderInstance = _ZoteroTypes.ReaderInstance;

interface Tabs {
  select: (id: string) => void;
  unload: (id: string) => void;
  _getTab: (id: string) => { tab?: { type: string } };
}

describe("claude.ai pane", function () {
  this.timeout(60_000);
  let attachment: Zotero.Item;
  let reader: ReaderInstance;
  let win: Window;
  let tabs: Tabs;

  before(async function () {
    attachment = await importTinyPdf("pane");
  });

  beforeEach(async function () {
    reader = (await Zotero.Reader.open(attachment.id))!;
    await waitForViewInitialized(reader);
    win = readerWindow(reader)!;
    tabs = (win as unknown as { Zotero_Tabs: Tabs }).Zotero_Tabs;
  });

  afterEach(function () {
    unmountPane(reader);
    reader.close();
  });

  after(async function () {
    await attachment.eraseTx();
  });

  const showLibrary = () => {
    tabs.select("zotero-pane");
  };

  it("stays put when switching tabs", async function () {
    registerPaneMoves();
    try {
      const pane = await paneWithDraft(reader);
      const browser = browserOf(pane);
      const draft = pageTitle(pane);
      showLibrary();
      tabs.select(reader.tabID);
      await new Promise((r) => setTimeout(r, 200));
      assert.isTrue(getPane(reader) === pane);
      assert.isTrue(browserOf(pane) === browser, "same browser");
      assert.equal(pageTitle(pane), draft);
    } finally {
      unregisterPaneMoves();
    }
  });

  describe("when Zotero unloads its tab", function () {
    const chatUrl = (n: number) =>
      `https://claude.ai/chat/00000000-0000-4000-8000-00000000000${String(n)}`;
    const DNS_PREF = "network.dns.localDomains";
    const type = () => tabs._getTab(tabID).tab?.type;
    const shownUrl = (r = tabReader()) => {
      const pane = r && getPane(r);
      return pane ? browserOf(pane).currentURI.spec : null;
    };
    const tabReader = () => Zotero.Reader.getByTabID(tabID);
    let unload: Tabs["unload"];
    let tabID: string;

    beforeEach(function () {
      // Keep off the real site. The page fails to load, but its URL is kept
      Services.prefs.setStringPref(DNS_PREF, "claude.ai");
      ({ unload } = tabs);
      ({ tabID } = reader);
      guardPaneTabs(win);
      registerPaneMoves();
    });

    afterEach(async function () {
      unregisterPaneMoves();
      releasePaneTabs();
      Services.prefs.clearUserPref(DNS_PREF);
      assert.isTrue(tabs.unload === unload, "Zotero's own function is back");
      // Unloading replaced the reader
      tabs.select(tabID);
      await until(() => type() === "reader");
      reader = tabReader()!;
    });

    async function showChat(n: number): Promise<void> {
      loadInPane(mount(reader), chatUrl(n));
      assert.isTrue(await until(() => shownUrl() === chatUrl(n)));
    }

    /** Go to another tab and have Zotero unload this one. */
    async function leave(): Promise<void> {
      showLibrary();
      tabs.unload(tabID);
      // Zotero removes the old tab's content, by the ID both share, a tick later
      await new Promise((r) => setTimeout(r, 100));
    }

    async function comeBack(): Promise<void> {
      tabs.select(tabID);
      assert.isTrue(await until(() => type() === "reader", 20_000), "loaded");
    }

    it("reopens an existing chat on return", async function () {
      await showChat(1);
      await leave();
      assert.equal(type(), "reader-unloaded");

      await comeBack();
      assert.isTrue(await until(() => shownUrl() === chatUrl(1)));
    });

    it("keeps a chat that hasn't been sent", async function () {
      const pane = await paneWithDraft(reader);
      const draft = pageTitle(pane);
      await leave();
      assert.equal(type(), "reader", "still loaded");
      assert.isTrue(getPane(reader) === pane);
      assert.equal(pageTitle(pane), draft);
    });

    it("leaves the selected tab's pane alone", async function () {
      await showChat(1);
      tabs.unload(tabID);
      assert.equal(type(), "reader");
      assert.equal(shownUrl(), chatUrl(1));
    });

    it("doesn't reopen a chat closed before", async function () {
      await showChat(1);
      unmountPane(reader);
      await leave();
      assert.equal(type(), "reader-unloaded");
      await comeBack();
      await new Promise((r) => setTimeout(r, 300));
      assert.isNull(shownUrl());
    });

    it("doesn't replace a chat opened while the tab loads", async function () {
      await showChat(1);
      await leave();
      tabs.select(tabID);
      assert.isTrue(await until(() => !!tabReader()?._tabContainer, 20_000));
      assert.equal(type(), "reader-loading", "opened before it finished");
      loadInPane(mount(tabReader()!), chatUrl(2));
      await comeBack();
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(shownUrl(), chatUrl(2));
    });
  });

  it("opens beside a paper whose tab isn't loaded yet", async function () {
    const { tabID } = reader;
    showLibrary();
    tabs.unload(tabID);
    assert.equal(tabs._getTab(tabID).tab?.type, "reader-unloaded");
    // Zotero drops the old tab's reader and content a tick later
    await new Promise((r) => setTimeout(r, 100));
    // Never reaches a chat page: only the pane's opening is under test
    assert.isTrue(await openInPane(attachment, "about:blank#chat"));
    reader = findOpenReader(attachment.id)!;
    assert.isNotNull(getPane(reader));
  });

  it("the plugin cleans up after a tab closed in grab mode", async function () {
    const keys = win as unknown as typeof globalThis;
    win.focus();
    // Past the plugin's hotkey debounce
    await new Promise((r) => setTimeout(r, 400));
    for (const type of ["keydown", "keyup"]) {
      win.document.documentElement!.dispatchEvent(
        new keys.KeyboardEvent(type, {
          key: "g",
          ctrlKey: true,
          altKey: true,
          bubbles: true,
        }),
      );
    }
    const page = getReaderDocument(reader)!.documentElement as HTMLElement;
    assert.isTrue(await until(() => page.style.cursor === "crosshair"));
    reader.close();
    // Until the closed tab's page is gone for good
    await new Promise((r) => setTimeout(r, 500));
    Components.utils.forceGC();

    const { hooks } = (
      Zotero as unknown as {
        ZoteroContext: {
          hooks: Record<
            "onMainWindowLoad" | "onMainWindowUnload",
            (w: Window) => void
          >;
        };
      }
    ).ZoteroContext;
    try {
      assert.doesNotThrow(() => {
        hooks.onMainWindowUnload(win);
      });
    } finally {
      hooks.onMainWindowLoad(win);
    }
  });

  describe("started from one of a paper's PDFs", function () {
    let paper: Zotero.Item;
    let main: Zotero.Item;
    const copied: string[] = [];
    const plugin = globalThis as unknown as Record<string, unknown>;

    before(async function () {
      paper = new Zotero.Item("journalArticle");
      paper.setField("title", "A paper with a supplement");
      await paper.saveTx();
      main = await importTinyPdf("main-pdf");
      // Zotero's pick is the oldest
      main.dateAdded = "2000-01-01 00:00:00";
      for (const pdf of [main, attachment]) {
        pdf.parentID = paper.id;
        await pdf.saveTx();
      }
      // Telling the user what went wrong takes the running plugin's globals
      const live = (
        Zotero as unknown as { ZoteroContext: { data: { ztoolkit: object } } }
      ).ZoteroContext;
      plugin.addon = live;
      // A headless Zotero's clipboard can't hold files, so record them instead
      class Clipboard {
        addFile(path: string) {
          copied.push(path);
          return this;
        }
        addText() {
          return this;
        }
        copy() {
          return this;
        }
      }
      plugin.ztoolkit = Object.create(live.data.ztoolkit, {
        Clipboard: { value: Clipboard },
      });
    });

    after(async function () {
      delete plugin.addon;
      delete plugin.ztoolkit;
      attachment.parentID = false;
      await attachment.saveTx();
      await paper.eraseTx();
    });

    /** Counts page loads in place of a browser, so nothing loads claude.ai.
     * Filling the chat box then fails, as when signed out. */
    const mountUnfillable = () => {
      const loads: string[] = [];
      mount(reader).browser = {
        loadURI: (uri: { spec: string }) => loads.push(uri.spec),
        addProgressListener: () => undefined,
        removeProgressListener: () => undefined,
        get currentURI() {
          throw new Error("no page");
        },
      };
      return loads;
    };

    it("falls back to that PDF on the clipboard", async function () {
      const best = await paper.getBestAttachment();
      assert.equal(best && best.id, main.id, "not the paper's main PDF");
      const loads = mountUnfillable();
      assert.isTrue(await startPaneChat(paper, reader));
      assert.equal(loads.length, 1);
      assert.deepEqual(copied, [await attachment.getFilePathAsync()]);
    });

    it("uses the PDF's tab if that was a window without tabs (Zotero 10)", async function () {
      if (Zotero.platformMajorVersion >= 153) this.skip();
      const separate = (await Zotero.Reader.open(attachment.id, undefined, {
        openInWindow: true,
      }))!;
      try {
        assert.notOk(separate.tabID);
        const loads = mountUnfillable();
        assert.isTrue(await startPaneChat(attachment, separate));
        assert.equal(loads.length, 1);
      } finally {
        separate.close();
      }
    });
  });
});
