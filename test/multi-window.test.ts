import { assert } from "chai";
import {
  type ChatPane,
  getPane,
  loadInPane,
  unmountPane,
} from "../src/adapter/chat-pane";
import { startHttpServer } from "../src/adapter/http-server";
import {
  findOpenReader,
  focusedReader,
  getReaderDocument,
  readerWindow,
  revealReader,
  waitForViewInitialized,
} from "../src/adapter/reader";
import {
  closeAllPanes,
  registerPaneMoves,
  startPaneChat,
  unregisterPaneMoves,
} from "../src/modules/chat-pane";
import { getFocusedTopItem } from "../src/modules/paper-intro";
import { focusedMainWindow } from "../src/utils/windows";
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
type MainWindow = _ZoteroTypes.MainWindow;

const windowOf = (reader: ReaderInstance) => readerWindow(reader)!;

const grabbing = (reader: ReaderInstance) =>
  (getReaderDocument(reader)?.documentElement as HTMLElement | undefined)?.style
    .cursor === "crosshair";

/** Press a Ctrl+Alt chord in a window, past the plugin's 300ms debounce. */
async function chord(win: MainWindow, key: string): Promise<void> {
  await new Promise((r) => setTimeout(r, 350));
  const KeyboardEvent = (win as unknown as typeof globalThis).KeyboardEvent;
  for (const type of ["keydown", "keyup"]) {
    win.document.documentElement!.dispatchEvent(
      new KeyboardEvent(type, {
        key,
        ctrlKey: true,
        altKey: true,
        bubbles: true,
      }),
    );
  }
}

interface MovableTabs {
  _getTab: (id: string) => { tab: object; tabIndex: number };
  _getHook: (
    type: string,
    hook: string,
  ) => (tab: object, tabIndex: number) => Promise<void>;
  moveToWindow: (id: string, target: Window) => Promise<string | null>;
}
const tabsOf = (reader: ReaderInstance) =>
  windowOf(reader).Zotero_Tabs as unknown as MovableTabs;

/** What dropping a tab on another window does. */
const moveTo = (reader: ReaderInstance, target: Window) =>
  tabsOf(reader).moveToWindow(reader.tabID, target);

/** What the tab menu's "Move to New Window" does. */
async function moveToNewWindow(reader: ReaderInstance): Promise<void> {
  const from = windowOf(reader);
  const tabs = tabsOf(reader);
  const { tab, tabIndex } = tabs._getTab(reader.tabID);
  await tabs._getHook("reader", "moveToNewWindow")(tab, tabIndex);
  assert.isTrue(await until(() => windowOf(reader) !== from), "tab moved");
}

/** What a reader's tab holds, in order. */
const tabChildren = (reader: ReaderInstance) =>
  [
    ...(reader as unknown as { _tabContainer: Element })._tabContainer.children,
  ].map((el) => el.localName);

async function focus(win: MainWindow): Promise<void> {
  win.focus();
  assert.isTrue(
    await until(() => focusedMainWindow() === win),
    "window became the most recent",
  );
}

/**
 * Zotero 11 can show several main windows, including one holding only a paper.
 * These drive the running plugin (hotkeys, window hooks) where possible.
 */
describe("multiple windows (Zotero 11)", function () {
  this.timeout(60_000);
  const attachments: Zotero.Item[] = [];
  /** A tab in the library's window. */
  let main: ReaderInstance;
  /** The only tab of a window with no library. */
  let solo: ReaderInstance;

  before(async function () {
    if (Zotero.platformMajorVersion < 153) this.skip();
    for (const name of ["main", "solo"]) {
      attachments.push(await importTinyPdf(name));
    }
    main = (await Zotero.Reader.open(attachments[0].id))!;
    // Panes mounted here belong to the tests' copy of the modules, which the
    // running plugin doesn't know about
    registerPaneMoves();
  });

  beforeEach(async function () {
    solo = (await Zotero.Reader.open(attachments[1].id, undefined, {
      openInWindow: true,
    }))!;
    await Promise.all([main, solo].map(waitForViewInitialized));
    assert.notStrictEqual(windowOf(main), windowOf(solo));
  });

  afterEach(async function () {
    for (const reader of [main, solo]) unmountPane(reader);
    if (grabbing(main)) {
      await focus(windowOf(main));
      await chord(windowOf(main), "g");
      await until(() => !grabbing(main));
    }
    if (windowOf(solo) === windowOf(main)) solo.close();
    for (const win of Zotero.getMainWindows()) {
      if (win !== windowOf(main)) win.close();
    }
    await until(() => Zotero.getMainWindows().length === 1);
  });

  after(async function () {
    unregisterPaneMoves();
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- before() may have skipped
    main?.close();
    for (const a of attachments) await a.eraseTx();
  });

  it("hotkeys act on the paper in the window they're pressed in", async function () {
    await focus(windowOf(solo));
    await chord(windowOf(solo), "g");
    await until(() => grabbing(solo) || grabbing(main), 3_000);
    assert.deepEqual(
      { solo: grabbing(solo), main: grabbing(main) },
      { solo: true, main: false },
    );
    await chord(windowOf(solo), "g");
    assert.isTrue(await until(() => !grabbing(solo)), "toggles off again");
  });

  it("closing a window leaves grab mode and hotkeys working in others", async function () {
    await focus(windowOf(main));
    await chord(windowOf(main), "g");
    assert.isTrue(await until(() => grabbing(main)), "grab mode on");
    windowOf(solo).close();
    await until(() => Zotero.getMainWindows().length === 1);
    await new Promise((r) => setTimeout(r, 300));
    assert.isTrue(grabbing(main), "grab mode survives");
    await chord(windowOf(main), "g");
    assert.isTrue(await until(() => !grabbing(main)), "hotkey still works");
  });

  it("closing a window's panes leaves other windows' panes open", function () {
    for (const reader of [main, solo]) loadInPane(mount(reader), "about:blank");
    closeAllPanes(windowOf(solo));
    assert.isNull(getPane(solo));
    assert.isNotNull(getPane(main));
  });

  it("starting a chat uses the paper in the user's own window", async function () {
    await focus(windowOf(solo));
    assert.equal(getFocusedTopItem()?.id, solo.itemID);
    await focus(windowOf(main));
    assert.equal(getFocusedTopItem()?.id, main.itemID);
  });

  it("dialogs open from the window they're asked for in", async function () {
    const pref = "extensions.zotero.zoterocontext.preferredChat";
    const preferred = Zotero.Prefs.get(pref, true);
    Zotero.Prefs.set(pref, "ask", true);
    try {
      for (const reader of [solo, main]) {
        await focus(windowOf(reader));
        await chord(windowOf(reader), "i");
        const dialog = () =>
          Services.wm.getMostRecentWindow("") as unknown as Window | null;
        assert.isTrue(
          await until(() => dialog()?.document.title === "Start a chat"),
          "asks where to start the chat",
        );
        const asked = dialog()!;
        assert.isTrue(asked.opener === windowOf(reader));
        asked.close();
        await until(() => asked.closed);
      }
    } finally {
      Zotero.Prefs.set(pref, preferred ?? "ask", true);
    }
  });

  it("a chat's pane opens beside the copy it was started from", async function () {
    await focus(windowOf(main));
    const copy = (await Zotero.Reader.open(solo.itemID!))!;
    try {
      await waitForViewInitialized(copy);
      assert.isTrue(findOpenReader(solo.itemID!) === copy);
      const loaded: ReaderInstance[] = [];
      for (const reader of [solo, copy]) {
        // In place of a browser, so nothing loads claude.ai. Filling the chat
        // box then fails, which startPaneChat rejects on here because the
        // toolkit's globals only exist in the plugin
        mount(reader).browser = {
          loadURI: () => loaded.push(reader),
          addProgressListener: () => undefined,
          removeProgressListener: () => undefined,
          get currentURI() {
            throw new Error("no page");
          },
        };
      }
      await startPaneChat(attachments[1], solo).catch(() => undefined);
      closeAllPanes();
      assert.equal(loaded.length, 1);
      assert.isTrue(loaded[0] === solo);
    } finally {
      copy.close();
    }
  });

  it("starting a chat from a note's own window finds no paper", async function () {
    const note = new Zotero.Item("note");
    note.setNote("<p>A note</p>");
    await note.saveTx();
    const win = (
      Zotero as unknown as { openMainWindow: (args: object) => MainWindow }
    ).openMainWindow({ noteTabState: { itemID: note.id } });
    try {
      assert.isTrue(
        await until(
          () =>
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- still loading
            win.Zotero_Tabs?.selectedType === "note",
        ),
      );
      await focus(win);
      assert.isNull(getFocusedTopItem());
    } finally {
      win.close();
      await until(() => !Zotero.getMainWindows().includes(win));
      await note.eraseTx();
    }
  });

  it("a paper open only in another window is brought to the front there", async function () {
    await focus(windowOf(main));
    const found = findOpenReader(solo.itemID!);
    assert.isTrue(found === solo);
    revealReader(found!);
    assert.isTrue(await until(() => focusedReader() === solo));
  });

  it("prefers the copy in the user's own window", async function () {
    await focus(windowOf(main));
    const copy = (await Zotero.Reader.open(solo.itemID!))!;
    try {
      assert.isFalse(copy === solo, "each window has its own copy");
      assert.isTrue(findOpenReader(solo.itemID!) === copy);
      await focus(windowOf(solo));
      assert.isTrue(findOpenReader(solo.itemID!) === solo);
    } finally {
      copy.close();
    }
  });

  it("grab mode survives moving its tab to another window", async function () {
    const from = windowOf(solo);
    await focus(from);
    await chord(from, "g");
    assert.isTrue(await until(() => grabbing(solo)), "grab mode on");
    await moveTo(solo, windowOf(main));
    assert.isTrue(windowOf(solo) === windowOf(main), "tab moved");
    await until(() => Zotero.getMainWindows().length === 1, 2_000);
    assert.isTrue(grabbing(solo), "still on");
    await focus(windowOf(main));
    await chord(windowOf(main), "g");
    assert.isTrue(await until(() => !grabbing(solo)), "hotkey turns it off");
  });

  it("a pane moves with its tab, keeping its page, unsent text, and width", async function () {
    const pane = await paneWithDraft(solo);
    const draft = pageTitle(pane);
    let locations = 0;
    const listener = {
      QueryInterface: ChromeUtils.generateQI([
        "nsIWebProgressListener",
        "nsISupportsWeakReference",
      ] as never),
      onLocationChange: () => {
        locations++;
      },
    };
    browserOf(pane).addProgressListener(
      listener,
      Components.interfaces.nsIWebProgress.NOTIFY_LOCATION!,
    );

    const check = async (where: string) => {
      // Past the old tab's removal, and the old window's if it has no tabs left
      await new Promise((r) => setTimeout(r, 500));
      assert.isTrue(getPane(solo) === pane, `${where}: pane still open`);
      assert.isTrue(
        pane.container.ownerDocument?.defaultView === windowOf(solo),
        `${where}: pane is in the tab's window`,
      );
      assert.equal(pageTitle(pane), draft, `${where}: same page and text`);
      assert.approximately(
        pane.container.getBoundingClientRect().width,
        400,
        5,
        `${where}: width`,
      );
      assert.deepEqual(
        tabChildren(solo),
        ["browser", "splitter", "vbox", "popupset"],
        `${where}: beside the PDF`,
      );
    };
    const from = windowOf(solo);
    await moveTo(solo, windowOf(main));
    closeAllPanes(from);
    await check("another window");
    await moveToNewWindow(solo);
    await check("new window");

    // One more edit, not two: the page still has just one fill script
    assert.equal(await fill(pane, "Again"), "ok");
    await new Promise((r) => setTimeout(r, 500));
    const [id, edits] = draft.split("|");
    assert.match(
      pageTitle(pane),
      new RegExp(`^${id}\\|${Number(edits) + 1}\\|.*Again`),
    );

    assert.equal(locations, 0);
    loadFixture(pane, chatPageUrl(1));
    assert.isTrue(await until(() => locations > 0), "still being watched");
  });

  it("a chat box being filled is still filled if its tab moves", async function () {
    const pane = mount(solo);
    loadFixture(pane, chatPageUrl(2_000));
    const filling = fill(pane, "Hello");
    // Moved once the page has the request but not the editor to fill
    await until(() => pageTitle(pane) === "loading");
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(pageTitle(pane), "loading");
    await moveTo(solo, windowOf(main));
    assert.equal(await filling, "ok");
    assert.isTrue(await until(() => /\|1\|Hello$/.test(pageTitle(pane))));
  });

  it("a fill isn't called off by moving a tab Zotero has to reopen", async function () {
    await focus(windowOf(main));
    const copy = (await Zotero.Reader.open(solo.itemID!))!;
    // As if its PDF was still loading
    (copy as unknown as { canMoveToWindow: () => boolean }).canMoveToWindow =
      () => false;
    const filling = fill(mount(copy), "Hello");
    const tabs = tabsOf(copy);
    const { tab, tabIndex } = tabs._getTab(copy.tabID);
    await tabs._getHook("reader", "moveToNewWindow")(tab, tabIndex);
    assert.equal(await filling, "moved");
  });

  describe("when Firefox won't move the page", function () {
    const PORT = 23997;
    const url = "http://localhost:23997/chat";
    let server: ReturnType<typeof startHttpServer>;
    let requests: number;

    beforeEach(function () {
      requests = 0;
      server = startHttpServer(PORT, "/chat", () => {
        requests++;
        return Promise.resolve({
          status: 200,
          contentType: "text/html",
          body: chatPage(),
        });
      });
    });

    afterEach(function () {
      return server.close();
    });

    const refuseToMove = (pane: ChatPane) => {
      browserOf(pane).swapFrameLoaders = () => {
        throw new Error("refused by the test");
      };
    };

    it("the pane reopens in the new window at the same page", async function () {
      const pane = mount(solo);
      loadInPane(pane, url);
      assert.isTrue(await until(() => pageTitle(pane).includes("|")));
      const before = pageTitle(pane);
      refuseToMove(pane);
      await moveTo(solo, windowOf(main));
      assert.isTrue(
        await until(
          () => pageTitle(pane).includes("|") && pageTitle(pane) !== before,
        ),
        "loaded again",
      );
      assert.isTrue(getPane(solo) === pane);
      assert.equal(browserOf(pane).currentURI.spec, url);
      assert.equal(requests, 2);
    });

    it("the pane still opens a page that hadn't loaded yet", async function () {
      const pane = mount(solo);
      loadInPane(pane, url);
      refuseToMove(pane);
      await moveTo(solo, windowOf(main));
      assert.isTrue(await until(() => pageTitle(pane).includes("|")));
      assert.equal(browserOf(pane).currentURI.spec, url);
    });

    it("a pane that can't be rebuilt closes, leaving the tab usable", async function () {
      const pane = await paneWithDraft(solo);
      Object.defineProperty(pane.opts, "onClose", {
        get: () => {
          throw new Error("broken by the test");
        },
      });
      await moveTo(solo, windowOf(main));
      assert.isNull(getPane(solo));
      windowOf(main).Zotero_Tabs.select(main.tabID);
      windowOf(main).Zotero_Tabs.select(solo.tabID);
      assert.deepEqual(tabChildren(solo), ["browser", "popupset"]);
    });
  });
});
