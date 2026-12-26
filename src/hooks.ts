import { initLocale } from "./utils/locale";
import { logError } from "./utils/log";
import { registerBundleDelivery } from "./modules/bundle-delivery";
import {
  registerChatLinkMenus,
  unregisterChatLinkMenus,
} from "./modules/chat-links/menus";
import { deactivateAllGrabModes, registerGrabMode } from "./modules/grab-mode";
import {
  mcpPrefsApi,
  registerMcpServer,
  unregisterMcpServer,
} from "./modules/mcp-server";
import { keepPaneTabsLoaded, releasePaneTabs } from "./adapter/chat-pane";
import {
  closeAllPanes,
  registerPaneMoves,
  unregisterPaneMoves,
} from "./modules/chat-pane";
import { registerChatStart } from "./modules/chat-start";
import { registerPrefsPane } from "./modules/preferences";

async function onStartup() {
  await Promise.all([
    Zotero.initializationPromise,
    Zotero.unlockPromise,
    Zotero.uiReadyPromise,
  ]);
  // Plugin disabled/updated while parked on the awaits: registering now
  // would leak pref observers and the MCP socket with no unregister path
  if (!addon.data.alive) return;

  initLocale();
  registerPrefsPane();
  registerGrabMode();
  registerChatStart();
  registerPaneMoves();
  registerBundleDelivery();
  registerMcpServer();
  registerChatLinkMenus();
  addon.api.mcp = mcpPrefsApi;

  for (const win of Zotero.getMainWindows()) {
    onMainWindowLoad(win);
  }

  // Mark initialized as true to confirm plugin loading status
  // outside of the plugin (e.g. scaffold testing process)
  addon.data.initialized = true;
}

function onMainWindowLoad(win: _ZoteroTypes.MainWindow): void {
  // MozXULElement is typed `any` in zotero-types' MainWindow
  // (https://github.com/windingwind/zotero-types/issues/94)
  const mozXULElement = win.MozXULElement as {
    insertFTLIfNeeded: (path: string) => void;
  };
  mozXULElement.insertFTLIfNeeded(
    `${addon.data.config.addonRef}-mainWindow.ftl`,
  );
  keepPaneTabsLoaded(win);
}

function onMainWindowUnload(win: Window): void {
  // Only this window's: others may still be open (Zotero 11). Hotkeys belong to
  // the plugin's one toolkit, which drops a closed window's listeners itself
  deactivateAllGrabModes(win);
  closeAllPanes(win);
  releasePaneTabs(win);
}

function onShutdown(): void {
  for (const cleanUp of [
    // Grab mode attaches capture listeners directly to reader documents;
    // without this they would survive plugin disable and swallow every click
    deactivateAllGrabModes,
    // The claude.ai pane lives in reader tabs and would outlive the plugin too
    unregisterPaneMoves,
    closeAllPanes,
    releasePaneTabs,
    // The MCP socket would likewise outlive a disabled plugin, and keep its
    // port from an updated one
    unregisterMcpServer,
    unregisterChatLinkMenus,
  ]) {
    // Each runs even if an earlier one fails
    try {
      cleanUp();
    } catch (e) {
      logError("onShutdown", e);
    }
  }
  delete addon.api.mcp;
  ztoolkit.unregisterAll();
  // Remove addon object
  addon.data.alive = false;
  // @ts-expect-error - Plugin instance is not typed
  delete Zotero[addon.data.config.addonInstance];
}

export default {
  onStartup,
  onShutdown,
  onMainWindowLoad,
  onMainWindowUnload,
};
