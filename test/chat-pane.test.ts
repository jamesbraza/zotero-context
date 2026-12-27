import { assert } from "chai";
import {
  getPane,
  keepPaneTabsLoaded,
  releasePaneTabs,
  unmountPane,
} from "../src/adapter/chat-pane";
import { readerWindow, waitForViewInitialized } from "../src/adapter/reader";
import {
  registerPaneMoves,
  unregisterPaneMoves,
} from "../src/modules/chat-pane";
import {
  browserOf,
  importTinyPdf,
  pageTitle,
  paneWithDraft,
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
});
