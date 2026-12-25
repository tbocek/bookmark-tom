/**
 * Background script - Main entry point
 * Ties together sync, storage, webdav, and bookmark modules
 */

//************************** CONSTANTS **************************
const ACTIONS = {
  SYNC: "Sync",
  CANCEL: "cancelChanges",
};

// A sync that needs no confirmation still asks when it would add or remove
// more than this many bookmarks (counted by url) on either side.
const MASS_CHANGE = 10;

// Bookmark changes made by the user: how many have been seen, and how many of
// them still wait in the queue to be recorded (tombstones). A sync notes the
// count when it reads the bookmarks; if it moves before the sync is written,
// the bookmarks changed under the sync and writing its result would undo that
// change on the other machines.
let localEventCount = 0;
let pendingLocalEvents = 0;

// Every bookmark of this browser by id, as it was after the last event (see
// buildIdMap in bookmarks.js). Read at startup and after each sync, and kept
// up to date by every event, the sync's own included.
let idMap = {};
// Events that arrive while the map is being read, to apply them again to
// the new map; null when no read is running
let eventsWhileLoading = null;

// UI state
let previousTabId = null;
let confirmationTabId = null;
let pendingConfirmation = null;
let debounceTimer = null;
let timerSync = null;

// In-memory data for confirmation page (avoids storage for transient communication)
let confirmationData = null;

//************************** UTILITY FUNCTIONS **************************

// Everything that reads or writes sync state runs one at a time, in order:
// syncs, Proceed, pushes, tombstone clearing and the recording of bookmark
// changes. Overlapping syncs would merge against the same state and apply or
// write it twice; overlapping recordings would overwrite each other's
// tombstones (each one reads the list, adds to it and saves it).
let exclusiveQueue = Promise.resolve();

/**
 * Run `task` after every task queued before it has finished. Only for entry
 * points (timers, messages, bookmark events): a task that waits for another
 * queued task from inside would wait for itself.
 */
function runExclusive(task) {
  const run = exclusiveQueue.then(() => task());
  exclusiveQueue = run.catch(() => {});
  return run;
}

function formatSyncTime() {
  return new Date().toLocaleString();
}

/** The error for "the bookmarks of this browser changed while the sync ran". */
function createLocalChangedError() {
  const error = new Error("Bookmarks changed during sync");
  error.localChanged = true;
  return error;
}

/**
 * A sync that is out of date because this browser or another machine changed
 * something since it read the state. Nothing was written to WebDAV; the next
 * sync merges against the new state.
 */
function isStaleSyncError(error) {
  return Boolean(error && (error.remoteChanged || error.localChanged));
}

/** Did the user change bookmarks since the sync read them at `localVersion`? */
function localChangedSince(localVersion) {
  return localVersion !== undefined && localEventCount !== localVersion;
}

/**
 * The error for local changes that Firefox refused. Carries the failures so
 * the popup and the confirmation page can list them.
 */
function createApplyFailedError(failures) {
  const count = failures.length;
  const error = new Error(
    `${count} change${count === 1 ? "" : "s"} could not be applied to the ` +
      "bookmarks of this browser, so nothing was written to WebDAV",
  );
  error.failures = failures;
  return error;
}

/**
 * Determine if a tombstone should be kept or filtered out
 * - Folder tombstones: remove if folder has content (path prefix check)
 * - All tombstones: remove if revived (exact 4-of-4 match)
 */
function shouldKeepTombstone(tombstone, activeBookmarks) {
  // For folders: check if any bookmark has path inside this folder
  if (!tombstone.url) {
    const folderPath = [...tombstone.path, tombstone.title];
    const hasContent = activeBookmarks.some((bm) =>
      pathStartsWith(bm.path, folderPath),
    );
    if (hasContent) return false; // folder has content, remove tombstone
  }

  // For bookmarks (and folders without content): check if revived (3-of-3 match)
  const revived = activeBookmarks.some((bm) => bookmarksEqual(tombstone, bm));
  if (revived) return false; // bookmark revived, remove tombstone

  return true; // keep tombstone
}

/**
 * Build the remote file for "this version is master": the local bookmarks plus
 * tombstones for everything the remote holds that local does not. Without those
 * tombstones the other machines still have the removed entries in their baseline
 * and would push them straight back on their next sync.
 *
 * @param {Array} localBookmarks - Active local bookmarks (the master)
 * @param {Array} localTombstones - Tombstones recorded on this machine
 * @param {Array} remoteState - Current remote file (active + tombstones)
 * @returns {Array} new remote data: local bookmarks + tombstones
 */
function buildMasterRemoteState(localBookmarks, localTombstones, remoteState) {
  const master = getActive(localBookmarks);
  const tombstones = [];
  const addTombstone = (tombstone) => {
    if (!tombstones.some((t) => bookmarksEqual(t, tombstone))) {
      tombstones.push(tombstone);
    }
  };

  // Existing tombstones keep their original deletedAt (age-based clearing)
  getTombstones(remoteState).forEach(addTombstone);
  getTombstones(localTombstones).forEach(addTombstone);

  // Everything remote has that the master does not is deleted by the master
  for (const remote of getActive(remoteState)) {
    if (!findExact(remote, master)) {
      addTombstone(createTombstone(remote));
    }
  }

  // Drop tombstones for entries the master keeps (revived, folder with content)
  const kept = tombstones.filter((t) => shouldKeepTombstone(t, master));
  return [...master, ...kept];
}

/** The urls of the active bookmarks of a state. */
function activeUrls(state) {
  return new Set(
    getActive(state)
      .filter((b) => b.url)
      .map((b) => b.url),
  );
}

/** How many entries of set `from` are missing in set `to`. */
function countMissing(from, to) {
  let missing = 0;
  for (const url of from) {
    if (!to.has(url)) missing++;
  }
  return missing;
}

/**
 * Decide whether a computed sync needs the confirmation page or can be applied
 * right away.
 *
 * Bookmarks are compared by url, so a move, a reorder or a renamed title keeps
 * a bookmark and a removed duplicate loses nothing. Position-only changes never
 * ask. Otherwise the sync asks when:
 * - confirmMode is "always"
 * - a url would disappear from this browser
 * - more than MASS_CHANGE urls would be added or removed on either side
 *   (a first sync, an import, a stale machine resurrecting old bookmarks)
 *
 * @param {string} confirmMode - "removals" or "always"
 * @param {Array} localBookmarks - Current local bookmarks
 * @param {Array} remoteState - Current remote state
 * @param {Array} newState - Merged state the sync would write
 * @param {Object} changes - { localChanges, remoteChanges }
 * @returns {boolean} true if the user has to confirm
 */
function needsConfirmation(
  confirmMode,
  localBookmarks,
  remoteState,
  newState,
  { localChanges, remoteChanges },
) {
  const structural =
    localChanges.insertions.length > 0 ||
    localChanges.deletions.length > 0 ||
    remoteChanges.insertions.length > 0 ||
    remoteChanges.deletions.length > 0;
  if (!structural) return false;
  if (confirmMode === "always") return true;

  const local = activeUrls(localBookmarks);
  const remote = activeUrls(remoteState);
  const merged = activeUrls(newState);

  if (countMissing(local, merged) > 0) return true;

  return (
    countMissing(merged, local) > MASS_CHANGE ||
    countMissing(remote, merged) > MASS_CHANGE ||
    countMissing(merged, remote) > MASS_CHANGE
  );
}

//************************** DUPLICATE REMOVAL **************************

/**
 * Recursively create tombstones for all contents of a folder at the path it
 * had (removeDuplicateBookmarks merges a folder away)
 *
 * @param {string} folderId - The folder (current location)
 * @param {string[]} oldFolderPath - The old path where the folder used to be (including folder name)
 */
async function createTombstonesForFolderContents(folderId, oldFolderPath) {
  const children = await browser.bookmarks.getChildren(folderId);

  for (const child of children) {
    // A folder without a name is not synced, nor is anything in it
    if (!child.url && child.title === "") continue;

    // Create tombstone for this child at its old path
    const tombstone = createTombstone({
      title: child.title,
      url: child.url,
      path: oldFolderPath,
      index: child.index,
    });
    await addLocalTombstoneDirectly(tombstone, bookmarksEqual);

    // If child is a folder, recurse into it
    if (!child.url) {
      const childOldPath = [...oldFolderPath, child.title];
      await createTombstonesForFolderContents(child.id, childOldPath);
    }
  }
}

/**
 * Find and remove duplicate bookmarks (same title, url, path - different index)
 * This is needed because with 3-of-3 matching, duplicates at same path are considered identical
 *
 * For folders: merge contents into the kept folder before removing duplicate,
 * then recursively check children for duplicates
 * For bookmarks: simply remove the duplicate
 *
 * @param {string} bookmarkId - The bookmark that was just created/changed/moved
 * @param {boolean} recursive - Whether to recursively check children (default: true)
 * @returns {Promise<void>}
 */
async function removeDuplicateBookmarks(bookmarkId, recursive = true) {
  try {
    const [bookmark] = await browser.bookmarks.get(bookmarkId);
    if (!bookmark) return;

    // Get the parent folder's children
    const siblings = await browser.bookmarks.getChildren(bookmark.parentId);

    const isFolder = !bookmark.url;

    // Find duplicates (same title, url, but different id)
    const duplicates = siblings.filter(
      (sib) =>
        sib.id !== bookmarkId &&
        sib.title === bookmark.title &&
        (sib.url || "") === (bookmark.url || ""),
    );

    // Remove duplicates (keep the one that was just created/changed). These
    // are the extension's own changes, not recorded as the user's.
    for (const dup of duplicates) {
      if (isFolder) {
        // For folders: merge contents before removing. null: inside a
        // folder without a name, which is not synced.
        const dupFolderPath = await getBookmarkPath(dup.id);

        // Create tombstones for all contents recursively (before moving)
        if (dupFolderPath) {
          await createTombstonesForFolderContents(dup.id, dupFolderPath);
        }

        // Move direct children to kept folder
        const dupChildren = await browser.bookmarks.getChildren(dup.id);
        for (const child of dupChildren) {
          await ownBookmarks.move(child.id, { parentId: bookmarkId });
        }

        // Create tombstone for the duplicate folder itself
        const parentPath = await getBookmarkPath(dup.parentId);
        if (parentPath) {
          const folderTombstone = createTombstone({
            title: dup.title,
            path: parentPath,
            index: dup.index,
          });
          await addLocalTombstoneDirectly(folderTombstone, bookmarksEqual);
        }

        // Now remove the empty duplicate folder
        await ownBookmarks.remove(dup.id);
      } else {
        // For bookmarks: simply remove duplicate
        await ownBookmarks.remove(dup.id);
      }
    }

    // Recursively check children for duplicates (after merging)
    if (recursive && isFolder) {
      const children = await browser.bookmarks.getChildren(bookmarkId);
      for (const child of children) {
        await removeDuplicateBookmarks(child.id, true);
      }
    }
  } catch (e) {
    // Bookmark might have been deleted already
  }
}

//************************** UI FUNCTIONS **************************

/**
 * @param {Object} [syncData] - What Proceed needs besides the changes:
 *   remoteState, pendingNewState, pendingDebugLog, localVersion (see applySync)
 */
async function displayConfirmationPage(
  changes,
  action,
  localBookmarks,
  remoteBookmarks,
  syncData = {},
) {
  const { localChanges, remoteChanges } = changes;

  // Store in memory for confirmation page and handlers (avoids storage)
  confirmationData = {
    localChanges,
    remoteChanges,
    action,
    localBookmarks,
    remoteBookmarks,
    pendingNewState: null,
    ...syncData,
  };

  const confirmationPageUrl = browser.runtime.getURL(
    "confirmation/confirmation.html",
  );

  if (confirmationTabId !== null) {
    try {
      const existingTab = await browser.tabs.get(confirmationTabId);
      if (existingTab && existingTab.url === confirmationPageUrl) {
        await browser.tabs.update(confirmationTabId, { active: true });
        await browser.tabs.reload(confirmationTabId);
        return;
      }
    } catch (e) {
      confirmationTabId = null;
    }
  }

  const tabs = await browser.tabs.query({ url: confirmationPageUrl });
  if (tabs.length > 0) {
    const tab = tabs[0];
    await browser.tabs.update(tab.id, { active: true });
    await browser.tabs.reload(tab.id);
    confirmationTabId = tab.id;
    return;
  }

  const [currentTab] = await browser.tabs.query({
    active: true,
    currentWindow: true,
  });
  if (currentTab) {
    previousTabId = currentTab.id;
  }

  const newTab = await browser.tabs.create({
    url: confirmationPageUrl,
  });
  confirmationTabId = newTab.id;
}

/**
 * @param {Object} [options]
 * @param {boolean} [options.restoreFocus=true] - Switch back to the tab that was
 *   active before the confirmation page opened. Off for syncs applied in the
 *   background, which must not pull the user away from what they are doing.
 */
async function closeConfirmationWindow({ restoreFocus = true } = {}) {
  if (confirmationTabId !== null) {
    try {
      await browser.tabs.remove(confirmationTabId);
    } catch (e) {
      // Tab already closed
    }
    confirmationTabId = null;
  }

  if (restoreFocus && previousTabId) {
    try {
      await browser.tabs.update(previousTabId, { active: true });
    } catch (e) {
      // Previous tab no longer exists
    }
  }

  await browser.storage.local.remove([
    "localChanges",
    "remoteChanges",
    "action",
    "localBookmarks",
    "remoteBookmarks",
    "conflicts",
  ]);
  previousTabId = null;
}

/**
 * Common cleanup after sync operations complete. Any confirmation that is open
 * or waiting behind a notification was computed against the old state.
 */
async function finishSync({ restoreFocus = true } = {}) {
  pendingConfirmation = null;
  confirmationData = null;
  await browser.notifications.clear("bookmark-sync");
  await closeConfirmationWindow({ restoreFocus });
}

//************************** SYNC ORCHESTRATION **************************

/**
 * Show the state of syncing in the popup. A failure also puts a red "!" on
 * the toolbar button, so a failing background sync does not go unnoticed;
 * the next status that is not a failure clears it.
 *
 * @param {string} message - Status line
 * @param {Object} [options]
 * @param {boolean} [options.failed=false] - The sync failed
 * @param {Array} [options.failures=[]] - Local changes that failed (applyFailure)
 */
async function setSyncStatus(message, { failed = false, failures = [] } = {}) {
  await browser.storage.local.set({
    message,
    syncFailed: failed,
    syncFailures: failures,
  });
  try {
    await browser.browserAction.setBadgeText({ text: failed ? "!" : "" });
    if (failed) {
      await browser.browserAction.setBadgeBackgroundColor({ color: "#d70022" });
    }
  } catch (e) {
    // No toolbar button to mark
  }
}

/**
 * Show that a sync wrote nothing because this browser or another machine
 * changed something in the meantime. Not a failure: the next sync merges
 * against the new state (a local change schedules one by itself).
 */
async function reportChangedDuringSync(error) {
  const where = error.localChanged ? "Bookmarks" : "WebDAV";
  await setSyncStatus(
    `${where} changed during sync, nothing written - will retry: ${formatSyncTime()}`,
  );
}

async function reportSyncFailure(error) {
  await setSyncStatus(`Sync failed: ${error.message} (${formatSyncTime()})`, {
    failed: true,
    failures: error.failures || [],
  });
}

/**
 * Run one sync and show its outcome in the popup. Never throws.
 * @returns {Promise<{success: boolean, error?: string, failures?: Array}>}
 */
async function syncAllBookmarks(url, username, password, fromBackgroundTimer) {
  try {
    await syncAllBookmarksOnce(url, username, password, fromBackgroundTimer);
    return { success: true };
  } catch (error) {
    if (isStaleSyncError(error)) {
      await reportChangedDuringSync(error);
      return { success: true };
    }
    console.error("Sync failed:", error);
    await reportSyncFailure(error);
    return {
      success: false,
      error: error.message,
      failures: error.failures || [],
    };
  }
}

async function syncAllBookmarksOnce(
  url,
  username,
  password,
  fromBackgroundTimer,
) {
  // Check if configured
  if (!url) {
    await setSyncStatus("Not configured - set WebDAV URL in options");
    return;
  }

  // Bookmark changes are still waiting to be recorded: their tombstones are
  // missing, so the merge would bring removed bookmarks back. Recording them
  // schedules a new sync.
  if (pendingLocalEvents > 0) {
    return;
  }
  const localVersion = localEventCount;

  // Stored states may come from earlier versions: this browser's translated
  // root folder names, root folders at other positions, entries from folders
  // without a name. Bring them into the form the bookmarks are read in.
  const rootNames = await getRootNameMap();

  // Get current local state
  const localBookmarks = await getLocalBookmarksSnapshot();
  const localTombstones = normalizeStoredState(
    await getLocalTombstones(),
    rootNames,
  );

  // Combine local bookmarks with tombstones for the 3-state sync
  const currentLocalState = [...localBookmarks, ...localTombstones];

  // Fetch remote state
  let remoteData;
  try {
    remoteData = await fetchWebDAV(url, username, password);
  } catch (error) {
    throw new Error(`Could not read WebDAV: ${error.message}`);
  }

  // If remote doesn't exist, push local bookmarks
  if (remoteData === null) {
    if (localChangedSince(localVersion)) throw createLocalChangedError();
    await updateWebDAVIfUnchanged(
      url,
      username,
      password,
      localBookmarks,
      remoteData,
    );
    // Save initial state
    await saveLastSyncedState(localBookmarks);
    await setSyncStatus(`Initial sync: ${formatSyncTime()}`);
    return;
  }

  // Get last synced state (oldRemoteState)
  const oldRemoteState = normalizeStoredState(
    await getLastSyncedState(),
    rootNames,
  );

  // Current remote state. `remoteData` stays as read: the checks before each
  // write compare the file with it.
  const currentRemoteState = normalizeStoredState(remoteData, rootNames);

  // If no baseline exists (first sync or cleared storage), local is master
  // Push local to remote and set baseline
  if (!oldRemoteState || oldRemoteState.length === 0) {
    if (localChangedSince(localVersion)) throw createLocalChangedError();
    await updateWebDAVIfUnchanged(
      url,
      username,
      password,
      localBookmarks,
      remoteData,
    );
    await saveLastSyncedState(localBookmarks);
    await setSyncStatus(`Initial sync (local master): ${formatSyncTime()}`);
    return;
  }

  // Calculate changes using 3-state sync algorithm
  const { localChanges, remoteChanges, newState } = calcSyncChanges(
    oldRemoteState,
    currentLocalState,
    currentRemoteState,
  );

  // Build debug log entry (will be saved after Proceed, shown in console now)
  const buildDebugLog = () => {
    const short = (str, len = 7) => {
      if (!str) return "";
      const s = str.replace(/^https?:\/\//, "");
      if (s.length <= len * 2 + 2) return s;
      return s.slice(0, len) + ".." + s.slice(-len);
    };
    const fmt = (b) => {
      if (!b) return "null";
      const del = b.deleted ? " [DEL]" : "";
      return `${short(b.title, 10)}|${short(b.url)}|${b.path?.join("/")}@${b.index}${del}`;
    };
    const fmtArr = (arr) => (arr || []).map(fmt);
    const fmtUpd = (u) =>
      `${fmt(u.oldBookmark)} -> ${fmt(u.newBookmark)} (${u.changedAttribute})`;

    return {
      timestamp: new Date().toISOString(),
      baseline: fmtArr(oldRemoteState),
      local: fmtArr(currentLocalState),
      remote: fmtArr(currentRemoteState),
      newState: fmtArr(newState),
      changes: {
        localIns: fmtArr(localChanges.insertions),
        localDel: fmtArr(localChanges.deletions),
        localUpd: (localChanges.updates || []).map(fmtUpd),
        remoteIns: fmtArr(remoteChanges.insertions),
        remoteDel: fmtArr(remoteChanges.deletions),
        remoteUpd: (remoteChanges.updates || []).map(fmtUpd),
      },
    };
  };
  const pendingDebugLog = buildDebugLog();

  // Log current sync to console
  console.log(`=== SYNC ${pendingDebugLog.timestamp} ===`);
  console.log("baseline:", pendingDebugLog.baseline);
  console.log("local:", pendingDebugLog.local);
  console.log("remote:", pendingDebugLog.remote);
  console.log("newState:", pendingDebugLog.newState);
  console.log("--- CHANGES ---");
  console.log("local.ins:", pendingDebugLog.changes.localIns);
  console.log("local.del:", pendingDebugLog.changes.localDel);
  console.log("local.upd:", pendingDebugLog.changes.localUpd);
  console.log("remote.ins:", pendingDebugLog.changes.remoteIns);
  console.log("remote.del:", pendingDebugLog.changes.remoteDel);
  console.log("remote.upd:", pendingDebugLog.changes.remoteUpd);
  console.log("=== END ===");

  // Check if there are any changes
  const hasChanges =
    localChanges.insertions.length > 0 ||
    localChanges.deletions.length > 0 ||
    localChanges.updates.length > 0 ||
    remoteChanges.insertions.length > 0 ||
    remoteChanges.deletions.length > 0 ||
    remoteChanges.updates.length > 0;

  // Even if no sync changes, filter out stale tombstones (revived items)
  if (!hasChanges) {
    const remoteActive = getActive(currentRemoteState);
    const remoteTombstones = getTombstones(currentRemoteState);
    const filteredTombstones = remoteTombstones.filter((tombstone) =>
      shouldKeepTombstone(tombstone, localBookmarks),
    );

    // Rewrite the file if tombstones changed, or to replace translated root
    // folder names with the sync names (keep remote active otherwise). Not
    // for the other differences normalizeStoredState removes: a machine with
    // an earlier version writes those back, and the two would take turns
    // rewriting the file.
    const renamed =
      JSON.stringify(canonicalizeRootNames(remoteData, rootNames)) !==
      JSON.stringify(remoteData);
    if (filteredTombstones.length !== remoteTombstones.length || renamed) {
      const newRemoteData = [...remoteActive, ...filteredTombstones];
      await updateWebDAVIfUnchanged(
        url,
        username,
        password,
        newRemoteData,
        remoteData,
      );
      await saveLocalTombstones(filteredTombstones);
    }
    await setSyncStatus(`Last sync: ${formatSyncTime()}`);
    return;
  }

  const syncData = {
    localChanges,
    remoteChanges,
    remoteBookmarks: remoteData,
    remoteState: currentRemoteState,
    pendingNewState: newState,
    pendingDebugLog,
    localVersion,
  };

  const { confirmMode } = await loadConfig();
  const ask = needsConfirmation(
    confirmMode,
    localBookmarks,
    currentRemoteState,
    newState,
    { localChanges, remoteChanges },
  );
  if (!ask) {
    // Nothing is removed from this browser and the change is small: apply
    // without asking. If anything changes meanwhile, or a local change fails,
    // applySync throws and syncAllBookmarks reports it.
    await applySync({ url, username, password }, syncData);
    await finishSync({ restoreFocus: false });
    await setSyncStatus(
      `Last sync: ${formatSyncTime()} (applied automatically)`,
    );
    return;
  }

  const showConfirmation = async () => {
    await displayConfirmationPage(
      { localChanges, remoteChanges },
      ACTIONS.SYNC,
      localBookmarks,
      remoteData,
      {
        remoteState: currentRemoteState,
        pendingNewState: newState,
        pendingDebugLog,
        localVersion,
      },
    );
  };
  await setSyncStatus(`Changes waiting for your confirmation: ${formatSyncTime()}`);

  if (fromBackgroundTimer) {
    pendingConfirmation = showConfirmation;
    browser.notifications.create("bookmark-sync", {
      type: "basic",
      iconUrl: browser.runtime.getURL("icons/logo.svg"),
      title: "Incoming Bookmark Changes",
      message: "Open Sync Tab?",
      priority: 2,
    });
  } else {
    await showConfirmation();
  }
}

//************************** MESSAGE HANDLERS **************************

/**
 * The confirmation page was computed against a state that is no longer
 * current (another machine wrote to WebDAV, or the bookmarks here changed):
 * drop it and run the sync again against the new state.
 */
async function resyncAfterChange(config, error) {
  await closeConfirmationWindow();
  confirmationData = null;
  await reportChangedDuringSync(error);
  await syncAllBookmarks(config.url, config.username, config.password, false);
}

/**
 * Proceed on the confirmation page.
 * @returns {Promise<Object>} for the page: `success`; `resynced` when the
 *   changes were out of date and a new sync replaced them; `expired` when
 *   there is nothing to apply; otherwise `error` and `failures`
 */
async function handleSync(config) {
  const data = confirmationData;
  if (!data) {
    // A second click, or a tab restored after a browser restart
    return {
      success: false,
      expired: true,
      error:
        "These changes are out of date. Close this tab; the next sync shows the current ones.",
    };
  }
  // Apply each computed sync once
  confirmationData = null;

  try {
    await applySync(config, data);
  } catch (error) {
    if (isStaleSyncError(error)) {
      await resyncAfterChange(config, error);
      return { success: false, resynced: true };
    }
    console.error("Proceed failed:", error);
    await reportSyncFailure(error);
    // A network or server error: applying the same changes again is safe,
    // so Proceed can be retried. After refused local changes it is not
    // (some were applied): the next sync works out what is left.
    if (!error.failures && confirmationData === null) {
      confirmationData = data;
    }
    return {
      success: false,
      error: error.message,
      failures: error.failures || [],
    };
  }
  await finishSync();
  await setSyncStatus(`Last sync: ${formatSyncTime()}`);
  return { success: true };
}

/**
 * Apply a computed sync: change the local bookmarks, write the merged state to
 * WebDAV and save the new baseline. Used by Proceed on the confirmation page
 * and by syncs that need no confirmation.
 *
 * @param {Object} config - { url, username, password }
 * @param {Object} syncData - The computed sync (see syncAllBookmarksOnce)
 * @param {Array} syncData.remoteBookmarks - The remote file as read
 * @param {Array} [syncData.remoteState] - The same with the sync's root folder
 *   names (defaults to remoteBookmarks)
 * @param {number} [syncData.localVersion] - localEventCount when the sync read
 *   the local bookmarks
 * @throws {Error} with `remoteChanged: true` if another machine wrote to WebDAV
 *   since `remoteBookmarks` was read, or `localChanged: true` if the bookmarks
 *   here changed since `localVersion`. Checked before anything local is
 *   touched and again at the write; nothing is written to WebDAV then.
 * @throws {Error} with `failures` if Firefox refused some of the local
 *   changes. The others are applied; nothing is written to WebDAV and the
 *   baseline stays, so the next sync tries the refused ones again.
 */
async function applySync(
  config,
  {
    localChanges,
    remoteChanges,
    remoteBookmarks,
    remoteState = remoteBookmarks,
    pendingNewState,
    pendingDebugLog,
    localVersion,
  },
) {
  // A confirmation page may have been open for a while. If the bookmarks here
  // or another machine changed in the meantime, these changes are stale:
  // touch nothing.
  if (localChangedSince(localVersion)) {
    throw createLocalChangedError();
  }
  const unchanged = await isRemoteUnchanged(
    config.url,
    config.username,
    config.password,
    remoteBookmarks,
  );
  if (!unchanged) {
    throw createRemoteChangedError();
  }
  if (localChangedSince(localVersion)) {
    throw createLocalChangedError();
  }

  // Save debug log now that the sync is applied
  if (pendingDebugLog) {
    await saveDebugLog(pendingDebugLog);
  }

  const failures = [];
  // The folders, read once for all the changes below
  const folders = createFolderIndex();

  // Apply local changes (deletions and insertions). They go through
  // ownBookmarks, so the listeners know these events are the sync's; a
  // change the user makes meanwhile is still recorded and stops the write
  // below.
  if (localChanges) {
    failures.push(
      ...(await modifyLocalBookmarks(
        localChanges.deletions || [],
        localChanges.insertions || [],
        localChanges.updates || [],
        (path) => removeLocalTombstonesForPath(path, arraysEqual),
        folders,
      )),
    );
    failures.push(
      ...(await applyLocalUpdates(localChanges.updates || [], folders)),
    );
  }

  // Ensure items being pushed to remote also exist locally
  // (they may have been cascade-deleted when parent folder was deleted)
  if (remoteChanges?.insertions?.length > 0) {
    for (const item of remoteChanges.insertions) {
      try {
        if (await ensureLocalBookmark(item, folders)) {
          // Remove tombstones for this path (folder was recreated)
          await removeLocalTombstonesForPath(item.path, arraysEqual);
        }
      } catch (error) {
        console.error("Error restoring bookmark:", item, error);
        failures.push(applyFailure("add", item, error));
      }
    }
  }

  // The events kept the id map up to date; reading it again makes sure no
  // mistake in it lasts.
  await loadIdMap();

  // The user changed bookmarks meanwhile: that may be why a change failed,
  // and the next sync works from the new state anyway.
  if (localChangedSince(localVersion)) {
    throw createLocalChangedError();
  }

  // Writing the local state now would drop what Firefox refused from WebDAV
  // without a tombstone. Keep WebDAV and the baseline as they are instead.
  if (failures.length > 0) {
    throw createApplyFailedError(failures);
  }

  // Get final local state
  const finalBookmarks = await getLocalBookmarksSnapshot();

  // Get tombstones from newState and existing remote
  const newStateTombstones = getTombstones(pendingNewState || []);
  const existingRemoteTombstones = getTombstones(remoteState || []);

  // Merge tombstones: keep all existing remote tombstones + new ones from sync
  const allTombstones = [...existingRemoteTombstones];
  for (const newTomb of newStateTombstones) {
    const exists = allTombstones.some((t) => bookmarksEqual(newTomb, t));
    if (!exists) {
      allTombstones.push(newTomb);
    }
  }

  // Filter out tombstones for items that now exist (revived)
  const filteredTombstones = allTombstones.filter((tombstone) =>
    shouldKeepTombstone(tombstone, finalBookmarks),
  );

  // Create new remote data
  let newRemoteData = [...finalBookmarks, ...filteredTombstones];

  // Ensure parent folders exist for items being pushed to remote
  if (remoteChanges?.insertions?.length > 0) {
    for (const item of remoteChanges.insertions) {
      // Check each level of the path
      for (let i = 1; i <= item.path.length; i++) {
        const folderPath = item.path.slice(0, i);
        const folderTitle = folderPath[folderPath.length - 1];
        const parentPath = folderPath.slice(0, -1);

        // Check if folder exists in newRemoteData
        const folderExists = newRemoteData.some(
          (bm) =>
            !bm.url &&
            !bm.deleted &&
            bm.title === folderTitle &&
            arraysEqual(bm.path, parentPath),
        );

        if (!folderExists) {
          // Add folder to newRemoteData
          newRemoteData.push({
            title: folderTitle,
            path: parentPath,
            index: 0,
          });
          // Remove tombstone for this folder if present
          newRemoteData = newRemoteData.filter(
            (bm) =>
              !(
                bm.deleted &&
                bm.title === folderTitle &&
                arraysEqual(bm.path, parentPath)
              ),
          );
        }
      }
    }
  }

  // Update remote, unless the user changed bookmarks or another machine wrote
  // while the local changes were being applied (throws). A user change would
  // be in finalBookmarks without its tombstone, which is recorded only after
  // this sync. Local is then ahead of the baseline; the next 3-way merge
  // picks that up like any other local change.
  if (localChangedSince(localVersion)) {
    throw createLocalChangedError();
  }
  await updateWebDAVIfUnchanged(
    config.url,
    config.username,
    config.password,
    newRemoteData,
    remoteBookmarks,
  );

  // Save tombstones locally. Changes recorded after this sync add theirs.
  await saveLocalTombstones(filteredTombstones);

  // A change during the write: keep the old baseline, so the next sync sees
  // the change as a local one and pushes its tombstone.
  if (localChangedSince(localVersion)) {
    return;
  }

  // Save lastSyncedState
  await saveLastSyncedState(finalBookmarks);
}

/**
 * "This version is master": overwrite the remote with the local bookmarks,
 * skipping the 3-way merge. Entries that only the remote had are written as
 * tombstones so the other machines drop them instead of pushing them back.
 */
async function handleForcePushLocal(config) {
  if (!config.url) {
    throw new Error("Not configured - set WebDAV URL in options");
  }

  const rootNames = await getRootNameMap();
  const localBookmarks = await getLocalBookmarksSnapshot();
  const localTombstones = normalizeStoredState(
    await getLocalTombstones(),
    rootNames,
  );

  // Fetch fresh rather than reuse the state the confirmation page was built
  // from: another machine may have written since. A failed fetch throws and
  // aborts before anything is written.
  const remoteData = await fetchWebDAV(
    config.url,
    config.username,
    config.password,
  );

  const newRemoteData = buildMasterRemoteState(
    localBookmarks,
    localTombstones,
    normalizeStoredState(remoteData || [], rootNames),
  );
  // The tombstones above cover what remote held at this read; if another
  // machine wrote since, they would miss its entries.
  await updateWebDAVIfUnchanged(
    config.url,
    config.username,
    config.password,
    newRemoteData,
    remoteData,
  );

  const tombstones = getTombstones(newRemoteData);
  await saveLocalTombstones(tombstones);
  await saveLastSyncedState(localBookmarks);

  await setSyncStatus(`Pushed local as master: ${formatSyncTime()}`);
  await finishSync();

  return {
    success: true,
    bookmarks: localBookmarks.length,
    tombstones: tombstones.length,
  };
}

//************************** BOOKMARK EVENTS **************************

/**
 * Read the id map from the bookmarks. Events that arrive meanwhile may or
 * may not be in what is read; each sets a final state (a title, a place,
 * gone), so applying them again to the new map is harmless.
 */
async function loadIdMap() {
  eventsWhileLoading = [];
  try {
    const map = buildIdMap(await browser.bookmarks.getTree());
    for (const [type, id, info] of eventsWhileLoading) {
      updateIdMap(map, type, id, info);
    }
    idMap = map;
  } finally {
    eventsWhileLoading = null;
  }
}

/**
 * The listener for one kind of bookmark event. Firefox reports the sync's
 * own changes too; those only update the id map. A change of the user's is
 * recorded: the tombstones for what it removes, renames or moves away
 * (taken from the id map as it was before the event), saved in the shared
 * queue in the order the changes happened. Each one schedules a sync.
 *
 * Everything up to the queue runs when the event arrives, before anything
 * else can change the map or the bookmarks.
 *
 * @param {string} type - "created", "changed", "moved" or "removed"
 * @returns {Function} the listener, (id, info) as Firefox calls it
 */
function queueBookmarkEvent(type) {
  return (id, info) => {
    const own = takeOwnEvent(type, id, info);
    const tombstones = own
      ? []
      : entriesRemovedBy(idMap, type, id, info).map((entry) =>
          createTombstone(entry),
        );
    updateIdMap(idMap, type, id, info);
    if (eventsWhileLoading) {
      eventsWhileLoading.push([type, id, info]);
    }
    if (own) return undefined;

    localEventCount++;
    pendingLocalEvents++;
    return runExclusive(async () => {
      try {
        await addLocalTombstones(tombstones, bookmarksEqual);
        // Two copies of a bookmark in one folder are one for the sync
        if (type !== "removed") {
          await removeDuplicateBookmarks(id);
        }
      } finally {
        pendingLocalEvents--;
      }
    })
      .catch((error) => console.error("Could not record bookmark change:", error))
      .finally(debounceBookmarkSync);
  };
}

/** Sync a second after the last bookmark change. */
function debounceBookmarkSync() {
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(async () => {
    const config = await loadConfig();
    await runExclusive(() =>
      syncAllBookmarks(config.url, config.username, config.password, false),
    );
  }, 1000);
}

//************************** TIMER **************************

/**
 * (Re)start the periodic sync with the configured interval. Runs again when
 * the interval is changed in the options.
 */
async function startTimerSync() {
  const { checkInterval } = await loadConfig();
  clearInterval(timerSync);
  timerSync = setInterval(
    async () => {
      const cfg = await loadConfig();
      await runExclusive(() =>
        syncAllBookmarks(cfg.url, cfg.username, cfg.password, true),
      );
    },
    checkInterval * 60 * 1000,
  );
}

async function handleClearTombstones(config, maxAgeDays) {
  try {
    const maxAgeMs =
      maxAgeDays === 0 ? Infinity : maxAgeDays * 24 * 60 * 60 * 1000;
    const now = Date.now();
    const shouldClear = (t) =>
      maxAgeDays === 0 || now - t.deletedAt >= maxAgeMs;

    // 1. Clear from remote
    let clearedRemote = 0;
    const remoteData = await fetchWebDAV(
      config.url,
      config.username,
      config.password,
    );
    if (remoteData !== null) {
      const remoteBookmarks = getActive(remoteData);
      const remoteTombstones = getTombstones(remoteData);
      const remainingRemote = remoteTombstones.filter((t) => !shouldClear(t));
      clearedRemote = remoteTombstones.length - remainingRemote.length;
      await updateWebDAVIfUnchanged(
        config.url,
        config.username,
        config.password,
        [...remoteBookmarks, ...remainingRemote],
        remoteData,
      );
    }

    // 2. Clear from baseline
    let clearedBaseline = 0;
    const baseline = await getLastSyncedState();
    if (baseline && baseline.length > 0) {
      const baselineBookmarks = getActive(baseline);
      const baselineTombstones = getTombstones(baseline);
      const remainingBaseline = baselineTombstones.filter(
        (t) => !shouldClear(t),
      );
      clearedBaseline = baselineTombstones.length - remainingBaseline.length;
      await saveLastSyncedState([...baselineBookmarks, ...remainingBaseline]);
    }

    // 3. Clear from local
    let clearedLocal = 0;
    const localTombstones = await getLocalTombstones();
    const remainingLocal = localTombstones.filter((t) => !shouldClear(t));
    clearedLocal = localTombstones.length - remainingLocal.length;
    await saveLocalTombstones(remainingLocal);

    return { success: true, clearedRemote, clearedBaseline, clearedLocal };
  } catch (error) {
    console.error("Error clearing tombstones:", error);
    return { success: false, error: error.message };
  }
}

// ============================================
// EXPORTS (for testing)
// ============================================

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    shouldKeepTombstone,
    buildMasterRemoteState,
    needsConfirmation,
    runExclusive,
    createTombstonesForFolderContents,
    removeDuplicateBookmarks,
    loadIdMap,
    queueBookmarkEvent,
    displayConfirmationPage,
    closeConfirmationWindow,
    syncAllBookmarks,
    resyncAfterChange,
    handleSync,
    applySync,
    handleForcePushLocal,
    handleClearTombstones,
    formatSyncTime,
    ACTIONS,
  };
}

//*** BROWSER RUNTIME (skipped during testing) ***
if (typeof module === "undefined") {
  browser.bookmarks.onCreated.addListener(queueBookmarkEvent("created"));
  browser.bookmarks.onChanged.addListener(queueBookmarkEvent("changed"));
  browser.bookmarks.onMoved.addListener(queueBookmarkEvent("moved"));
  browser.bookmarks.onRemoved.addListener(queueBookmarkEvent("removed"));

  //************************** OTHER LISTENERS **************************

  browser.notifications.onClicked.addListener((notificationId) => {
    if (notificationId !== "bookmark-sync") return;
    runExclusive(async () => {
      const show = pendingConfirmation;
      pendingConfirmation = null;
      if (show) await show();
      await browser.notifications.clear(notificationId);
    }).catch((error) => console.error(error));
  });

  browser.tabs.onRemoved.addListener((tabId) => {
    if (tabId === confirmationTabId) {
      confirmationTabId = null;
    }
  });

  browser.storage.onChanged.addListener((changes, area) => {
    if (area === "sync" && changes.checkIntervalMinutes) {
      startTimerSync().catch((error) => console.error(error));
    }
  });

  const messageHandlers = {
    [ACTIONS.SYNC]: (config) => handleSync(config),
    [ACTIONS.CANCEL]: async (config, sender) => {
      // A tab restored after a browser restart is not the one opened here
      if (confirmationTabId === null && sender && sender.tab) {
        confirmationTabId = sender.tab.id;
      }
      confirmationData = null;
      await closeConfirmationWindow();
    },
  };

  browser.runtime.onMessage.addListener(async (message, sender) => {
    try {
      // Read-only requests answer right away, even while a sync runs
      if (message.command === "getConfirmationData") {
        return confirmationData;
      }
      if (message.command === "getDebugLogs") {
        return await getDebugLogs();
      }

      const config = await loadConfig();

      // Everything else syncs or writes: one at a time
      const result = await runExclusive(async () => {
        if (message.action && messageHandlers[message.action]) {
          return await messageHandlers[message.action](config, sender);
        } else if (message.command === "syncAllBookmarks") {
          return await syncAllBookmarks(
            config.url,
            config.username,
            config.password,
            false,
          );
        } else if (message.command === "forcePushLocal") {
          return await handleForcePushLocal(config);
        } else if (message.command === "clearRemoteTombstones") {
          return await handleClearTombstones(config, message.maxAgeDays);
        } else if (message.command === "initializeFromRemote") {
          if (config.url) {
            const remoteData = await fetchWebDAV(
              config.url,
              config.username,
              config.password,
            );
            if (remoteData) {
              await saveLastSyncedState(
                normalizeStoredState(
                  getActive(remoteData),
                  await getRootNameMap(),
                ),
              );
              return { success: true };
            }
          }
          return { success: false };
        }
        return undefined;
      });
      if (result !== undefined) {
        return result;
      }
    } catch (error) {
      console.error("Error in message handler:", error);
      return { success: false, error: error.message };
    }
    return true;
  });

  //************************** INITIALIZATION **************************

  (async () => {
    try {
      const config = await loadConfig();

      await runExclusive(async () => {
        await loadIdMap();
        // Earlier versions kept the id map in storage
        await browser.storage.local.remove("bookmarkIdMap");

        // On first run, initialize lastSyncedState from current local bookmarks
        // This ensures local state is preserved until user confirms sync changes
        const lastSyncedState = await getLastSyncedState();
        if (!lastSyncedState || lastSyncedState.length === 0) {
          const localBookmarks = await getLocalBookmarksSnapshot();
          await saveLastSyncedState(localBookmarks);
          await setSyncStatus(
            `Initialized baseline from local: ${formatSyncTime()}`,
          );
        }

        await syncAllBookmarks(
          config.url,
          config.username,
          config.password,
          true,
        );
      });

      await startTimerSync();
    } catch (error) {
      await setSyncStatus(String(error), { failed: true });
    }
  })();
} // end browser runtime guard

// For eval-based loading in tests
({
  shouldKeepTombstone,
  buildMasterRemoteState,
  needsConfirmation,
  runExclusive,
  createTombstonesForFolderContents,
  removeDuplicateBookmarks,
  loadIdMap,
  queueBookmarkEvent,
  displayConfirmationPage,
  closeConfirmationWindow,
  syncAllBookmarks,
  resyncAfterChange,
  handleSync,
  applySync,
  handleForcePushLocal,
  handleClearTombstones,
  formatSyncTime,
  ACTIONS,
});
