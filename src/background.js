/**
 * Background script - Main entry point
 * Ties together sync, storage, webdav, and bookmark modules
 */

//************************** CONSTANTS **************************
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
// Syncs in a row that another machine's write to WebDAV stopped. The first ones
// are tried again right away; after that the timer does (syncAllBookmarks).
let collisions = 0;
const MAX_COLLISION_RETRIES = 3;
// The tombstones of the waiting changes. Stored as they are as well: the
// queue can be busy with a sync that waits for WebDAV, and Firefox may be
// closed meanwhile. The next start records the ones it finds (recordWaiting).
let waitingTombstones = [];

// UI state
let previousTabId = null;
let confirmationTabId = null;
let pendingConfirmation = null;
let debounceTimer = null;
let timerSync = null;

// In-memory data for confirmation page (avoids storage for transient communication)
let confirmationData = null;
// Numbers each confirmation, so Proceed applies the one its page shows
let confirmationCount = 0;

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
 * The tombstones to write next to the bookmarks `active`: those of `lists`,
 * one per bookmark (the first, which keeps its deletedAt for the clearing by
 * age), except for what `active` has again, and for folders that hold
 * something in `active`.
 *
 * @param {Array} active - The bookmarks that are written
 * @param {...Array} lists - States or tombstone lists (only tombstones count)
 * @returns {Array}
 */
function keptTombstones(active, ...lists) {
  const present = new Set(active.map(bookmarkKey));
  const holding = foldersHolding(active);
  const seen = new Set();
  return getTombstones(lists.flat()).filter((tombstone) => {
    const key = bookmarkKey(tombstone);
    if (seen.has(key)) return false;
    seen.add(key);
    if (present.has(key)) return false;
    return Boolean(tombstone.url) || !holding.has(folderKey(tombstone));
  });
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
  const inMaster = new Set(master.map(bookmarkKey));
  // Everything remote has that the master does not is deleted by the master
  const dropped = getActive(remoteState)
    .filter((entry) => !inMaster.has(bookmarkKey(entry)))
    .map(createTombstone);
  return [
    ...master,
    ...keptTombstones(master, remoteState, localTombstones, dropped),
  ];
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
 * Merge the copies in folder `folderId`: bookmarks with the same title and
 * url, folders with the same name (the contents of the copy go into the kept
 * folder, which is then checked for copies too). The sync identifies
 * bookmarks by title, url and path, so copies are one and the same to it; a
 * deletion from another machine would remove one copy and the other would be
 * pushed back. Separators and folders without a name are not synced and are
 * left alone (childKey).
 *
 * These are the extension's own changes (ownBookmarks), not recorded as the
 * user's. No tombstones: what is removed is the same to the sync as what is
 * kept.
 *
 * @param {string} folderId
 * @param {string|null} [keepId] - The copy to keep (the one the user just
 *   touched); otherwise the first one
 */
async function mergeCopies(folderId, keepId = null) {
  const children = await browser.bookmarks.getChildren(folderId);
  const kept = new Map();
  const preferred = children.find((child) => child.id === keepId);
  if (preferred && childKey(preferred) !== null) {
    kept.set(childKey(preferred), preferred);
  }
  // The folder was read before the copies ahead of one were merged, which
  // takes a while with many of them: the user may have moved or changed it
  // since. Is `child` still what the folder showed?
  const unchanged = (child, key) => isUnchanged(child.id, folderId, key);
  const grown = new Set();
  for (const child of children) {
    const key = childKey(child);
    if (key === null) continue;
    const first = kept.get(key);
    if (!first) {
      kept.set(key, child);
      continue;
    }
    if (first === child) continue;
    // What was kept is no copy of this one any more: this one stays
    if (!(await unchanged(first, key))) {
      kept.set(key, child);
      continue;
    }
    if (!child.url) {
      if (!(await unchanged(child, key))) continue;
      for (const inner of await browser.bookmarks.getChildren(child.id)) {
        await ownBookmarks.move(inner.id, { parentId: first.id });
      }
      grown.add(first);
    }
    // Unless the user moved or changed it meanwhile
    await removeIfUnchanged(child.id, folderId, key);
  }
  for (const folder of grown) {
    await mergeCopies(folder.id);
  }
}

/** Merge the copies of a bookmark the user just created, changed or moved. */
async function removeDuplicateBookmarks(bookmarkId) {
  try {
    const [bookmark] = await browser.bookmarks.get(bookmarkId);
    if (bookmark && bookmark.parentId) {
      await mergeCopies(bookmark.parentId, bookmarkId);
    }
  } catch (e) {
    // Bookmark might have been deleted already
  }
}

/**
 * Merge the copies that exist already, from before or made while the
 * extension did not run (see mergeCopies). Reads the tree once; only folders
 * with copies cost more.
 */
async function removeAllDuplicates() {
  const walk = async (folder) => {
    const keys = (folder.children || [])
      .map(childKey)
      .filter((key) => key !== null);
    if (new Set(keys).size !== keys.length) {
      await mergeCopies(folder.id);
      [folder] = await browser.bookmarks.getSubTree(folder.id);
    }
    for (const child of folder.children || []) {
      if (child.children && childKey(child) !== null) await walk(child);
    }
  };
  const [root] = await browser.bookmarks.getTree();
  for (const rootFolder of root.children || []) {
    await walk(rootFolder);
  }
}

//************************** UI FUNCTIONS **************************

/** Does `tab` still show the confirmation page? */
function isConfirmationPage(tab) {
  const url = browser.runtime.getURL("confirmation/confirmation.html");
  return typeof tab.url === "string" && tab.url.startsWith(url);
}

/** The tab that shows the confirmation page, or null. */
async function findConfirmationTab() {
  if (confirmationTabId !== null) {
    try {
      const tab = await browser.tabs.get(confirmationTabId);
      if (tab && isConfirmationPage(tab)) return tab;
    } catch (e) {
      confirmationTabId = null;
    }
  }
  // A tab restored after a browser restart
  const [tab] = await browser.tabs.query({
    url: browser.runtime.getURL("confirmation/confirmation.html"),
  });
  return tab || null;
}

/**
 * Open (or reload) the confirmation page for a computed sync.
 * @param {Object} syncData - What the page shows (localChanges,
 *   remoteChanges) and what Proceed applies (see applySync)
 */
async function displayConfirmationPage(syncData) {
  // Store in memory for confirmation page and handlers (avoids storage)
  confirmationData = { id: ++confirmationCount, ...syncData };

  const tab = await findConfirmationTab();
  // The tab to go back to afterwards
  const [currentTab] = await browser.tabs.query({
    active: true,
    currentWindow: true,
  });
  if (currentTab && currentTab.id !== tab?.id) {
    previousTabId = currentTab.id;
  }
  if (tab) {
    confirmationTabId = tab.id;
    await browser.tabs.update(tab.id, { active: true });
    await browser.tabs.reload(tab.id);
    return;
  }

  const newTab = await browser.tabs.create({
    url: browser.runtime.getURL("confirmation/confirmation.html"),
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
    const tabId = confirmationTabId;
    confirmationTabId = null;
    let tab = null;
    try {
      tab = await browser.tabs.get(tabId);
    } catch (e) {
      // Tab already closed
    }
    // The user opened another page in that tab: it is theirs now, and they
    // are looking at it
    if (tab && !isConfirmationPage(tab)) {
      previousTabId = null;
      return;
    }
    try {
      await browser.tabs.remove(tabId);
    } catch (e) {
      // Tab already closed
    }
  }

  if (restoreFocus && previousTabId) {
    try {
      await browser.tabs.update(previousTabId, { active: true });
    } catch (e) {
      // Previous tab no longer exists
    }
  }

  previousTabId = null;
}

/**
 * Common cleanup after sync operations complete. Any confirmation that is open
 * or waiting behind a notification was computed against the old state.
 */
async function finishSync({ restoreFocus = true } = {}) {
  confirmationData = null;
  await dropPendingConfirmation();
  await closeConfirmationWindow({ restoreFocus });
}

/** Forget the confirmation waiting behind the notification. */
async function dropPendingConfirmation() {
  pendingConfirmation = null;
  await browser.notifications.clear("bookmark-sync");
}

/** Is the notification still there: neither clicked nor closed? */
async function isNotificationShown() {
  try {
    return Object.hasOwn(await browser.notifications.getAll(), "bookmark-sync");
  } catch (error) {
    return false;
  }
}

//************************** SYNC ORCHESTRATION **************************

/**
 * Show the state of syncing in the popup. A failure also puts a red "!" on
 * the toolbar button and changes that wait for confirmation a blue "?", so
 * that neither goes unnoticed after a background sync; the next status
 * clears it.
 *
 * @param {string} message - Status line
 * @param {Object} [options]
 * @param {boolean} [options.failed=false] - The sync failed
 * @param {Array} [options.failures=[]] - Local changes that failed (applyFailure)
 * @param {string} [options.badge] - Text on the toolbar button
 */
async function setSyncStatus(
  message,
  { failed = false, failures = [], badge = failed ? "!" : "" } = {},
) {
  await browser.storage.local.set({
    message,
    syncFailed: failed,
    syncFailures: failures,
  });
  try {
    await browser.browserAction.setBadgeText({ text: badge });
    if (badge) {
      await browser.browserAction.setBadgeBackgroundColor({
        color: failed ? "#d70022" : "#0060df",
      });
    }
  } catch (e) {
    // No toolbar button to mark
  }
}

/**
 * Show that a sync wrote nothing because this browser or another machine
 * changed something in the meantime. Not a failure: the next sync merges
 * against the new state.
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
 * @param {Object} config - loadConfig()
 * @param {boolean} inBackground - Not started by the user: changes that need
 *   confirmation are announced with a notification instead of a tab
 * @returns {Promise<{success: boolean, error?: string, failures?: Array}>}
 */
async function syncAllBookmarks(config, inBackground) {
  try {
    await syncAllBookmarksOnce(config, inBackground);
    collisions = 0;
    return { success: true };
  } catch (error) {
    if (isStaleSyncError(error)) {
      await reportChangedDuringSync(error);
      // A change here has scheduled the next sync already
      if (error.remoteChanged && ++collisions <= MAX_COLLISION_RETRIES) {
        debounceBookmarkSync();
      }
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

async function syncAllBookmarksOnce(config, inBackground) {
  if (!config.url) {
    await setSyncStatus("Not configured - set WebDAV URL in options");
    return;
  }

  // Bookmark changes are still waiting to be recorded: their tombstones are
  // missing, so the merge would bring removed bookmarks back. Recording them
  // schedules a new sync.
  if (pendingLocalEvents > 0) {
    await setSyncStatus("Recording bookmark changes, the sync follows");
    return;
  }
  const localVersion = localEventCount;

  // Stored states may come from earlier versions: this browser's translated
  // root folder names, root folders at other positions, entries from folders
  // without a name. Bring them into the form the bookmarks are read in.
  const tree = await browser.bookmarks.getTree();
  const rootNames = rootNameMap(tree);

  // Get current local state
  const localBookmarks = retrieveLocalBookmarks(tree);
  const localTombstones = normalizeStoredState(
    await getLocalTombstones(),
    rootNames,
  );

  // Combine local bookmarks with tombstones for the 3-state sync
  const currentLocalState = [...localBookmarks, ...localTombstones];

  // Fetch remote state
  let remoteData;
  try {
    remoteData = await readRemote(config);
  } catch (error) {
    throw new Error(`Could not read WebDAV: ${error.message}`);
  }

  // Current remote state. `remoteData` stays as read: the checks before each
  // write compare the file with it.
  const currentRemoteState = normalizeStoredState(remoteData, rootNames);
  await confirmWrite(config, currentRemoteState, rootNames);

  // If remote doesn't exist, push local bookmarks
  if (remoteData === null) {
    if (localChangedSince(localVersion)) throw createLocalChangedError();
    // The file this browser synced with is gone (deleted, moved or emptied
    // on the server): its tombstones go with it, and without them the other
    // machines would bring back what was deleted. The ones stored here are
    // written along. A file this browser has not synced with gets none:
    // they are from another file, and would delete bookmarks of the
    // machines that join this one.
    const tombstones = (await isBaselineAgreed(webdavFile(config)))
      ? keptTombstones(localBookmarks, localTombstones)
      : [];
    await writeLocalState(config, [...localBookmarks, ...tombstones], remoteData);
    // What is stored here from now on belongs to this file
    await saveLocalTombstones(tombstones);
    // Save initial state
    await saveWritten(config, localBookmarks);
    await setSyncStatus(`Initial sync: ${formatSyncTime()}`);
    return;
  }

  // Get last synced state (oldRemoteState)
  let oldRemoteState = normalizeStoredState(
    await getLastSyncedState(),
    rootNames,
  );
  let agreed = await isBaselineAgreed(webdavFile(config));
  // None (storage cleared while Firefox runs): the bookmarks here, as at
  // startup. Saved now, so that changes from here on are recorded against it.
  if (oldRemoteState.length === 0) {
    oldRemoteState = localBookmarks;
    agreed = false;
    await saveLastSyncedState(localBookmarks, null);
  }

  // A baseline not agreed with this file (taken from the bookmarks here, or
  // agreed with the file at another address or of another login): what
  // WebDAV lacks is pushed, what only it has is added here, and its
  // tombstones still remove what they name. Nothing here follows WebDAV into
  // another folder.
  if (!agreed) {
    oldRemoteState = baselineKnownTo(oldRemoteState, currentRemoteState);
  }

  // Calculate changes using 3-state sync algorithm
  const { localChanges, remoteChanges, newState } = calcSyncChanges(
    oldRemoteState,
    currentLocalState,
    currentRemoteState,
  );

  // Check if there are any changes
  const anyChanges = hasChanges(localChanges) || hasChanges(remoteChanges);

  // Even if no sync changes, filter out stale tombstones (revived items)
  if (!anyChanges) {
    const remoteActive = getActive(currentRemoteState);
    const remoteTombstones = getTombstones(currentRemoteState);
    const filteredTombstones = keptTombstones(localBookmarks, remoteTombstones);

    // Rewrite the file if tombstones changed, or to replace translated root
    // folder names with the sync names. A rewrite writes the remote as read
    // here (normalizeStoredState), but its other differences alone are no
    // reason for one: a machine with an earlier version writes them back,
    // and the two would take turns rewriting the file.
    const renamed =
      JSON.stringify(canonicalizeRootNames(remoteData, rootNames)) !==
      JSON.stringify(remoteData);
    const rewrite = filteredTombstones.length !== remoteTombstones.length || renamed;
    if (rewrite) {
      const newRemoteData = [...remoteActive, ...filteredTombstones];
      await updateWebDAVIfUnchanged(config, newRemoteData, remoteData);
    }
    // The tombstones stored here are the file's: a file that disappears is
    // written again with them. They differ when the stored ones are from
    // another file, or when another machine deleted what this browser never
    // had; none of the stored ones changed anything in this file.
    if (rewrite || JSON.stringify(filteredTombstones) !== JSON.stringify(localTombstones)) {
      await saveLocalTombstones(filteredTombstones);
    }
    // This browser and WebDAV agree, also on what both got since the last
    // saved baseline (e.g. the same bookmark added on two machines). Without
    // it in the baseline, removing it later would look like the other side's
    // addition and bring it back.
    if (!localChangedSince(localVersion)) {
      await saveLastSyncedState(localBookmarks, webdavFile(config));
    }
    // What waits for confirmation (a page, or behind the notification) is out
    // of date: there is nothing to apply. The page closes without taking the
    // user to another tab.
    await finishSync({ restoreFocus: false });
    await setSyncStatus(`Last sync: ${formatSyncTime()}`);
    return;
  }

  // Debug log entry: shown in the console now, saved when the sync is applied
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
        localUpd: localChanges.updates.map(fmtUpd),
        remoteIns: fmtArr(remoteChanges.insertions),
        remoteDel: fmtArr(remoteChanges.deletions),
        remoteUpd: remoteChanges.updates.map(fmtUpd),
      },
    };
  };
  const pendingDebugLog = buildDebugLog();
  const counts = (changes) =>
    `+${changes.insertions.length} -${changes.deletions.length} ~${changes.updates.length}`;
  console.log(`Sync: this browser ${counts(localChanges)}, WebDAV ${counts(remoteChanges)}`);

  const syncData = {
    localChanges,
    remoteChanges,
    baseline: oldRemoteState,
    remoteBookmarks: remoteData,
    remoteState: currentRemoteState,
    pendingNewState: newState,
    pendingDebugLog,
    localVersion,
  };

  const ask = needsConfirmation(
    config.confirmMode,
    localBookmarks,
    currentRemoteState,
    newState,
    { localChanges, remoteChanges },
  );
  if (!ask) {
    // Nothing is removed from this browser and the change is small: apply
    // without asking. If anything changes meanwhile, or a local change fails,
    // applySync throws and syncAllBookmarks reports it.
    await applySync(config, syncData);
    await finishSync({ restoreFocus: false });
    await setSyncStatus(
      `Last sync: ${formatSyncTime()} (applied automatically)`,
    );
    return;
  }

  const showConfirmation = () => displayConfirmationPage(syncData);
  await setSyncStatus(
    `Changes wait for your confirmation, "Sync now" shows them: ${formatSyncTime()}`,
    { badge: "?" },
  );

  if (inBackground) {
    // The confirmation page is open already. If what it shows is out of
    // date, Proceed notices and shows the current changes instead.
    if (confirmationData && (await findConfirmationTab())) return;
    pendingConfirmation = showConfirmation;
    // One notification until it is answered; a click on it shows the changes
    // of the latest sync. Created again at every sync, it would pop up again
    // each time.
    if (await isNotificationShown()) return;
    browser.notifications
      .create("bookmark-sync", {
        type: "basic",
        iconUrl: browser.runtime.getURL("icons/logo.svg"),
        title: "Incoming Bookmark Changes",
        message: "Open Sync Tab?",
        priority: 2,
      })
      .catch((error) => console.error("Could not show notification:", error));
  } else {
    await dropPendingConfirmation();
    await showConfirmation();
  }
}

/**
 * Write the bookmarks here, with their tombstones, to WebDAV, unless another
 * machine wrote since `expected` was read (throws). What is sent is kept
 * until the write is answered (saveWritten): the server may store it, or a
 * part of it, without its answer arriving (confirmWrite, readRemote).
 */
function writeLocalState(config, data, expected) {
  return updateWebDAVIfUnchanged(config, data, expected, () =>
    browser.storage.local.set({ sentWrite: data }),
  );
}

/**
 * WebDAV has the bookmarks here: they are the baseline, and no write is left
 * to confirm, also none from before if there was nothing to write now.
 */
async function saveWritten(config, bookmarks) {
  await saveLastSyncedState(bookmarks, webdavFile(config));
  await browser.storage.local.remove("sentWrite");
}

/**
 * Read the file (fetchWebDAV). If it holds only the beginning of the write
 * sent last, that write was cut off and got no answer: it is sent again, as
 * nothing can be read or pushed until the file is whole.
 * @param {boolean} [conditional] - false: a server that refused the write
 *   although the file is still cut off handles versions badly
 */
async function readRemote(config, conditional = true) {
  try {
    return await fetchWebDAV(config);
  } catch (error) {
    const { sentWrite } = await browser.storage.local.get(["sentWrite"]);
    if (!sentWrite || !error.text || !isCutOff(error.text, sentWrite)) throw error;
    const conditions = conditional ? error.unchanged : {};
    const written = await updateWebDAV(config, sentWrite, conditions);
    return written ? fetchWebDAV(config) : readRemote(config, false);
  }
}

/**
 * What became of the write sent last? The server may have stored it without
 * its answer arriving (the connection dropped, Firefox was closed). If WebDAV
 * holds exactly what was sent, both sides have that, as after a write that
 * was answered. Otherwise it did not arrive, or another machine wrote since:
 * the baseline takes from it what WebDAV shows of it, which is what the write
 * added and WebDAV has, and the removal of what it removed and WebDAV has no
 * more. The rest counts as not written, and is pushed once more.
 * @param {Object} config
 * @param {Array|null} remote - The file as read (normalizeStoredState)
 * @param {Object} rootNames - see rootNameMap
 */
async function confirmWrite(config, remote, rootNames) {
  const { sentWrite } = await browser.storage.local.get(["sentWrite"]);
  if (!sentWrite) return;
  const file = webdavFile(config);
  const written = getActive(sentWrite);
  if (sameContent(remote, sentWrite)) {
    await saveLastSyncedState(written, file);
  } else if (await isBaselineAgreed(file)) {
    const baseline = normalizeStoredState(await getLastSyncedState(), rootNames);
    const keys = (list) => new Set(list.map(bookmarkKey));
    const there = keys(getActive(remote || []));
    const kept = keys(written);
    const gone = (b) => !kept.has(bookmarkKey(b)) && !there.has(bookmarkKey(b));
    await saveLastSyncedState(
      baselineAfterApply(
        baseline,
        {
          deletions: baseline.filter(gone),
          insertions: written.filter((b) => there.has(bookmarkKey(b))),
        },
        written,
      ),
      file,
    );
  }
  await browser.storage.local.remove("sentWrite");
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
  await syncAllBookmarks(config, false);
}

/**
 * Proceed on the confirmation page.
 * @param {Object} config
 * @param {Object} [page] - The page that asks: `id` of the confirmation it
 *   shows, `tabId`
 * @returns {Promise<Object>} for the page: `success`; `resynced` when the
 *   changes were out of date and a new sync replaced them; `expired` when
 *   there is nothing to apply; otherwise `error` and `failures`
 */
async function handleSync(config, page = {}) {
  const data = confirmationData;
  if (data && page.id !== undefined && page.id !== data.id) {
    // A newer sync replaced the changes this page shows; it shows them once
    // reloaded
    if (page.tabId !== undefined) await browser.tabs.reload(page.tabId);
    return { success: false, resynced: true };
  }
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
 * @param {Array} syncData.baseline - The baseline the changes were computed
 *   from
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
 *   changes. The others are applied; nothing is written to WebDAV.
 *
 * Whenever the baseline cannot become what was written, it still records the
 * changes made here (baselineAfterApply): what was pulled from WebDAV is on
 * both sides now. What was refused or not reached is tried again next time.
 */
async function applySync(
  config,
  {
    localChanges,
    baseline,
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
  if (!(await isRemoteUnchanged(config, remoteBookmarks))) {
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
  // A change the user makes meanwhile stops the changes here: going on could
  // undo it (move a bookmark they just moved, delete one they moved away)
  const interrupted = () => localChangedSince(localVersion);
  // The changes made here, for the baseline
  const done = { deletions: [], insertions: [] };
  let finalBookmarks;

  try {
    // Apply local changes (deletions and insertions). They go through
    // ownBookmarks, so the listeners know these events are the sync's; a
    // change the user makes meanwhile is still recorded and stops them.
    failures.push(
      ...(await modifyLocalBookmarks(
        localChanges.deletions,
        localChanges.insertions,
        { interrupted, done },
      )),
    );

    // The user changed bookmarks meanwhile: stop before moving anything
    // below, which could undo what they just did.
    if (localChangedSince(localVersion)) {
      throw createLocalChangedError();
    }

    // Everything in the merged order
    failures.push(
      ...(await arrangeFolders(pendingNewState, interrupted)),
    );
    // The bookmarks as they are now. The events kept the id map up to date;
    // reading it along with them makes sure no mistake in it lasts.
    finalBookmarks = retrieveLocalBookmarks(await loadIdMap());

    // A change the user made meanwhile comes first: it may be why something
    // failed, and the next sync works from the new state anyway. Writing now
    // would also push the change without its tombstone, which is recorded
    // only after this sync.
    if (localChangedSince(localVersion)) {
      throw createLocalChangedError();
    }

    // Writing the local state now would drop what Firefox refused from WebDAV
    // without a tombstone. Keep WebDAV as it is instead.
    if (failures.length > 0) {
      throw createApplyFailedError(failures);
    }

  } finally {
    // What the sync changed here is on both sides, whatever comes next: a
    // failure above, a write that fails, Firefox closed during the write.
    // Recorded before the tombstones below: with them and without this, what
    // the sync removed here would be deleted on WebDAV once another machine
    // adds it again.
    if (hasChanges(done)) {
      try {
        const recorded = baselineAfterApply(
          baseline,
          done,
          finalBookmarks || (await getLocalBookmarksSnapshot()),
        );
        if (JSON.stringify(recorded) !== JSON.stringify(baseline)) {
          await saveLastSyncedState(recorded, webdavFile(config));
        }
      } catch (error) {
        console.error("Could not record the applied changes:", error);
      }
    }
  }

  // The tombstones WebDAV has (with their dates) and the sync's new ones
  const filteredTombstones = keptTombstones(
    finalBookmarks,
    remoteState,
    pendingNewState,
  );

  // Save tombstones locally: they are those of the bookmarks as they are
  // here now, whatever becomes of the write. Changes recorded after this
  // sync add theirs.
  await saveLocalTombstones(filteredTombstones);

  // Update remote, unless another machine wrote meanwhile (throws)
  await writeLocalState(
    config,
    [...finalBookmarks, ...filteredTombstones],
    remoteBookmarks,
  );

  // Both sides have what was written. A change the user makes during the
  // write is not in it (one made before the bookmarks were read stopped the
  // sync above), so the next sync takes it as a change against what was
  // written, also for what this sync pushed.
  await saveWritten(config, finalBookmarks);
}

/** Does `changes` (localChanges or remoteChanges) hold anything? */
function hasChanges(changes) {
  return Boolean(
    changes &&
      ((changes.insertions || []).length > 0 ||
        (changes.deletions || []).length > 0 ||
        (changes.updates || []).length > 0),
  );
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

  const tree = await browser.bookmarks.getTree();
  const rootNames = rootNameMap(tree);
  const localBookmarks = retrieveLocalBookmarks(tree);
  const localTombstones = normalizeStoredState(
    await getLocalTombstones(),
    rootNames,
  );

  // Fetch fresh rather than reuse the state the confirmation page was built
  // from: another machine may have written since. A failed fetch throws and
  // aborts before anything is written.
  const remoteData = await readRemote(config);

  const newRemoteData = buildMasterRemoteState(
    localBookmarks,
    localTombstones,
    normalizeStoredState(remoteData || [], rootNames),
  );
  // The tombstones above cover what remote held at this read; if another
  // machine wrote since, they would miss its entries.
  await writeLocalState(config, newRemoteData, remoteData);

  const tombstones = getTombstones(newRemoteData);
  await saveLocalTombstones(tombstones);
  await saveWritten(config, localBookmarks);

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
    const removed = recordBookmarkEvent(type, id, info);
    if (removed === null) return undefined;
    const tombstones = removed.map(createTombstone);

    localEventCount++;
    pendingLocalEvents++;
    if (tombstones.length > 0) {
      waitingTombstones.push(...tombstones);
      storeWaiting().catch((error) => console.error(error));
    }
    return runExclusive(async () => {
      try {
        await recordWaiting();
        // Two copies of a bookmark in one folder are one for the sync. A
        // move within its folder makes none (sorting a folder moves each).
        if (type !== "removed" && !(type === "moved" && info.parentId === info.oldParentId)) {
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

function storeWaiting() {
  return browser.storage.local.set({ waitingTombstones });
}

/**
 * Record the waiting tombstones, also those of changes further back in the
 * queue and those an earlier try could not save.
 * @param {Array} [left] - At startup: the ones a closed Firefox left
 */
async function recordWaiting(left = []) {
  const recorded = [...left, ...waitingTombstones];
  if (recorded.length === 0) return;
  await addLocalTombstones(recorded);
  waitingTombstones = waitingTombstones.filter((t) => !recorded.includes(t));
  await storeWaiting();
}

/**
 * Sync with the current settings, in the shared queue. For timers: never
 * rejects.
 * @param {boolean} inBackground - Not started by the user: changes that need
 *   confirmation are announced with a notification instead of a tab
 */
async function queueSync(inBackground) {
  try {
    const config = await loadConfig();
    await runExclusive(() => syncAllBookmarks(config, inBackground));
  } catch (error) {
    console.error("Sync failed:", error);
  }
}

/**
 * Sync a second after the last bookmark change, or whatever else calls for a
 * sync soon. In the background: a confirmation tab must not pull the user away
 * from the page they bookmark.
 */
function debounceBookmarkSync() {
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => queueSync(true), 1000);
}

//************************** TIMER **************************

/**
 * (Re)start the periodic sync with the configured interval. Runs again when
 * the interval is changed in the options.
 */
async function startTimerSync() {
  const { checkInterval } = await loadConfig();
  clearInterval(timerSync);
  timerSync = setInterval(() => queueSync(true), checkInterval * 60 * 1000);
}

async function handleClearTombstones(config, maxAgeDays) {
  const maxAgeMs = maxAgeDays * 24 * 60 * 60 * 1000;
  const now = Date.now();
  const shouldClear = (t) => maxAgeDays === 0 || now - t.deletedAt >= maxAgeMs;

  // 1. Clear from remote (written only if something was cleared)
  let clearedRemote = 0;
  const remoteData = await readRemote(config);
  if (remoteData !== null) {
    const remoteTombstones = getTombstones(remoteData);
    const remainingRemote = remoteTombstones.filter((t) => !shouldClear(t));
    clearedRemote = remoteTombstones.length - remainingRemote.length;
    if (clearedRemote > 0) {
      await updateWebDAVIfUnchanged(
        config,
        [...getActive(remoteData), ...remainingRemote],
        remoteData,
      );
    }
  }

  // 2. Clear from local (the baseline holds no tombstones). A deletion made
  // here that has not reached WebDAV yet (still in the baseline) keeps its
  // tombstone: without it, the next sync would bring the bookmark back.
  const unsynced = new Set((await getLastSyncedState()).map(bookmarkKey));
  const localTombstones = await getLocalTombstones();
  const remainingLocal = localTombstones.filter(
    (t) => !shouldClear(t) || unsynced.has(bookmarkKey(t)),
  );
  const clearedLocal = localTombstones.length - remainingLocal.length;
  if (clearedLocal > 0) {
    await saveLocalTombstones(remainingLocal);
  }

  return { success: true, clearedRemote, clearedLocal };
}

/**
 * At startup without a baseline (first run, storage cleared): take it from
 * the bookmarks here, so that what is deleted here before the first sync is a
 * deletion. Not agreed with WebDAV: see baselineKnownTo.
 */
async function initializeBaseline() {
  const lastSyncedState = await getLastSyncedState();
  if (lastSyncedState.length > 0) return;
  await saveLastSyncedState(await getLocalBookmarksSnapshot(), null);
  await setSyncStatus(`Initialized baseline from local: ${formatSyncTime()}`);
}

//*** BROWSER RUNTIME: listeners and startup. Also runs when the tests load this file, against the stubs of test/setup.js. ***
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
      // The user closed the page: no tab to go back to later
      confirmationTabId = null;
      previousTabId = null;
    }
  });

  // The settings were saved in the options: sync with them now, not at the
  // next tick of the timer, which starts again with the interval set
  browser.storage.onChanged.addListener((changes, area) => {
    if (area !== "sync") return;
    startTimerSync().catch((error) => console.error(error));
    queueSync(true);
  });

  // The network is back: a sync that failed need not wait for the timer. Only
  // then: the network may come and go often, and be back before the server can
  // be reached (a VPN), which would report failures nobody has to act on.
  window.addEventListener("online", async () => {
    const { syncFailed } = await browser.storage.local.get(["syncFailed"]);
    if (syncFailed) debounceBookmarkSync();
  });

  // What the pages ask for: { command, ... }. Each answers with its result.
  // Read-only requests answer right away, even while a sync runs.
  const readHandlers = {
    // What the confirmation page shows; the states behind it stay here
    getConfirmationData: () => {
      if (!confirmationData) return null;
      const { id, localChanges, remoteChanges } = confirmationData;
      return { id, localChanges, remoteChanges };
    },
    getDebugLogs: () => getDebugLogs(),
  };
  // Everything else syncs or writes: one at a time
  const queuedHandlers = {
    proceed: (config, message, sender) =>
      handleSync(config, { id: message.id, tabId: sender?.tab?.id }),
    cancel: async (config, message, sender) => {
      // A tab restored after a browser restart is not the one opened here
      if (confirmationTabId === null && sender && sender.tab) {
        confirmationTabId = sender.tab.id;
      }
      await finishSync();
    },
    syncAllBookmarks: (config) => syncAllBookmarks(config, false),
    forcePushLocal: (config) => handleForcePushLocal(config),
    clearRemoteTombstones: (config, message) =>
      handleClearTombstones(config, message.maxAgeDays),
  };

  browser.runtime.onMessage.addListener(async (message, sender) => {
    try {
      if (Object.hasOwn(readHandlers, message.command)) {
        return await readHandlers[message.command]();
      }
      if (!Object.hasOwn(queuedHandlers, message.command)) return undefined;
      const config = await loadConfig();
      return await runExclusive(() =>
        queuedHandlers[message.command](config, message, sender),
      );
    } catch (error) {
      console.error("Error in message handler:", error);
      return { success: false, error: error.message };
    }
  });

  //************************** INITIALIZATION **************************

  (async () => {
    try {
      const config = await loadConfig();

      await runExclusive(async () => {
        await loadIdMap();
        const left = await browser.storage.local.get(["waitingTombstones"]);
        await recordWaiting(left.waitingTombstones || []);
        // Earlier versions kept the id map and the confirmation data in
        // storage
        await browser.storage.local.remove([
          "bookmarkIdMap",
          "localChanges",
          "remoteChanges",
          "action",
          "localBookmarks",
          "remoteBookmarks",
          "conflicts",
          "lastSyncTimestamp",
        ]);

        // Copies from before would undo other machines' changes
        try {
          await removeAllDuplicates();
        } catch (error) {
          console.error("Could not merge copies of bookmarks:", error);
        }

        await initializeBaseline();

        await syncAllBookmarks(config, true);
      });
    } catch (error) {
      await setSyncStatus(String(error), { failed: true });
    } finally {
      // Sync periodically even if the first sync could not run
      await startTimerSync().catch((error) =>
        console.error("Could not start the periodic sync:", error),
      );
    }
  })();
} // end browser runtime guard

// For eval-based loading in tests
({
  keptTombstones,
  buildMasterRemoteState,
  needsConfirmation,
  runExclusive,
  removeDuplicateBookmarks,
  removeAllDuplicates,
  queueBookmarkEvent,
  recordWaiting,
  displayConfirmationPage,
  closeConfirmationWindow,
  syncAllBookmarks,
  handleSync,
  applySync,
  handleForcePushLocal,
  handleClearTombstones,
  initializeBaseline,
  formatSyncTime,
});
