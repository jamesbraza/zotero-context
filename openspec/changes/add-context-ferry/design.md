# Design: add-context-ferry

## Context

Zotero 7 plugin (`zotero-plugin-scaffold` + `zotero-plugin-toolkit`, TypeScript). Zotero's reader is its own viewer built on a forked pdf.js (repo: `zotero/reader`), embedded in an iframe. Official plugin surface is small (`Zotero.Reader.registerEventListener` for popups/menus); everything richer goes through unofficial internals (`reader._internalReader`, `_primaryView`, pdf.js `PDFViewerApplication`), which churn between releases (zotero/zotero#3373 tracks better APIs).

Research established (see exploration session, 2026-07-21):

- Zotero's reader already ships per-character geometry (`chars` arrays with rects and word/line-break flags via `getPageData`) and word/line snap-selection utilities (`src/pdf/selection.js`: `getClosestOffset`, `getRectsFromChars`, `getSelectionRanges`).
- Zotero's sentence infrastructure, `sdt-segments.ts` (segmentation via `sentencex-ts`, handling hyphenation/citation markers) and `sdt/position-mapper.ts` (sentence span → pageIndex + rects), ships in Zotero 10, built on its Structured Document Text; Zotero 9's Read Aloud built segments from page chars with `Intl.Segmenter`. AGPL, portable into this AGPL plugin.
- `zotero-plugin-toolkit` `ClipboardHelper` supports `addText`, `addImage(dataURL)`, `addFile(path)`.
- No existing MCP server exposes live reader state; `cookjohn/zotero-mcp` proves an MCP server can run in-process inside a Zotero plugin on a local HTTP port.
- claude.ai/desktop accept pasted images (PNG/JPEG, 5MB); mixed text+image single paste and clipboard
  _file_ paste are unverified.

**Spike S2 findings (2026-07-21, Zotero 9.0.6, resolved — formalized into test/adapter-smoke.test.ts, task 8.2):**

- **Current Zotero stable is 9.0.6**, not 7.x. Dev loop: Linux Zotero tarball under WSLg (`.env` points at `~/.local/opt/Zotero_linux-x86_64`; requires `libasound2t64` + `libdbus-glib-1-2`).
- `reader._internalReader._primaryView` reachable; pdf.js (`PDFViewerApplication`) lives directly in the reader iframe (no nested iframe on 9.0.6).
- **Sentence segments are shipped and callable**: `view._initReadAloudSegments()` returns segments `{anchor, text, position: {pageIndex, rects}, granularity, offsetStart, offsetEnd}` (212 for a 15-page paper), cached on `view._readAloudSegments`. D2 therefore becomes: _call this machinery via the adapter, filter by granularity_; porting sdt-segments/sentencex-ts is the fallback if the private API churns. `sentencex-ts` dependency deferred until needed. The call is a fragile one-shot — it stashes its guard promise before computing and permanently stashes empty results if run before the document loads — so the adapter reads the stash, gates the first call on `numPages`, and clears poisoned stashes (measured: view appears ~1.2s after `Reader.open` resolves, segments at ~3.6s). _The predicted churn landed_: Zotero 10 removed this machinery (caught by the smoke suite on beta CI, 2026-07-23); see spike S3 and D2.
- Per-char geometry confirmed: `view._pdfPages[pageIndex].chars` with `{c, u, rect, inlineRect, fontSize, fontName, bold, italic, baseline, offset, pageIndex, ...}` — the fallback path and hit-testing substrate.
- Outline: `pdfDocument.getOutline()` **throws over Xrays** (TypedArray access); works via `Components.utils.waiveXrays(...)` — returned 7 titled items with dests. `view._outline` exists but is lazily populated.
- Page canvases present (4 mounted, 960×1242 at default zoom) for area rendering; `getPageData` present on the pdfDocument proxy.
- Programmatic selection exists: `view._setSelectionRanges` / `_getAnnotationFromSelectionRanges` on the view prototype; `view._selectionRanges` readable.
- Caution: Read Aloud is partly monetized (`_onPurchaseReadAloudCredits`) — we use only the local segmentation, never the TTS/credit path.

**Spike S3 findings (2026-11-15, Zotero 10.0.8, resolved — formalized into test/adapter-smoke.test.ts, task 10.4):**

- Zotero 10 builds Structured Document Text (SDT) per document with a local layout model (it backs Read Aloud and Reading Mode). `Zotero.SDT` exposes `getPack`, `ensure`, `getReader`; first generation took 0.9 s for the 15-page fixture, cached afterwards.
- On desktop no segment builder is callable (`getReadAloudSegments` is mobile-only; `_requestReadAloudSegments` needs Read Aloud playing), but the reader's `_internalReader._loadSDT()` → `{structure, mapper}` works from chrome with `waiveXrays` on the result and `cloneInto(range, readerWindow)` for mapper arguments. It resolves only after generation, caches success, and clears its promise on failure.
- `mapper.sdtToSourcePosition({start, end})` → `{pageIndex, rects, nextPageRects?}` in PDF units (the chars' space), one rect per line; sub-ranges map exactly. `sourceToSDTPosition` is the reverse.
- Fixture structure: 142 typed blocks (paragraph, heading, caption, math, table, list, image) with `excluded` (running headers, footers, page numbers) and `auxiliary` flow, part chains across column/page breaks, and outline items that reference blocks. Image blocks are followed by their captions; the title/author block is misclassified as `table` (flagged non-body flow).
- `_primaryView._pdfRenderer.renderRegionCrops(pageIndex, rects)` renders PNG crops offscreen from pdf.js, independent of zoom (37 ms for a figure).
- Unverified: scanned/OCR PDFs and large documents.

**Sentence-geometry alignment (2026-07-22, hard-won; superseded by D2's structured-text path, which needs no char alignment):** segment text is
dehyphenated and ligature-expanded relative to the char-unit array, so naive
character counting drifts sentence→rect mapping within affected paragraphs
(symptom: glow offset by characters, or by whole lines when drift crosses a
line break — document-dependent, which masqueraded as environment/transform
bugs through a long diagnostic arc). Mapping must walk text and char units
together (`alignTextToChars` in core/sentences.ts): ligature units absorb
several letters, hyphen units absent from text are skipped, unalignable
content falls back to visual-line targets. Related hardening from the same
arc: reader-internal arrays must be cloned at the adapter boundary (Xray
waivers make privileged callbacks into their methods throw), and all PDF↔
client conversion goes through the pdf.js page viewport normalized by the
canvas's CSS rect (Zotero's CSS zoom drifts from viewport scale).

## Goals / Non-Goals

**Goals:**

- Grab-to-pastable in ≲2 clicks with provenance always attached; clicks-not-drags throughout.
- **Grabs are lean pointers (deixis), not content dumps**: the full PDF in the chat is the content; a grab's job is to _locate_ unambiguously, never to duplicate document content into headers. Cross-paper references are served by fetching the actual paper (MCP `fetch_pdf`), not by paraphrasing it into a grab.
- One action ferries any number of grabs into the chat (clipboard bundle or MCP pull).
- Keep the interesting logic viewer-agnostic for a future browser-extension sibling.
- Contain private-API breakage behind one adapter module.

**Non-Goals:**

- Embedded chat UI, AI API calls, or prompt management (the user's existing chat is the UI).
- Element-picking (auto-bounding figures), persistent grab annotations, writing chat output back to Zotero, browser extension (roadmap, not v0.1). Linking chats to papers (metadata-only notes, never chat content) is in v0.1 via `add-chat-links`.
- Live reader-state sync (current scroll/tab) — the grab trail is the source of truth, not "what is open right now". A "what's on screen" co-reading tool was considered and deliberately skipped.
- Context enrichment beyond locators (resolving citation markers, notation definitions, surrounding paragraphs into headers) — rejected as duplicative of the attached PDF; see the lean-pointers goal.

## Decisions

### D1: Three-layer architecture

```text
┌────────────────────────────────────────────────────────┐
│ shell (Zotero-specific)                                │
│   grab-mode UI, hotkeys, toolbar, prefs, MCP server    │
├────────────────────────────────────────────────────────┤
│ core (viewer-agnostic, no Zotero imports)              │
│   sentence segmentation over char geometry, grab trail,│
│   provenance/bundle rendering, rendering profiles      │
├────────────────────────────────────────────────────────┤
│ reader adapter (all private-API access, one module)    │
│   chars/getPageData, outline, selection, overlay mount,│
│   area image rendering                                 │
└────────────────────────────────────────────────────────┘
```

Core consumes plain data (char rects, page text, item metadata) so the browser-extension sibling can reuse it over stock pdf.js, and is kept publishable as a standalone package (the ambient standardization goal — bundle format + tool contract documented once stable). Every `wrappedJSObject`/`_internalReader` touch lives in the adapter; nothing else may import reader internals. _Alternative considered_: direct integration throughout — faster now, but couples the product logic to APIs Zotero explicitly reserves the right to break.

### D2: Sentence-snap assembled from Zotero's own machinery

Sentences come from Zotero's structured text (spike S3), loaded once per reader via the adapter (`_loadSDT`). `src/core/sdt-sentences.ts` walks leaf blocks in reading order, pruning `excluded` flow and image blocks (`auxiliary` flow such as captions and footnotes stays snappable); joins part chains split across columns/pages, without a space where the break falls inside a token (a hyphen, slash, or opening bracket before it, closing punctuation after it, or a decimal continuing a number) and keeping any hyphen left at a break, since SDT removes line-break hyphens itself and flags them; splits each chain with `sentencex-ts` (MIT; Zotero's own splitter — better than `Intl.Segmenter` on abbreviations and citations), hiding superscript footnote and citation markers from it as Zotero's Read Aloud does, so a marker after a period can't merge two sentences, while keeping them in the grabbed text; and cuts each sentence into one SDT range per part, since parts need not be adjacent in content order. The adapter maps every range through the reader's position mapper; the segment cache indexes the sentences per page, so a sentence crossing a page break is a target on both pages. Hover hit-tests against sentence rects; overlay layer draws the glow; click emits a text grab; shift-click extends the sentence range.

A completed `_loadSDT` with no usable sentences (password-protected or failed extraction, no text) is final for the reader session: the hover gate closes and area grab keeps working, rather than every hover re-running extraction while clicks are swallowed as pending. Reopening the reader retries.

_Alternatives_: porting Zotero 10's `sdt-segments.ts` (AGPL, but it imports helpers from `zotero/structured-document-text`, which has no license — so the walking here is written against the SDT schema); rebuilding Zotero 9's paragraphs from char flags (loses the layout model's reading order and header/footer exclusion); third-party libraries (none attach to Zotero's embedded reader — verified). If Zotero exposes `getReadAloudSegments` on desktop, switch to it.

### D3: Two-click area grab, ephemeral image rendering

First click anchors a corner; a preview rectangle tracks the cursor; second click completes; Esc cancels. The region renders to PNG **offscreen, through the reader's own `_pdfRenderer.renderRegionCrops`** via the adapter — no annotation is created (cleanest ephemeral path). The reader blends its color theme into the page canvas as it draws, so copying that canvas (the original approach, now the fallback) gave dark grabs under a dark theme; `renderRegionCrops` skips the theme, and is sharp at any zoom. _Alternative considered_: silently create a Zotero area annotation, read its cached PNG, delete it — proven pipeline, but pollutes sync/undo surface and violates ephemerality if cleanup fails; keep as fallback if direct canvas rendering hits rendering-scale issues.

### D4: Grab trail as the shared model

Append-only in-memory session log: `{ ts, kind: text|image, payload, source: { itemKey, pageLabel, section?, citation } }`. Multi-paper by construction (each grab self-identifies its paper, so citation-hopping across reader tabs needs no tab tracking). Both delivery paths consume the trail; "first grab of session per paper" (full citation vs. compact locator) is computed from it. Not persisted across Zotero restarts in v0.1.

### D5: Provenance from Zotero metadata + PDF outline

First grab per paper per session: full citation via Zotero's citeproc/QuickCopy plus page. Subsequent: `§<outline section>, p. <pageLabel>`. Section resolved from structured text: the grab's block, then the last outline heading at or before it in reading order, which holds up across columns. Fallback: mapping grab height into the PDF outline (adapter), which Zotero can take seconds to generate. Image grabs also get their figure or table number: numbered captions are assigned to figures across the whole page, since distance alone can't tell whether a caption between two figures belongs to the upper or lower one. When the PDF has no outline or resolution fails, degrade to page-only — never block a grab on missing structure. Headers are plain markdown for chat-target portability.

### D6: Clipboard delivery with a floor and an experiment

Floor (guaranteed): each grab immediately writes the clipboard via `ClipboardHelper` — text grabs as `header + quoted text`, image grabs as native image **with the provenance header rendered as a thin caption strip inside the PNG** (spike S1 follow-up showed rich apps take only the image flavor from a mixed paste). Experiment (spike S1): "copy session bundle" composes one HTML clipboard flavor with embedded `data:` URI images so a single paste carries interleaved text + images into claude.ai. If the experiment fails, bundle falls back to text-only bundle + images copied sequentially. Paper-intro action writes citation + abstract + "PDF attached" text (and `addFile(pdfPath)` where spike S3 proves file paste works).

### D7: Localhost grab hub — MCP server first, push channel next

**(Amended 2026-07-24 after design grilling; supersedes the original sketch.)**

The hub is **minimal in v0.1**: a thin subscription point (`onGrab`/`onTrailChange`) on the existing trail — no pub/sub infrastructure, no event replay, no consumer registry. MCP is pull-based and never subscribes; it just holds a trail reference. The v0.2 zero-paste browser extension (WebSocket consumer pushing grabs into the claude.ai composer) will be the first real subscriber and shapes event payloads then, when its requirements are concrete. Speculative bus infra with no v0.1 consumer would be an untested seam.

**Transport hosting**: the SDK's `StreamableHTTPServerTransport` is Node-coupled (`http.IncomingMessage`/`ServerResponse`) and cannot run in Zotero's Firefox environment. The HTTP layer is Mozilla's **httpd.js**, which ships in Zotero's platform (`chrome://remote/content/server/httpd.sys.mjs`) and owns sockets, parsing, routing, and Host-identity validation; it pairs with the SDK's `McpServer` via a **custom `Transport` implementation** (small interface: `start`/`send`/`close`/`onmessage`) — the SDK owns protocol correctness and tool schemas; we own only the thin glue. **Stateless**: plain JSON response per POST, no SSE, no session IDs (Streamable HTTP permits this; Claude Code and desktop handle it). Mounting on Zotero's own connector server (port 23119) was considered and rejected: shared well-known port, no independent lifecycle control. Default port **23122**, continuing the de facto Zotero block (23119 connector, 23120 zotero-mcp) while skipping 23121, which zotero-filelink-bridge, zotero-notebooklm, and aiops-lmstudio-zotero-plugin already bind.

**Lifecycle**: **off by default** — enable toggle in prefs (consent-to-exist; JetBrains-style posture). Prefs pane shows a live status line (running on port / disabled: port in use / off), port field, and copy-setup buttons. Graceful disable on bind failure; clipboard path never depends on the server.

**Security posture** (researched 2026-07-24 against ecosystem practice; the majority no-auth posture is what earned MCP Inspector CVE-2025-49596, a 9.4 RCE via browser→localhost DNS rebinding, and the SDK's off-by-default rebinding protection is CVE-2025-66414):

- Bind 127.0.0.1 only.
- Host validation is httpd.js's identity layer (foreign Hosts rejected before handlers run — smoke tests pin this platform behavior so Zotero-upgrade churn is caught in CI, per the 8.2 idiom); Origin validation is ours (httpd has no Origin handling; reject unknown browser Origins, accept origin-less native clients). The SDK's built-in options are Node-coupled and deprecated in favor of external middleware anyway.
- Bearer token minted on first enablement, persisted in a Zotero pref. Friction is absorbed by the prefs pane rendering paste-ready artifacts: the `claude mcp add --transport http ... --header "Authorization: Bearer <token>"` command and a cross-client `mcpServers` config JSON (Claude desktop, Cursor, and other GUI clients), plus the raw token (recovery for client header bugs). Precedents: MCP Inspector's minted token + prefilled snippet; obsidian-local-rest-api's settings-pane key.
- Retrieval tools are trail-scoped: the server can only serve papers grabbed this session — a deliberate bounding property, kept even when loosening would be convenient.

**Tools** (not MCP resources — resources are flaky for large content in Claude desktop and require manual attaching):

- `list_grabs` — asymmetric payloads: text grabs inline (full quote + provenance; sentence-scale text is cheap), image grabs as stubs (id, locator, caption, dimensions, bytes). Filters: `paper`, `since` (monotonic trail **watermark**, not timestamp); every response carries the current watermark for delta pulls.
- `get_grab` — full payload of one grab; images as MCP image content blocks (a grab-sized PNG is tens of KB — fine).
- `get_paper` — metadata + abstract for an item in the trail.
- `fetch_pdf(paper_id)` — **path-only** (amended 2026-07-24, simplification pass): returns the attachment's local file path + size. A base64 mode was designed (grill Q5) then cut: high-entropy base64 tokenizes at ~1.4 chars/token (measured with tiktoken cl100k/o200k), so even a 1MB PDF is ~1M tokens in a tool result — beyond any client's ingestible size, making the mode unverifiable speculation. Clients with filesystem access (Claude Code) read the path; Claude desktop gets PDFs via the clipboard paper-intro flow (S3). This also decouples MCP from the rendering-profile pref (6.2), which stays clipboard-scoped.

Advisory only, no "current tab" pointer — the trail is the stable identity. Primary v0.1 clients: **Claude Code** (first-class: path-based PDF reads, watermark delta loop) and Claude desktop. claude.ai cannot reach localhost MCP at all — it stays clipboard-only until the v0.2 extension.

### D8: Grab mode activation

Toolbar button + hotkey, with a pref choosing hotkey semantics (toggle vs. press-and-hold). Visible indicator (toolbar state + cursor change) whenever active. Grab mode suppresses its overlays instantly on exit; it does not modify Zotero's native selection/annotation tools, it sits above them.

**Spike S1/S3 findings (2026-07-21, Windows Zotero → claude.ai in Brave, via test/spike shortcuts):**

- **S1 resolved — mixed HTML single-paste does NOT work**: claude.ai ingests the HTML flavor's text (formatting preserved) but silently drops embedded `data:` URI images. Session bundle therefore ships as _text bundle + sequential image copies_ on the clipboard path; one-action multi-grab batching with images is exclusively MCP's job (D7).
- Native image flavor pastes fine (floor combo image arrived as an attachment), but **an accompanying text flavor is not taken by claude.ai (or Word) on the same paste** — rich apps prefer the image representation. Notepad++ check confirmed both flavors coexist on the Windows clipboard (text-only apps take the text), so this is receiver-side preference, not a compose bug. Consequence for D6: image grabs carry provenance as a **caption strip rendered into the PNG** (thin header bar burned into the image); the text flavor is still written alongside as a free bonus for text-only targets.
- **S3 resolved — clipboard file paste WORKS**: `ClipboardHelper.addFile(pdfPath)` + Ctrl+V attaches the full PDF to claude.ai on Windows. The paper-intro action can automate PDF delivery push-style; no download/upload dance. (Claude desktop and non-Windows platforms untested.)

## Risks / Trade-offs

- [Reader internals churn between Zotero point releases] → all access confined to the adapter; CI runs `zotero-plugin test` against current Zotero; adapter failures degrade features (e.g. sentence-snap off) rather than crash; a public Zotero API for structured-text segments (e.g. desktop `getReadAloudSegments`) is the future exit ramp.
- [Mixed text+image single paste may not land in claude.ai (S1)] → floor design (per-grab paste) already satisfies daily use; bundle degrades to text+sequential images.
- [Sentence segmentation quality on messy PDFs (two-column, math-heavy)] → sentencex over Zotero's layout-model text is the current best-in-class; imperfect snaps are still grabbable via shift-extend or area grab.
- [Zotero's structured text drops spaces at font-style switches] → highlights can start one space early and grabbed text can lose that space (e.g. "Figure 11:Evaluation"); reported upstream (backlog 10.5); no plugin workaround, since one would bring back char-geometry code.
- [Per-page precompute cost on large PDFs] → lazy per-page, cached, computed only in grab mode.
- [Clipboard behavior differences (Linux/WSL vs Windows/macOS)] → ClipboardHelper has per-platform fallbacks; verify on the user's actual platforms early (Windows host is primary).
- [MCP port conflicts / client setup friction] → configurable port, graceful disable, README recipes for Claude desktop/Code; clipboard path is always available.

## Migration Plan

Greenfield feature on a scaffold repo; no migration. Ship order inside v0.1: spikes (S1–S3) → adapter + area grab + provenance + clipboard floor (usable build) → sentence-snap → trail bundle → MCP server.

## Open Questions

- S1: does an HTML clipboard flavor with embedded images paste into claude.ai as text + attached images?
- S2: exact working internals paths on current Zotero 7 (chars via `getPageData`, outline, page canvas access) — verify in a throwaway build first.
- S3: does `addFile(pdf)` + paste attach the PDF in claude.ai (per platform)?
- ~~Default hotkey choice and default MCP port~~ — resolved: hotkeys shipped fixed (binding pref is backlog 10.2); MCP port defaults to 23122 (D7, amended; 23121 is taken by existing AI-bridge plugins).
- ~~Whether `fetch_pdf` returns a filesystem path or base64 content~~ — resolved: `mode` tool parameter, `path` default, capped base64 (D7, amended); not profile-dependent.
- Element-picking (roadmap): docling-class local Python sidecar (plugin-managed process) vs. small ONNX layout model in-process (e.g. DocLayout-YOLO export). Constraint either way: local-only, small, optional, two-click box as fallback. Decide when that feature is scheduled; v0.1 only needs the overlay/hit-test seam to accept a second hit-test source, which the sentence-rect design already provides.
