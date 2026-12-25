/**
 * The main window the user is in, or null when none is open (macOS keeps
 * Zotero running without one).
 *
 * Not `Zotero.getMainWindow()`: since Zotero 11 has several main windows, that
 * prefers one with a library, which may not be the one showing the paper.
 */
export function focusedMainWindow(): _ZoteroTypes.MainWindow | null {
  return Services.wm.getMostRecentWindow(
    "navigator:browser",
  ) as unknown as _ZoteroTypes.MainWindow | null;
}
