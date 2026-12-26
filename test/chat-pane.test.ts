import { assert } from "chai";
import {
  getPane,
  keepPaneTabsLoaded,
  loadInPane,
  releasePaneTabs,
  unmountPane,
} from "../src/adapter/chat-pane";
import { startHttpServer } from "../src/adapter/http-server";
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
  chatPage,
  chatPageUrl,
  fill,
  importTinyPdf,
  loadFixture,
  mount,
  pageTitle,
  paneWithDraft,
  until,
} from "./pane-fixtures";

type ReaderInstance = _ZoteroTypes.ReaderInstance;

interface Tabs {
  select: (id: string) => void;
  unload: (id: string) => void;
  canUnload: (id: string) => boolean;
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

  it("keeps Zotero from unloading its tab, until it's closed", async function () {
    const { canUnload } = tabs;
    keepPaneTabsLoaded(win);
    try {
      const pane = await paneWithDraft(reader);
      const draft = pageTitle(pane);
      const { tabID } = reader;
      const type = () => tabs._getTab(tabID).tab?.type;
      showLibrary();
      tabs.unload(tabID);
      assert.equal(type(), "reader", "still loaded");
      assert.equal(pageTitle(pane), draft);

      unmountPane(reader);
      tabs.unload(tabID);
      assert.equal(type(), "reader-unloaded", "unloads without a pane");
    } finally {
      releasePaneTabs();
    }
    assert.isTrue(tabs.canUnload === canUnload, "Zotero's own rule is back");
  });

  it("isn't reloaded by opening the chat it already shows", async function () {
    const pane = await paneWithDraft(reader);
    const draft = pageTitle(pane);
    showLibrary();
    assert.isTrue(await openInPane(attachment, `${chatPageUrl()}#latest`));
    assert.equal(
      (win as unknown as { Zotero_Tabs: { selectedID: string } }).Zotero_Tabs
        .selectedID,
      reader.tabID,
      "brought to the front",
    );
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(pageTitle(pane), draft);
  });

  it("reopening a chat whose page failed to load tries it again", async function () {
    const url = "http://localhost:23998/chat";
    const pane = mount(reader);
    loadInPane(pane, url);
    const shown = () => browserOf(pane).documentURI?.spec ?? "";
    assert.isTrue(await until(() => shown().startsWith("about:neterror")));
    assert.equal(browserOf(pane).currentURI.spec, url);
    const server = startHttpServer(23998, "/chat", () =>
      Promise.resolve({
        status: 200,
        contentType: "text/html",
        body: chatPage(),
      }),
    );
    try {
      assert.isTrue(await openInPane(attachment, url));
      assert.isTrue(await until(() => pageTitle(pane).includes("|")));
    } finally {
      await server.close();
    }
  });

  it("closing its tab calls off a fill", async function () {
    const filling = fill(mount(reader), "Hello");
    reader.close();
    assert.equal(await filling, "closed");
  });

  it("opens beside a paper whose tab isn't loaded yet", async function () {
    const { tabID } = reader;
    showLibrary();
    tabs.unload(tabID);
    assert.equal(tabs._getTab(tabID).tab?.type, "reader-unloaded");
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

  for (const stage of ["loading", "waiting for the editor"]) {
    it(`closing it calls off a fill (${stage})`, async function () {
      const pane = mount(reader);
      loadFixture(pane, chatPageUrl(5_000));
      const filling = fill(pane, "Hello");
      if (stage !== "loading") {
        await until(() => pageTitle(pane) === "loading");
        await new Promise((r) => setTimeout(r, 700));
      }
      const start = Date.now();
      unmountPane(reader);
      assert.equal(await filling, "closed");
      assert.isBelow(Date.now() - start, 1_000, "without waiting it out");
    });
  }
});
