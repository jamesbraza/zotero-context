import { assert } from "chai";
import {
  getPane,
  guardPaneTabs,
  loadInPane,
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
});
