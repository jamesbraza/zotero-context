# Tasks: add-context-ferry

## 1. De-risking spikes (throwaway code, findings recorded in design.md)

- [x] 1.1 S2: In a dev build, verify reader-internals access paths on current Zotero (9.0.6): `chars`/`getPageData` per page, `getOutline()` (needs `waiveXrays`), page canvas access, shipped sentence segments via `_initReadAloudSegments()`; findings recorded in design.md
- [x] 1.2 S1: Test mixed text+image single paste into claude.ai via an HTML clipboard flavor with embedded data-URI images — FAILED (text ingested, images dropped); bundle strategy = text bundle + sequential images, MCP for true batching
- [x] 1.3 S3: Test `ClipboardHelper.addFile(pdfPath)` + paste into claude.ai on Windows — WORKS (full PDF attaches); paper-intro flow can automate PDF delivery

## 2. Foundations

- [x] 2.1 Dependencies: `sentencex-ts` superseded (Zotero 9's shipped segments + `Intl.Segmenter` cover it);
      `@modelcontextprotocol/sdk` moves to task 7.2 where it's first needed
- [x] 2.2 Create three-layer module structure (`src/core/`, `src/adapter/`, `src/modules/` shell) with lint rule/convention barring Zotero imports in core and internals access outside the adapter
- [x] 2.3 Implement reader adapter: page chars/text access, outline access, page-region-to-PNG rendering, overlay mount/unmount — with graceful failure results (no throws to callers)
- [x] 2.4 Define core grab model and trail (append-only log, multi-paper sources, first-grab-per-paper tracking)

## 3. Grab mode

- [x] 3.1 Toolbar button + hotkey registration shipped (toggle semantics); press-and-hold pref
      deferred to backlog 10.2
- [x] 3.2 Mode state machine with visible indication (button state, cursor) and clean teardown of overlays/listeners on exit and Escape

## 4. Area grab + provenance + clipboard floor (first usable build)

- [x] 4.1 Two-click capture interaction: corner anchor, cursor-tracking preview rectangle, Escape cancel
- [x] 4.2 Region-to-PNG rendering via adapter (annotation-pipeline fallback was unnecessary; canvas
      path works). Ephemerality holds by construction: no annotation/save APIs are called anywhere,
      enforced by an eslint `no-restricted-syntax` guard over `src/`
- [x] 4.3 Provenance builder: full citation from item metadata on first grab per paper per session;
      compact `§, p.` locator after; outline→section mapping with page-only fallback
- [x] 4.4 Clipboard floor: per-grab immediate copy (text grabs as header+quote; image grabs as native image + header text flavor) via ClipboardHelper
- [x] 4.5 Manual end-to-end check: read a real paper, grab a figure and a formula, paste both into claude.ai with correct headers

## 5. Sentence-snap text grab

- [x] 5.1 Text segments via the adapter calling Zotero 9's shipped `_initReadAloudSegments()` (superseded porting sdt-segments/sentencex-ts, which remains the fallback if the private API churns); cached per reader (replaced by structured text in 10.4)
- [x] 5.2 Hover hit-testing + sentence glow overlay; no-text-layer pages degrade silently
- [x] 5.3 Click-to-grab and shift-click range extension in reading order
- [x] 5.4 Manual check on a two-column (GoBI) and math-heavy (Attention) paper — exposed and fixed the
      sentence-geometry drift (ligatures/dehyphenation); scans fall back to line targets as designed

## 6. Trail delivery

- [x] 6.1 Session-bundle copy action implementing the one-action invariant with the S1-chosen
      composition (text bundle + sequential image copies, multi-step delivery surfaced to user)
- [ ] 6.2 Rendering profiles: rich paste vs. file-path-on-disk (write grab images to a stable directory, reference paths in text); profile pref
- [x] 6.3 Paper-intro action: citation + abstract + "PDF attached" blurb; include PDF file on
      clipboard where S3 proved support

## 7. MCP server

- [x] 7.1 Minimal grab hub: thin subscription point (`onGrab`/`onTrailChange`) on the existing trail in core — no pub/sub infra or event replay (v0.2's WebSocket consumer shapes event payloads when it arrives); MCP holds a trail reference and does not subscribe
- [x] 7.2 Server lifecycle (off by default): platform httpd.js HTTP layer + SDK `McpServer` via a custom `Transport` (stateless JSON-per-POST, no SSE); add `@modelcontextprotocol/sdk` dependency; 127.0.0.1 bind and Host validation via httpd.js (smoke-tested), Origin validation ours, default port 23122, bearer token minted on first enablement into a Zotero pref; prefs pane with enable toggle, port field, live status line, and copy-ready setup artifacts (`claude mcp add` command + cross-client `mcpServers` JSON + raw token); graceful disable on bind failure, clean shutdown
- [x] 7.3 Tools: `list_grabs` (asymmetric: text inline with provenance, image stubs; `paper` + `since`-watermark filters, watermark in every response), `get_grab` (images as MCP image content blocks), `get_paper`, `fetch_pdf(paper_id)` returning local path + size (base64 mode cut in simplification pass — see design D7); trail-scoped identity, no focused-tab pointer; unit tests for auth/origin rejection, watermark filtering incl. across-clear monotonicity, stub/inline split, error-id echo
- [ ] 7.4 Verify end-to-end with Claude Code (primary) and Claude desktop: enable server, connect via minted-token snippet, pull grabs, fetch PDF by path, exercise the watermark delta loop; port-conflict graceful-disable check

## 8. Quality and release

- [x] 8.0 Code-review rounds (four-perspective review + Copilot ×2): bug fixes, the degrade+log
      error contract, dead-subsystem cleanup, and four spec clauses amended to shipped v0.1
      behavior — details in branch history. MCP round (2026-07-24): 10 findings fixed
      (monotonic watermark, token-mint crash path, standalone-PDF guard, guarded prefs-pane
      actions, JSON-RPC id echo, timer hygiene) plus a perf/simplification pass (fetch_pdf
      base64 mode cut)
- [x] 8.1 Unit tests for core (test/core.test.ts): trail watermarks/first-per-paper, provenance
      formats, bundle ordering, sentence alignment incl. the balanced ligature/hyphen drift
      regression, snap-target hit-testing/range joins, caption-strip wrapping, and segment-cache
      transient-vs-absent semantics
- [x] 8.2 Formalize the diagnostic spikes into committed adapter smoke tests
      (test/adapter-smoke.test.ts: arXiv fixture imported on demand, chars/segments/outline/
      canvas-crop surfaces + early-race segment convergence) so reader-internals churn is caught
      in CI on Zotero updates
- [ ] 8.3 Tag v0.1.0 release via CI release flow (after groups 7 and 9; the `add-chat-links`
      prerequisite is met: archived 2026-11-20 as `openspec/changes/archive/2026-11-20-add-chat-links/`)

## 9. Documentation

- [x] 9.1 Populate README.md: pitch, install, usage guide + hotkey table, provenance examples,
      grab-button and caption-strip SVG figures (real screenshots can replace the SVGs later)
- [ ] 9.2 README: expanded "MCP server" section written from verified 7.4 steps — purpose/pull-model
      prose, mermaid architecture flowchart (both delivery paths meeting at the trail) and pull-loop
      sequence diagram, two-step setup recipes (enable in prefs, then Claude Code `claude mcp add` /
      cross-client `mcpServers` config JSON), token recovery, port-conflict troubleshooting via the status line,
      security posture as deliberate properties, claude.ai localhost limitation, Windows-Zotero +
      WSL-Claude-Code path caveat (verified 2026-11-20 while building chat links: Claude Code in WSL
      reads `C:\` paths by translating them to `/mnt/c/...` itself; the README already says so)
- [x] 9.3 README: known limitations and roadmap pointers (element-picking deferred, scans use
      line-level snap, browser-extension sibling planned; link openspec change for details)
- [x] 9.4 CONTRIBUTING.md: dev-loop notes (Linux Zotero under WSLg, `.env` setup, Windows XPI
      sanity checks, testing caveats)

## 10. Backlog (unscheduled, post-v0.1)

- [ ] 10.1 Manual granularity toggle (sentence/line/paragraph cycle hotkey + default pref)
- [ ] 10.2 Press-and-hold hotkey semantics pref (deferred from 3.1)
- [ ] 10.3 Session-recap paste size guardrails (warn when bundle text exceeds chat input limits)
- [x] 10.4 Zotero 10 port (Zotero 10 removed `_initReadAloudSegments`): sentences from structured
      text via `_loadSDT` + the reader's position mapper + `sentencex-ts` (design D2, spike S3);
      manifest 10.0–10.*; build target firefox140; non-blocking Zotero beta CI lane
- [ ] 10.5 Known Zotero structured-text issue, to report upstream: SDT drops the space at a
      font-style switch inside a text node and stretches the next glyph's box over the gap (VISTA,
      Han et al. 2026, p. 9, Figure 11 caption: "static.Bottom", "Figure 11:Evaluation"), so
      highlights start one space early and grabbed text loses the space; revisit when Zotero fixes it.
      Zotero 11.0 hasn't changed the code involved (read in its source, not reproduced there)
- [x] 10.6 Area grabs via the reader's offscreen `renderRegionCrops` (sharp at any zoom, original
      PDF colors under any reader theme; canvas crop as fallback)
- [ ] 10.7 One-click figure/table/equation grabs from structured-text blocks with their captions
      (figure and table numbers on two-click grabs are done: `src/core/sdt-layout.ts`)
      (respect `flowClass`: the layout model can misclassify front matter)
- [x] 10.8 Section locators from the structured-text outline (block refs), matched by block area
      (`src/core/sdt-layout.ts`); height on the page alone misplaced grabs in two-column papers
- [ ] 10.9 Paper-intro citation via `Zotero.QuickCopy` (the user's citation style)
- [ ] 10.10 MCP `get_paper_text` over `Zotero.SDT` (trail-scoped, sectioned by the outline). On
      hold: Zotero is building its own MCP server, which reads paper text
      (https://github.com/zotero/zotero/pull/6111, open as of 2026-12-25). Re-check before building
- [ ] 10.11 Structured-text behavior on scanned/OCR PDFs and large documents
- [ ] 10.12 Reader toolbar buttons from a previous plugin instance (⌖ grab mode, 💬 New chat) stay
      in already-open reader tabs after a plugin reload or update and keep calling the old build's
      code until the tab is reopened (seen while building chat links, 2026-11-20). Zotero renders a
      reader's toolbar sections once and never again, on 10 and 11, so remove the buttons on shutdown
      and add them to open readers on startup
- [ ] 10.13 Optional setting to skip Zotero's "Open the claude link with Claude?" confirmation for
      `claude://` links; today it appears each time a chat starts in the Claude desktop app. The pref
      `network.protocol-handler.warn-external.claude` wouldn't stop it, and the one that would
      (`network.protocol-handler.external.claude`) also lets any page shown in Zotero open the app.
      Try launching the handler directly instead (`nsIHandlerInfo.launchWithURI`, untested)
- [ ] 10.14 "Start and link immediately" for other agent harnesses that accept a caller-chosen
      session ID, like Claude Code's `--session-id`: Gemini CLI, Qwen Code, Copilot CLI, and Pi
      (`--session-id`; syntax sources in the archived add-chat-links design.md)
- [ ] 10.15 Resume commands for harnesses that look sessions up per working directory (Gemini,
      Qwen, Pi, Codex) may need a `cd` into the original folder; `claude --resume <id>` was
      verified folder-independent. Revisit if users hit it
- [x] 10.16 Keep the claude.ai pane, and text typed but not sent, when its reader tab moves to
      another window (Zotero 11): `ReaderTab.moveToWindow` swaps only the PDF's browser into a new
      tab, so `followMovedTabs` (`src/adapter/chat-pane.ts`) moves the pane's live page with
      `swapDocShells`, or reopens the same URL if Firefox refuses. Not covered: a tab moved while
      its PDF is still loading, which Zotero closes and recreates instead of moving
- [ ] 10.17 Section labels on Zotero 11 for PDFs with only a few bookmarks: its structured-text
      outline is now exactly the author's bookmarks if there are any, without the headings Zotero
      detected (which 10.0.8 added to flat or sparse ones), so a grab from Results can be labeled
      "Abstract". Count affected papers first: adding detected headings to a good outline is a risk
- [ ] 10.18 Grab mode when the reader swaps its view. After pages are deleted or rotated, its
      listeners are on the old view and cached sentences keep their old positions (key them by view,
      not reader). In Reading Mode, and in the second half of a split, clicks do nothing (at least
      say so)
- [ ] 10.19 Test with the two compatibility prefs Zotero 11 plans to drop flipped:
      `security.allow_unsafe_subscript_loads=false` and `security.chrome_baseline_csp.enabled=true`.
      No known problem; try once by hand before adding a CI lane
- [ ] 10.20 Zotero 12: raise `strict_max_version` once Zotero opens it for plugin testing. Watch
      https://github.com/zotero/zotero/pull/6080, which would change what `Zotero.Reader.open()`
      returns (used by `readerFor` in `src/modules/chat-pane.ts`)

## 11. Manual checks on Zotero 10 (to test)

- [ ] 11.1 The built XPI installs into stock Zotero 10
- [ ] 11.2 On a two-column paper, a sentence crossing a column or page break highlights on both
      sides and grabs as one sentence
- [ ] 11.3 In grab mode, after scrolling a few pages with the mouse wheel only, clicking a sentence
      without moving the mouse first grabs its text, not an area corner
- [ ] 11.4 On a never-opened PDF, entering grab mode right away lets area grab work before sentence
      highlighting appears
- [ ] 11.5 A password-protected PDF shows "Text snap unavailable on this document — area grab still
      works", and area grab works

## Workflow follow-up

- `openspec/specs/mcp-delivery/` already exists (created by archiving add-chat-links, with its
  "Introduced papers join retrieval scope" requirement), so archiving this change adds its
  `mcp-delivery` requirements to that spec rather than creating it. Re-read "Trail is the identity"
  against that requirement then: introduced papers count as present in the trail.
