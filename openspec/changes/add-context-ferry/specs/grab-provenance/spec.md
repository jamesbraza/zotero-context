# grab-provenance

## ADDED Requirements

### Requirement: Every grab carries a provenance header

Every grab (text or image) SHALL carry a plain-markdown provenance header identifying its source paper and location. Headers SHALL be renderable as plain text so they degrade gracefully in any chat client.

#### Scenario: Header present on image grab

- **WHEN** an area grab is delivered to the clipboard
- **THEN** an accompanying text header identifies the paper and page of the captured region

### Requirement: Full citation on first grab, compact locator after

The first grab from a given paper within a session SHALL use a full citation header built from the item's metadata (at minimum title, authors, year) plus location. Subsequent grabs from the same paper in the same session SHALL use a compact locator of the form section and page (e.g. `§4.3.2, p. 16`).

#### Scenario: First grab of a session

- **WHEN** the user makes their first grab from a paper this session
- **THEN** the header contains the full citation and the location

#### Scenario: Tenth grab of a session

- **WHEN** the user makes a subsequent grab from the same paper
- **THEN** the header is a compact locator (section and/or page), not the full citation

#### Scenario: Second paper joins the session

- **WHEN** the user opens a cited paper in another reader tab and grabs from it for the first time
- **THEN** that grab gets the new paper's full citation header, and later grabs from either paper use compact locators tied to their own paper

### Requirement: Section resolution with page-only fallback

The section component SHALL be the last section heading at or before the grab in the document's reading order. When Zotero's structured text names no sections, it SHALL be resolved from the PDF's outline instead. When resolution fails, the header SHALL fall back to page-only, and the grab SHALL never be held up by section resolution beyond a fraction of a second.

#### Scenario: Figure at the top of a second column

- **WHEN** a section starts low in the left column and the user grabs a figure higher up in the right column
- **THEN** the locator names that section

#### Scenario: Headings that are not sections

- **WHEN** the last heading before a grab is the paper's own title, or an unnumbered heading nested in a paper that numbers its sections
- **THEN** the locator does not name it as the section

#### Scenario: PDF without an outline

- **WHEN** the user grabs from a PDF that has no embedded outline and no detectable headings
- **THEN** the grab is delivered with a page-only locator

### Requirement: Figure and table numbers on image grabs

An image grab that shows a numbered figure, table, or algorithm SHALL name it first in its locator (e.g. `Figure 1, §1. Introduction, p. 1`), whether or not the grabbed region includes the caption. When it is unclear which caption applies, the number SHALL be omitted.

#### Scenario: Figure grabbed without its caption

- **WHEN** the user captures Figure 1 but leaves its caption outside the region
- **THEN** the caption strip names Figure 1

#### Scenario: Region without a figure

- **WHEN** the user captures a formula next to a figure
- **THEN** the locator names no figure

#### Scenario: Ambiguous caption

- **WHEN** a captured table has different table captions directly above and below it, and neither clearly belongs to another table
- **THEN** the locator names no table
