import { assert } from "chai";
import {
  getPane,
  loadInPane,
  mountPane,
  unmountPane,
} from "../src/adapter/chat-pane";
import {
  findOpenReader,
  focusedReader,
  getReaderDocument,
  readerWindow,
  revealReader,
  waitForViewInitialized,
} from "../src/adapter/reader";
import { closeAllPanes } from "../src/modules/chat-pane";
import { getFocusedTopItem } from "../src/modules/paper-intro";
import { focusedMainWindow } from "../src/utils/windows";

type ReaderInstance = _ZoteroTypes.ReaderInstance;
type MainWindow = _ZoteroTypes.MainWindow;

/** A one-page PDF with a line of text, so the suite needs no network. */
function tinyPdf(text: string): string {
  const stream = `BT /F1 24 Tf 72 700 Td (${text}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R " +
      "/Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((body, i) => {
    const offset = pdf.length;
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) pdf += `${String(o).padStart(10, "0")} 00000 n \n`;
  return `${pdf}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

async function until(fn: () => boolean, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!fn() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  return fn();
}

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
      const path = PathUtils.join(PathUtils.tempDir, `zc-${name}.pdf`);
      await IOUtils.writeUTF8(path, tinyPdf(`The ${name} paper.`));
      attachments.push(
        await Zotero.Attachments.importFromFile({
          file: path,
          contentType: "application/pdf",
        }),
      );
      await IOUtils.remove(path);
    }
    main = (await Zotero.Reader.open(attachments[0].id))!;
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
    const opts = {
      width: 400,
      onClose: () => undefined,
      onResize: () => undefined,
    };
    for (const reader of [main, solo]) {
      const pane = mountPane(reader, opts);
      assert.isNotNull(pane);
      loadInPane(pane, "about:blank");
    }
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
    await (
      from.Zotero_Tabs as unknown as {
        moveToWindow: (id: string, target: Window) => Promise<string | null>;
      }
    ).moveToWindow(solo.tabID, windowOf(main));
    assert.isTrue(windowOf(solo) === windowOf(main), "tab moved");
    await until(() => Zotero.getMainWindows().length === 1, 2_000);
    assert.isTrue(grabbing(solo), "still on");
    await focus(windowOf(main));
    await chord(windowOf(main), "g");
    assert.isTrue(await until(() => !grabbing(solo)), "hotkey turns it off");
  });
});
