/** Fixtures shared by the suites that need a reader tab, but no network. */
import {
  type ChatPane,
  fillChatBox,
  loadInPane,
  mountPane,
} from "../src/adapter/chat-pane";

/** A one-page PDF with a line of text. */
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

export async function importTinyPdf(name: string): Promise<Zotero.Item> {
  const path = PathUtils.join(PathUtils.tempDir, `zc-${name}.pdf`);
  await IOUtils.writeUTF8(path, tinyPdf(`The ${name} paper.`));
  const attachment = await Zotero.Attachments.importFromFile({
    file: path,
    contentType: "application/pdf",
  });
  await IOUtils.remove(path);
  return attachment;
}

export async function until(
  fn: () => boolean,
  timeoutMs = 5_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!fn() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  return fn();
}

/**
 * A stand-in for claude.ai's chat page. Its title is `<load ID>|<edits>|<text>`:
 * a load ID that hasn't changed means the page was never reloaded, and the edit
 * count tells one fill from two. The editor appears after `editorDelayMs`.
 */
export const chatPage = (editorDelayMs = 0) =>
  "<title>loading</title><body><script>" +
  "const id = Math.random().toString(36).slice(2); let edits = 0;" +
  "setTimeout(() => {" +
  "const ed = document.createElement('div'); ed.className = 'ProseMirror';" +
  "ed.contentEditable = 'true'; document.body.append(ed);" +
  "const up = () => { document.title = [id, edits, ed.textContent].join('|'); };" +
  "ed.addEventListener('input', () => { edits++; up(); }); up();" +
  `}, ${String(editorDelayMs)})</script>`;

export const chatPageUrl = (editorDelayMs = 0) =>
  `data:text/html;charset=utf-8,${encodeURIComponent(chatPage(editorDelayMs))}`;

/** Load a `data:` page, which only a system-triggered load may (loadInPane). */
export function loadFixture(pane: ChatPane, url = chatPageUrl()): void {
  loadInPane(pane, url, Services.scriptSecurityManager.getSystemPrincipal());
}

export const fill = (pane: ChatPane, text: string) =>
  fillChatBox(
    pane,
    { bytes: null, fileName: "", text },
    { origin: "data:", timeoutMs: 10_000 },
  );

/** The parts of a pane's <browser> the tests use. */
export const browserOf = (pane: ChatPane) =>
  pane.browser as {
    contentTitle?: string;
    currentURI: { spec: string };
    documentURI: { spec: string } | null;
    addProgressListener: (listener: object, mask: number) => void;
    swapFrameLoaders: () => void;
  };

export const pageTitle = (pane: ChatPane) => browserOf(pane).contentTitle ?? "";

export function mount(reader: _ZoteroTypes.ReaderInstance): ChatPane {
  const pane = mountPane(reader, {
    width: 400,
    onClose: () => undefined,
    onResize: () => undefined,
  });
  if (!pane) throw new Error("pane didn't mount");
  return pane;
}

/** A pane with text typed in its chat box and not sent. */
export async function paneWithDraft(
  reader: _ZoteroTypes.ReaderInstance,
): Promise<ChatPane> {
  const pane = mount(reader);
  loadFixture(pane);
  const filled = await fill(pane, "Draft");
  if (filled !== "ok" || !(await until(() => /Draft/.test(pageTitle(pane))))) {
    throw new Error(`fixture page wasn't filled: ${filled}`);
  }
  return pane;
}
