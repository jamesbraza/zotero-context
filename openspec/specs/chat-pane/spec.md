# chat-pane Specification

## Purpose

Hosts claude.ai in a side pane beside the PDF in Zotero's reader, so a chat about a paper can start with zero pasting and be linked to the paper automatically.

## Requirements

### Requirement: claude.ai in a reader side pane

With Preferred chat set to claude.ai in Zotero, the reader SHALL be able to show claude.ai in a side pane beside the PDF. The pane SHALL load claude.ai as unprivileged web content with no access to Zotero internals, and the user's claude.ai sign-in SHALL persist across Zotero restarts.

#### Scenario: Signing in once

- **WHEN** the user signs in to claude.ai in the pane and later restarts Zotero
- **THEN** the pane opens already signed in

### Requirement: Pane opens only when asked

The pane SHALL stay closed when a paper is opened. It SHALL open only when the user starts a chat (intro hotkey or New chat button) or chooses "Open chat link" on a claude.ai chat note. The one exception is a pane that was open when Zotero unloaded its paper, which reopens with the paper (see "Chats survive Zotero unloading their paper").

#### Scenario: Opening a paper with linked chats

- **WHEN** the user opens a paper that already has linked claude.ai chats
- **THEN** the pane stays closed and no page is loaded

#### Scenario: Reopening a linked chat

- **WHEN** the user chooses "Open chat link" on a claude.ai chat note with Preferred chat set to claude.ai in Zotero
- **THEN** the pane opens showing that chat

#### Scenario: Paper whose tab isn't loaded yet

- **WHEN** the user starts or reopens a chat for a paper whose tab Zotero hasn't loaded yet, such as after a restart
- **THEN** the tab loads and the pane opens beside its PDF

#### Scenario: Paper open in two windows

- **WHEN** the user starts a chat from a paper that is also open in another window
- **THEN** the pane opens beside the PDF it was started from, and that PDF is attached

### Requirement: Plugin fills the chat box

Starting a chat in the pane SHALL open a new chat (or the configured project) and place the paper's PDF and intro text into claude.ai's chat box without the user pasting. If filling fails, the plugin SHALL fall back to the clipboard paper intro.

#### Scenario: Zero-paste start

- **WHEN** the user presses the intro hotkey with Preferred chat set to claude.ai in Zotero
- **THEN** the pane shows a new chat with the PDF attached and the intro text in the chat box, ready to send

#### Scenario: claude.ai page changed

- **WHEN** the plugin cannot find claude.ai's chat box
- **THEN** the PDF and intro are placed on the clipboard as in the clipboard paper intro, and the user is told to paste

### Requirement: Pane links its first chat

A pane chat started for a paper SHALL be linked to that paper when the pane first reaches a `claude.ai/chat/<uuid>` URL, using the chat's title when available. Later navigation in the pane SHALL NOT create further links.

#### Scenario: Sending the first message

- **WHEN** the user sends the first message in a pane chat started for paper A
- **THEN** paper A gains a claude.ai chat note for the new chat URL

#### Scenario: Switching chats in the pane

- **WHEN** after that the user navigates the pane to a different claude.ai chat
- **THEN** no new chat note is written

#### Scenario: Abandoned start

- **WHEN** the user starts a pane chat but never sends a message
- **THEN** no chat note is written

### Requirement: Pane resizes and closes cleanly

The pane's splitter SHALL trade width only between the PDF and the pane, leaving no gap between them. The pane SHALL reopen at its last width, and closing it SHALL give the PDF the full width of the tab.

#### Scenario: Dragging the splitter back and forth

- **WHEN** the user drags the splitter left to widen the pane, then right to narrow it
- **THEN** the PDF grows to meet the splitter, with no empty space between them

#### Scenario: Closing the pane

- **WHEN** the user closes the pane after resizing it
- **THEN** the PDF fills the whole tab

#### Scenario: Telling the splitter from claude.ai's sidebar edge

- **WHEN** the user hovers over or drags the splitter
- **THEN** the splitter is highlighted, and it does not cover claude.ai's own sidebar edge beside it

#### Scenario: Closing another window

- **WHEN** the user closes a Zotero window while another window shows a pane
- **THEN** the other window's pane stays open, on the same page

### Requirement: Pane follows its tab to another window

When a reader tab moves to another Zotero window, its pane SHALL move with it without reloading the page, keeping text typed but not sent and the pane's width. If Firefox refuses to move the page, the pane SHALL close.

#### Scenario: Moving a tab with an unsent message

- **WHEN** the user types a message in the pane without sending it, then moves the paper's tab to another window
- **THEN** the pane is beside the PDF in that window, with the message still in the chat box

#### Scenario: Page can't be moved

- **WHEN** Firefox refuses to move the page to the new window
- **THEN** the pane closes, and the PDF fills the tab

### Requirement: Chats survive Zotero unloading their paper

Zotero unloads reader tabs left in the background to save memory. When it unloads a tab whose pane shows an existing chat, the pane SHALL reopen at that chat once the tab is loaded again; claude.ai itself saves what the user typed or attached there but did not send. Zotero SHALL NOT unload a tab whose pane shows anything else, such as a new chat not yet sent, which has no URL to return to.

#### Scenario: Coming back to an existing chat

- **WHEN** the user leaves an existing chat open beside a paper, reads enough other papers that Zotero unloads that one, and returns to it
- **THEN** the pane reopens at the same chat

#### Scenario: Coming back to a chat not yet sent

- **WHEN** the user starts a chat without sending it, reads many other papers, and returns
- **THEN** the pane is as they left it, with the PDF and message still in the chat box

#### Scenario: Closing the pane first

- **WHEN** the user closes a paper's pane, and Zotero later unloads that paper
- **THEN** the pane stays closed when the user returns
