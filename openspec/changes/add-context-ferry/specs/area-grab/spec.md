# area-grab

## ADDED Requirements

### Requirement: Two-click rectangular capture

While grab mode is active, the plugin SHALL support capturing a rectangular region via two clicks: the first click anchors one corner, a preview rectangle then tracks the cursor, and the second click completes the capture. No press-and-hold drag SHALL be required.

#### Scenario: Capturing a figure

- **WHEN** the user clicks above-left of a figure and then clicks below-right of it
- **THEN** an image grab of the enclosed region is created and handed to delivery

#### Scenario: Cancelling mid-capture

- **WHEN** the user has placed the first corner and presses Escape (or exits grab mode)
- **THEN** the pending capture is discarded and no grab is created

### Requirement: Faithful image rendering

The captured region SHALL be rendered to a PNG image in the PDF's original colors, regardless of the reader's color theme, at a resolution sufficient for legibility of formulas and axis labels, and SHALL stay within common chat upload limits (≤5 MB per image).

#### Scenario: Formula legibility

- **WHEN** the user captures a display formula at 100% zoom
- **THEN** the resulting PNG is at least as legible as the on-screen rendering

#### Scenario: Dark reader theme

- **WHEN** the reader shows a white-paged PDF in a dark theme and the user captures a figure
- **THEN** the resulting PNG has the PDF's white background and original figure colors, and the reader stays dark

#### Scenario: Rotated page

- **WHEN** the page is rotated, either in the PDF file (Edit → Rotate Page Right) or only on screen (`Shift+R`), and the user captures a figure
- **THEN** the resulting PNG is turned the same way as the page on screen

#### Scenario: Offscreen rendering unavailable

- **WHEN** the reader's offscreen renderer is missing or fails
- **THEN** the region is copied from the page as displayed, reader theme included

### Requirement: Ephemerality

Area grabs SHALL NOT create, modify, or leave behind Zotero annotations or any other persistent trace in the library or the PDF.

#### Scenario: Library unchanged after grabs

- **WHEN** the user performs several area grabs and then inspects the item's annotations and sync state
- **THEN** no new annotations or item modifications exist
