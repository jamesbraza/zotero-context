import { assert } from "chai";
import {
  fillChatBox,
  getPane,
  loadInPane,
  mountPane,
  unmountPane,
} from "../src/adapter/chat-pane";
import {
  capturePageRegion,
  clientToPdfPoint,
  cropPageRegion,
  dataUrlBytes,
  getLayout,
  getOutlineEntries,
  getPageAt,
  getReaderDocument,
  segmentsUnavailable,
  segmentDiagnostics,
  waitForViewInitialized,
} from "../src/adapter/reader";
import { closeAllPanes, startPaneChat } from "../src/modules/chat-pane";
import { figureLabel } from "../src/core/sdt-layout";
import { locateGrab } from "../src/modules/grab-session";
import { getSegmentsCached, warmSegments } from "../src/modules/segment-cache";

type ReaderInstance = _ZoteroTypes.ReaderInstance;

/**
 * Adapter smoke tests (openspec add-context-ferry tasks 8.2 and 10.4):
 * exercise every reader-internals surface the adapter depends on — the SDT
 * load + position mapper behind sentence segments,
 * outline resolution, and page-canvas cropping —
 * against a real reader, so churn in Zotero's private APIs is caught in CI
 * on Zotero updates. Formalizes the S2 diagnostic spike (see design.md).
 *
 * Fixture: arXiv "Attention Is All You Need" (hyperref-built, embeds a PDF
 * outline), fetched on demand into the test library and erased afterwards —
 * no local fixture paths.
 */
const FIXTURE_URL = "https://arxiv.org/pdf/1706.03762";
const CONVERGE_MS = 30_000;

/** A stand-in for claude.ai's chat page: its editor and file input, which
 * report what they received through the document title. */
const CHAT_FIXTURE = `data:text/html;charset=utf-8,${encodeURIComponent(
  "<title>start</title>" +
    '<div class="ProseMirror" contenteditable="true"></div>' +
    '<input type="file" data-testid="file-upload">' +
    "<script>const ed = document.querySelector('.ProseMirror');" +
    "const inp = document.querySelector('input');" +
    "const up = () => { document.title = (inp.files[0] ? inp.files[0].name : '') + '|' + ed.textContent; };" +
    "ed.addEventListener('input', up); inp.addEventListener('change', up);</script>",
)}`;
// Top-level data: loads must be system-triggered (see loadInPane)
const SYSTEM = Services.scriptSecurityManager.getSystemPrincipal();
const NO_EDITOR_FIXTURE = "data:text/html;charset=utf-8,<title>changed</title>";

/** Poll fn until it returns a truthy value or the timeout elapses. */
async function until<T>(
  fn: () => T | null | undefined | Promise<T | null | undefined>,
  timeoutMs: number,
  intervalMs = 250,
): Promise<T | null | undefined> {
  const deadline = Date.now() + timeoutMs;
  let last = await fn();
  while (!last && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, intervalMs));
    last = await fn();
  }
  return last;
}

/** Decode a PNG data URL to its pixels. */
async function pixels(doc: Document, png: string): Promise<ImageData> {
  const img = doc.createElement("img");
  await new Promise((resolve, reject) => {
    img.onload = resolve;
    img.onerror = reject;
    img.src = png;
  });
  const canvas = doc.createElement("canvas");
  canvas.width = img.width;
  canvas.height = img.height;
  const ctx = canvas.getContext("2d") as unknown as CanvasRenderingContext2D;
  ctx.drawImage(img, 0, 0);
  return ctx.getImageData(0, 0, img.width, img.height);
}

describe("adapter smoke (live reader)", function () {
  let attachment: Zotero.Item;
  let reader: ReaderInstance;
  /** Segments result from the racing call made right after open. */
  let earlySegments: unknown;

  before(async function () {
    this.timeout(120_000);
    attachment = await Zotero.Attachments.importFromURL({
      url: FIXTURE_URL,
      libraryID: Zotero.Libraries.userLibraryID,
      contentType: "application/pdf",
    });
    const opened = await Zotero.Reader.open(attachment.id);
    const found =
      opened ??
      (
        Zotero.Reader as unknown as { _readers: ReaderInstance[] }
      )._readers.find((r) => r.itemID === attachment.id);
    assert.ok(found, "reader opened for fixture attachment");
    reader = found!;
    // Race the reader's init on purpose: this is the transient window the
    // segment cache must not poison (segment-cache.ts / grab-mode fix)
    earlySegments = await getSegmentsCached(reader);
  });

  after(async function () {
    this.timeout(30_000);
    // Guards: if before() failed part-way these are unassigned at runtime,
    // even though their declared types say otherwise
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    if (reader) reader.close();
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    if (attachment) await attachment.eraseTx();
  });

  it("segment machinery is present and segments converge after an early race", async function () {
    this.timeout(CONVERGE_MS + 5_000);
    if (earlySegments === null) {
      // Real-world data point for the transient window (view creation + SDT
      // pack generation on first open); convergence below proves the early
      // null did not stick in the cache
      Zotero.debug("[smoke] early segments call raced init and returned null");
    }
    const segments = await until(() => getSegmentsCached(reader), CONVERGE_MS);
    assert.isArray(
      segments,
      `segments available once reader settles (${segmentDiagnostics(reader)})`,
    );
    assert.isFalse(segmentsUnavailable(reader), "SDT loader exposed");
    // A 15-page paper: hundreds of sentences, on most pages
    assert.isAbove(segments!.length, 100);
    const pages = new Set(
      segments!.flatMap((s) => s.pages.map((p) => p.pageIndex)),
    );
    assert.isAbove(pages.size, 10, "sentences span the document");
    // Running headers/footers are excluded flow: the arXiv stamp in the
    // margin never becomes a snap target
    assert.notOk(
      segments!.some((s) => /^arXiv:\d{4}\.\d+/.test(s.text)),
      "arXiv margin stamp is not a sentence",
    );
    const s = segments!.find((x) =>
      x.text.startsWith("The dominant sequence transduction models"),
    );
    assert.ok(s, "abstract's first sentence is segmented whole");
    assert.equal(s.pages[0].pageIndex, 0);
    // PDF-unit line rects inside the US-letter page box
    for (const [x0, y0, x1, y1] of s.pages[0].rects) {
      assert.isTrue(0 <= x0 && x0 < x1 && x1 <= 612, `x in page: ${x0},${x1}`);
      assert.isTrue(0 <= y0 && y0 < y1 && y1 <= 792, `y in page: ${y0},${y1}`);
    }
    // The module cache keeps returning the first success for the reader's
    // lifetime
    assert.equal(await getSegmentsCached(reader), segments);
  });

  it("view readiness chain resolves; warm-up fills the shared cache", async function () {
    this.timeout(CONVERGE_MS + 5_000);
    // The promise chain (reader._initPromise → view.initializedPromise) is
    // the warm-up trigger — churn here silently disables warming, so pin it
    const ready = await waitForViewInitialized(reader);
    assert.isTrue(ready, `view initialized (${segmentDiagnostics(reader)})`);
    const warmed = await warmSegments(reader);
    assert.isArray(
      warmed,
      `warm-up yields segments (${segmentDiagnostics(reader)})`,
    );
    // Warm-up and the activation path share one cache entry
    assert.equal(await getSegmentsCached(reader), warmed);
  });

  it("outline entries resolve with page indices", async function () {
    this.timeout(CONVERGE_MS + 5_000);
    const entries = await until(() => getOutlineEntries(reader), CONVERGE_MS);
    assert.isArray(entries, "fixture embeds an outline");
    assert.isAbove(entries!.length, 0);
    const e = entries![0];
    assert.isString(e.title);
    assert.isTrue(Number.isInteger(e.pageIndex));
    assert.ok(e.y === null || typeof e.y === "number");
  });

  it("grabs of a figure are located by number and section", async function () {
    this.timeout(CONVERGE_MS + 5_000);
    const layout = await until(() => getLayout(reader, ""), CONVERGE_MS);
    assert.ok(layout, `layout loads (${segmentDiagnostics(reader)})`);
    // Page 3: Figure 1, the Transformer, above "3.1 Encoder and Decoder Stacks"
    const figure = layout.pages.get(2)?.find((b) => b.type === "image");
    assert.ok(figure, "the figure is an image block");
    assert.equal(figureLabel(layout, 2, figure.rect), "Figure 1");
    const located = await until(async () => {
      const found = await locateGrab(reader, 2, figure.rect);
      return found.section ? found : null;
    }, CONVERGE_MS);
    assert.equal(located?.figure, "Figure 1");
    assert.match(located?.section ?? "", /Model Architecture/);
  });

  it("page canvas renders, hit-tests, and crops to a PNG", async function () {
    this.timeout(CONVERGE_MS + 5_000);
    const canvas = await until(
      () =>
        getReaderDocument(reader)?.querySelector<HTMLCanvasElement>(
          ".page canvas",
        ),
      CONVERGE_MS,
    );
    assert.ok(canvas, "a page canvas rendered");
    const pageEl = canvas.closest(".page");
    assert.ok(pageEl, "canvas sits inside a page element");
    const box = canvas.getBoundingClientRect();
    const hit = getPageAt(reader, box.left + box.width / 2, box.top + 20);
    assert.ok(hit, "page hit-test resolves at canvas center");
    const png = cropPageRegion(reader, pageEl, {
      left: box.left + 10,
      top: box.top + 10,
      width: 80,
      height: 60,
    });
    assert.match(png ?? "", /^data:image\/png/, "crop yields a PNG data URL");
  });

  it("area captures keep the PDF's own colors under a dark theme", async function () {
    this.timeout(3 * CONVERGE_MS + 5_000);
    // Strings and plain data only, so no cloning into the reader is needed
    const internal = (
      reader as unknown as {
        _internalReader: {
          _state: { colorScheme: string | null };
          setColorScheme: (scheme: string | null) => void;
        };
      }
    )._internalReader;
    const doc = getReaderDocument(reader)!;
    /** Page 1's canvas and a blank square in its top-left corner. */
    const corner = () => {
      const pageEl = doc.querySelector('.page[data-page-number="1"]');
      const box = pageEl?.querySelector("canvas")?.getBoundingClientRect();
      if (!pageEl || !box?.width) return null;
      const rect = { left: box.left + 4, top: box.top + 4 };
      return { pageEl, rect: { ...rect, width: 12, height: 12 } };
    };
    /** Mean RGB brightness (0-255) of a PNG. */
    const brightness = async (png: string) => {
      const { data } = await pixels(doc, png);
      let sum = 0;
      for (let i = 0; i < data.length; i += 4) {
        sum += data[i] + data[i + 1] + data[i + 2];
      }
      return sum / (data.length / 4) / 3;
    };
    const displayed = async () => {
      const c = corner();
      const png = c && cropPageRegion(reader, c.pageEl, c.rect);
      return png ? brightness(png) : null;
    };

    // The original theme may itself be dark, so compare with it afterwards
    const before = await until(displayed, CONVERGE_MS);
    assert.isNumber(before, "the page is drawn");
    const original = internal._state.colorScheme;
    try {
      internal.setColorScheme("dark");
      const dark = await until(async () => {
        const value = await displayed();
        return value !== null && value < 128;
      }, CONVERGE_MS);
      assert.isTrue(dark, "the reader draws the page dark");

      const { pageEl, rect } = corner()!;
      const a = clientToPdfPoint(reader, pageEl, 0, rect.left, rect.top)!;
      const b = clientToPdfPoint(
        reader,
        pageEl,
        0,
        rect.left + rect.width,
        rect.top + rect.height,
      )!;
      const png = await capturePageRegion(
        reader,
        0,
        [a.x, b.y, b.x, a.y],
        Infinity,
      );
      assert.ok(png, "region captured");
      assert.equal(await brightness(png), 255, "captured blank paper is white");

      // Most of the first page, text included, so the PNG has some weight
      const region: [number, number, number, number] = [50, 50, 560, 740];
      const full = await capturePageRegion(reader, 0, region, Infinity);
      assert.ok(full, "large region captured");
      const maxBytes = Math.floor(dataUrlBytes(full) / 4);
      const capped = await capturePageRegion(reader, 0, region, maxBytes);
      assert.match(capped ?? "", /^data:image\/png/);
      assert.isAtMost(dataUrlBytes(capped!), maxBytes);
      assert.isAbove(await brightness(capped!), 128, "still light when scaled");
      assert.isNull(
        await capturePageRegion(reader, 0, region, 1),
        "no image rather than one over the limit",
      );
    } finally {
      internal.setColorScheme(original);
    }
    const restored = await until(async () => {
      const value = await displayed();
      return value !== null && Math.abs(value - before!) < 1;
    }, CONVERGE_MS);
    assert.isTrue(restored, "the reader has its original theme again");
  });

  it("area captures are turned the way the reader shows the page", async function () {
    this.timeout(CONVERGE_MS);
    const view = (
      reader as unknown as {
        _internalReader: {
          _primaryView: { rotateLeft: () => void; rotateRight: () => void };
        };
      }
    )._internalReader._primaryView;
    const doc = getReaderDocument(reader)!;
    // Wide, and covers the title and authors, so no two rotations look alike
    const capture = async () => {
      const png = await capturePageRegion(
        reader,
        0,
        [100, 500, 510, 700],
        Infinity,
      );
      assert.ok(png, "region captured");
      return pixels(doc, png);
    };
    const upright = await capture();
    assert.isAbove(upright.width, upright.height);
    let turned: ImageData;
    view.rotateRight();
    try {
      turned = await capture();
    } finally {
      view.rotateLeft();
    }
    assert.deepEqual(
      [turned.width, turned.height],
      [upright.height, upright.width],
      "width and height swap",
    );
    // Turned right, the upright image's left column becomes the top row
    let different = 0;
    for (let y = 0; y < upright.height; y++) {
      for (let x = 0; x < upright.width; x++) {
        const from = (y * upright.width + x) * 4;
        const to = (x * turned.width + (upright.height - 1 - y)) * 4;
        if (Math.abs(upright.data[from] - turned.data[to]) > 8) different++;
      }
    }
    assert.equal(different, 0, "pixels are those of the upright image, turned");

    const back = await capture();
    assert.deepEqual(
      [back.width, back.height],
      [upright.width, upright.height],
      "upright again once the page is turned back",
    );
  });

  it("claude.ai pane mounts beside the PDF, fills a chat box, and unmounts cleanly", async function () {
    this.timeout(60_000);
    const host = (reader as unknown as { _tabContainer: Element })
      ._tabContainer;
    const before = host.children.length;
    const pane = mountPane(reader, {
      width: 400,
      onClose: () => undefined,
      onResize: () => undefined,
    });
    assert.isNotNull(pane);

    assert.strictEqual(
      mountPane(reader, {
        width: 400,
        onClose: () => undefined,
        onResize: () => undefined,
      }),
      pane,
      "mounting twice reuses the pane",
    );
    assert.equal(host.children.length, before + 2, "splitter + pane");

    assert.isTrue(loadInPane(pane, CHAT_FIXTURE, SYSTEM));
    const filled = await fillChatBox(
      pane,
      {
        bytes: new Uint8Array([37, 80, 68, 70]),
        fileName: "paper.pdf",
        text: "Hello",
      },
      { origin: "data:", timeoutMs: 15_000 },
    );
    assert.equal(filled, "ok", "fixture editor and file input were filled");
    const title = await until(() => {
      const t = (pane.browser as { contentTitle?: string }).contentTitle ?? "";
      return t === "paper.pdf|Hello" ? t : null;
    }, 10_000);
    assert.equal(title, "paper.pdf|Hello");

    // A page without claude.ai's editor: fill reports failure (clipboard fallback)
    assert.isTrue(loadInPane(pane, NO_EDITOR_FIXTURE, SYSTEM));
    assert.equal(
      await fillChatBox(
        pane,
        { bytes: null, fileName: "", text: "Hello" },
        { origin: "data:", timeoutMs: 2_000 },
      ),
      "no-editor",
    );

    unmountPane(reader);
    assert.isNull(getPane(reader));
    assert.equal(host.children.length, before, "no pane DOM left behind");
  });

  for (const scope of ["its window", "every window"]) {
    it(`closing panes in ${scope} stops watching one whose tab is already gone`, async function () {
      const pane = mountPane(reader, {
        width: 400,
        onClose: () => undefined,
        onResize: () => undefined,
      });
      assert.isNotNull(pane);
      const win = pane.container.ownerDocument!.defaultView!;
      // Records listeners in place of a browser, so nothing loads claude.ai;
      // filling the chat box then fails at once, which startPaneChat rejects on
      // here because the toolkit's globals only exist in the plugin
      const watching = new Set<unknown>();
      pane.browser = {
        loadURI: () => undefined,
        addProgressListener: (l: unknown) => watching.add(l),
        removeProgressListener: (l: unknown) => watching.delete(l),
        get currentURI() {
          throw new Error("no page");
        },
      };
      const started = startPaneChat(attachment).catch(() => undefined);
      await until(() => watching.size, 5_000, 10);
      assert.equal(watching.size, 1, "watching for the first chat");

      // A closed or moved tab takes the pane's DOM with it, without telling us
      pane.splitter.remove();
      pane.container.remove();
      assert.isNull(getPane(reader));
      closeAllPanes(scope === "its window" ? win : undefined);
      assert.equal(watching.size, 0, "stopped watching");
      await started;
    });
  }

  it("claude.ai pane splitter trades width with the PDF, leaving no gap", async function () {
    this.timeout(30_000);
    const host = (reader as unknown as { _tabContainer: Element })
      ._tabContainer;
    const readerBrowser = host.querySelector(":scope > browser.reader");
    assert.ok(readerBrowser, "reader tab holds the PDF browser");
    const pane = mountPane(reader, {
      width: 400,
      onClose: () => undefined,
      onResize: () => undefined,
    });
    assert.isNotNull(pane);
    try {
      const win = host.ownerDocument.defaultView as Window & {
        // Firefox 153+ (Zotero 11)
        synthesizeMouseEvent?: (
          type: string,
          x: number,
          y: number,
          init: { button: number; buttons: number; clickCount: number },
        ) => boolean;
        // Firefox 140 (Zotero 10)
        windowUtils: {
          sendMouseEvent: (
            type: string,
            x: number,
            y: number,
            button: number,
            clickCount: number,
            modifiers: number,
          ) => void;
        };
      };
      /** Send a trusted left-button mouse event at window coordinates. */
      const mouse = (
        type: string,
        x: number,
        y: number,
        buttons = type === "mouseup" ? 0 : 1,
      ) => {
        const clickCount = type === "mousemove" ? 0 : 1;
        if (win.synthesizeMouseEvent) {
          win.synthesizeMouseEvent(type, x, y, {
            button: 0,
            buttons,
            clickCount,
          });
        } else {
          win.windowUtils.sendMouseEvent(type, x, y, 0, clickCount, 0);
        }
      };
      const frame = () =>
        new Promise<void>((r) => {
          win.requestAnimationFrame(() => {
            r();
          });
        });
      await frame();
      /** Drag the splitter horizontally by dx with trusted mouse events,
       * pressing `offset` px from its left edge (default: its center). */
      const drag = async (dx: number, offset?: number) => {
        const box = pane.splitter.getBoundingClientRect();
        const x = box.left + (offset ?? box.width / 2);
        const y = box.top + box.height / 2;
        mouse("mousedown", x, y);
        await frame();
        for (let i = 1; i <= 10; i++) {
          mouse("mousemove", x + (dx * i) / 10, y);
          await frame();
        }
        mouse("mouseup", x + dx, y);
        await frame();
      };
      const width = (el: Element) => el.getBoundingClientRect().width;
      const gap = () =>
        pane.splitter.getBoundingClientRect().left -
        readerBrowser.getBoundingClientRect().right;

      const start = width(pane.container);
      await drag(-150);
      assert.approximately(
        width(pane.container),
        start + 150,
        5,
        "dragging left widens the pane",
      );
      await drag(200);
      assert.approximately(
        width(pane.container),
        start - 50,
        5,
        "dragging right narrows the pane",
      );
      assert.approximately(gap(), 0, 1, "no gap between PDF and splitter");

      const narrowed = width(pane.container);
      await drag(-100, 7);
      assert.approximately(
        width(pane.container),
        narrowed + 100,
        5,
        "a press 7px into the splitter still drags it",
      );

      // claude.ai's sidebar edge is a few px inside the page: the splitter must
      // not cover it, even after a drag past the pane's minimum width
      const edgeTarget = () => {
        const box = (pane.browser as Element).getBoundingClientRect();
        return host.ownerDocument.elementFromPoint(
          box.left + 1,
          box.top + box.height / 2,
        );
      };
      assert.isTrue(edgeTarget() === pane.browser, "page edge is reachable");
      await drag(600);
      assert.approximately(width(pane.container), 280, 1, "minimum width");
      assert.approximately(gap(), 0, 1, "no gap at the minimum width");
      assert.isTrue(
        edgeTarget() === pane.browser,
        "page edge is reachable at the minimum width",
      );

      const background = () =>
        win.getComputedStyle(pane.splitter)?.backgroundColor;
      const hover = async (x: number) => {
        const box = pane.splitter.getBoundingClientRect();
        mouse("mousemove", box.left + x, box.top + box.height / 2, 0);
        await frame();
        await frame();
      };
      await hover(-50);
      const idle = background();
      await hover(5);
      assert.notEqual(background(), idle, "hovering highlights the splitter");
      await hover(-50);
      assert.equal(background(), idle, "the highlight ends with the hover");
      const popupset = host.querySelector(":scope > popupset");
      if (popupset) assert.equal(width(popupset), 0, "popupset stays empty");
      assert.equal(
        pane.splitter.previousElementSibling?.className,
        "reader",
        "the splitter's left neighbor is the PDF browser",
      );
      assert.isTrue(
        pane.splitter.nextElementSibling === pane.container,
        "the pane follows the splitter",
      );
    } finally {
      unmountPane(reader);
    }
    assert.isNull(readerBrowser.getAttribute("width"), "no leftover width");
    assert.equal(
      (readerBrowser as HTMLElement).style.width,
      "",
      "no leftover inline width",
    );
  });
});
