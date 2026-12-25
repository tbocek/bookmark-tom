/**
 * Bookmark Sync Algorithm - 3-State Design with 3-of-3 Matching
 *
 * States:
 * - oldRemoteState: Snapshot of remote at last successful sync (includes tombstones)
 * - currentLocalState: Current local bookmarks (includes tombstones)
 * - currentRemoteState: Fresh remote state fetched at sync time (includes tombstones)
 *
 * Internal Logic (3-of-3 matching - ignores index):
 * - Two bookmarks are the "same" if title, url, and path match (index ignored)
 * - This allows index shifts (reordering) to not create "new" bookmarks
 * - Duplicates (same title, url, path) should be removed by the caller
 *
 * Sync Flow:
 * 1. Categorize changes on each side (unchanged, deleted, added)
 * 2. Build newState based on changes
 * 3. Protect folders that have content from deletion
 * 4. Diff to get localChanges and remoteChanges
 */

// ============================================
// HELPER FUNCTIONS
// ============================================

function arraysEqual(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (a.length !== b.length) return false;
  return a.every((val, i) => val === b[i]);
}

/**
 * 3-of-3 key for matching (ignores index)
 */
function bookmarkKey(bm) {
  const url = bm.url || "";
  const path = (bm.path || []).join("/");
  return `${bm.title}|${path}|${url}`;
}

/**
 * Check if two bookmarks match (3-of-3: title, url, path - ignores index)
 */
function bookmarksEqual(a, b) {
  return (
    a.title === b.title &&
    (a.url || "") === (b.url || "") &&
    arraysEqual(a.path, b.path)
  );
}

/**
 * Check if two bookmarks match exactly (4-of-4, including index)
 * Used for UI display and precise matching when needed
 */
function bookmarksEqualExact(a, b) {
  return (
    a.title === b.title &&
    (a.url || "") === (b.url || "") &&
    arraysEqual(a.path, b.path) &&
    a.index === b.index
  );
}

/**
 * Check if two bookmarks match by 3-of-4 (for UI grouping only)
 */
function match3of4(a, b) {
  let matches = 0;
  if (a.title === b.title) matches++;
  if ((a.url || "") === (b.url || "")) matches++;
  if (arraysEqual(a.path, b.path)) matches++;
  if (a.index === b.index) matches++;
  return matches >= 3;
}

/**
 * Find match in list (3-of-3)
 */
function findExact(bookmark, list) {
  return list.find((b) => bookmarksEqual(bookmark, b));
}

/**
 * Find 3-of-4 match in list (for UI grouping only)
 */
function find3of4(bookmark, list) {
  return list.find((b) => match3of4(bookmark, b));
}

function isTombstone(bm) {
  return bm.deleted === true;
}

function isFolder(bm) {
  return !bm.url;
}

function getActive(list) {
  return (list || []).filter((b) => !isTombstone(b));
}

function getTombstones(list) {
  return (list || []).filter((b) => isTombstone(b));
}

function createTombstone(bookmark) {
  return {
    title: bookmark.title,
    url: bookmark.url || "",
    path: bookmark.path,
    index: bookmark.index,
    deleted: true,
    deletedAt: Date.now(),
  };
}

/**
 * Calculate the tombstone needed when a bookmark is moved.
 * A move is internally an insert at new location + delete at old location.
 * This function creates the tombstone for the old location.
 *
 * @param {Object} oldBookmark - The bookmark at its OLD location (before move)
 *   - title: string
 *   - url: string (optional for folders)
 *   - path: array
 *   - index: number
 * @returns {Object} tombstone for the old location
 */
function calcMove(oldBookmark) {
  return createTombstone(oldBookmark);
}

// ============================================
// ROOT FOLDERS
// ============================================

/**
 * Firefox's root folders by their fixed id, with the names the sync uses for
 * them. Firefox shows these folders under translated names (German:
 * "Lesezeichen-Symbolleiste"), so paths built from the shown names would
 * differ between machines in different languages. The sync always uses the
 * names of an English Firefox, so files written by English machines stay as
 * they are.
 */
const ROOT_FOLDER_NAMES = {
  menu________: "Bookmarks Menu",
  toolbar_____: "Bookmarks Toolbar",
  unfiled_____: "Other Bookmarks",
  mobile______: "Mobile Bookmarks",
};

/** The title the sync uses for a bookmark node of the browser. */
function syncTitle(node) {
  return Object.hasOwn(ROOT_FOLDER_NAMES, node.id)
    ? ROOT_FOLDER_NAMES[node.id]
    : node.title;
}

/** The fixed id of the root folder the sync calls `title`, or null. */
function rootFolderId(title) {
  return (
    Object.keys(ROOT_FOLDER_NAMES).find((id) => ROOT_FOLDER_NAMES[id] === title) ||
    null
  );
}

/**
 * Rename the root folders in a state (file, baseline, tombstones) from this
 * browser's translated names to the names the sync uses. Earlier versions
 * stored the translated names.
 *
 * @param {Array|null} state
 * @param {Object} translatedToSync - translated name -> sync name, see
 *   getRootNameMap (empty in an English Firefox)
 * @returns {Array|null} `state` itself when there is nothing to rename
 */
function canonicalizeRootNames(state, translatedToSync) {
  if (!state || Object.keys(translatedToSync).length === 0) return state;
  const rename = (name) =>
    Object.hasOwn(translatedToSync, name) ? translatedToSync[name] : null;

  return state.map((bm) => {
    const path = bm.path || [];
    if (path.length > 0 && rename(path[0])) {
      return { ...bm, path: [rename(path[0]), ...path.slice(1)] };
    }
    if (path.length === 0 && !bm.url && rename(bm.title)) {
      return { ...bm, title: rename(bm.title) };
    }
    return bm;
  });
}

/**
 * The position the sync gives root folder `id`, or -1 for other folders.
 * Firefox numbers the root folders by their place in its database, which
 * differs between profiles, and root folders cannot be moved. With fixed
 * positions they never show up as reordered.
 */
function rootFolderIndex(id) {
  return Object.keys(ROOT_FOLDER_NAMES).indexOf(id);
}

/**
 * Can `entry` of a stored state exist in this browser the way the sync reads
 * it? Folders without a name are not synced: a path cannot name them, so
 * earlier versions put their contents into the folder above (and, under a
 * root folder, at the top level, where Firefox allows only its root folders).
 * The entry for the tree root itself (no title, no path) stays.
 */
function isSyncableEntry(entry) {
  const path = entry.path || [];
  if (path.includes("")) return false;
  if (!entry.url && entry.title === "" && path.length > 0) return false;
  if (entry.url && path.length === 0) return false;
  return true;
}

/**
 * Bring a stored state (file, baseline, tombstones) into the form this
 * version reads the bookmarks in: root folders by their sync names and at
 * their fixed positions, nothing from folders without a name.
 *
 * @param {Array|null} state
 * @param {Object} translatedToSync - see canonicalizeRootNames
 * @returns {Array|null}
 */
function normalizeStoredState(state, translatedToSync) {
  if (!state) return state;
  return canonicalizeRootNames(state, translatedToSync)
    .filter(isSyncableEntry)
    .map((entry) => {
      const isRoot = !entry.url && (entry.path || []).length === 0;
      const id = isRoot ? rootFolderId(entry.title) : null;
      if (!id || entry.index === rootFolderIndex(id)) return entry;
      return { ...entry, index: rootFolderIndex(id) };
    });
}

function pathStartsWith(path, folderPath) {
  if (!path || !folderPath) return false;
  if (path.length < folderPath.length) return false;
  return folderPath.every((segment, i) => path[i] === segment);
}

function getBookmarksInFolder(bookmarks, folderPath) {
  return bookmarks.filter((bm) => pathStartsWith(bm.path, folderPath));
}

/**
 * Find which attribute differs between two bookmarks
 */
function findDifferingAttribute(a, b) {
  if (a.title !== b.title) return "title";
  if ((a.url || "") !== (b.url || "")) return "url";
  if (!arraysEqual(a.path, b.path)) return "path";
  if (a.index !== b.index) return "index";
  return null;
}

// ============================================
// DIFF FUNCTION (4-of-4 exact matching)
// ============================================

/**
 * Calculate changes needed to go from `current` to `target`
 * Uses 3-of-3 matching for identity, detects index changes as updates
 */
function diffStates(current, target, debugLabel = "") {
  const insertions = [];
  const deletions = [];
  const updates = [];

  const currentActive = getActive(current);
  const targetActive = getActive(target);

  const currentKeys = new Set(currentActive.map(bookmarkKey));
  const targetKeys = new Set(targetActive.map(bookmarkKey));

  // Build a map of current bookmarks by key for quick lookup
  const currentByKey = new Map();
  for (const curr of currentActive) {
    currentByKey.set(bookmarkKey(curr), curr);
  }

  // Items in target but not in current -> insertions
  // Items in both but with different index -> updates
  for (const tgt of targetActive) {
    const key = bookmarkKey(tgt);
    if (!currentKeys.has(key)) {
      insertions.push(tgt);
    } else {
      // Check if index differs
      const curr = currentByKey.get(key);
      if (curr.index !== tgt.index) {
        updates.push({
          oldBookmark: curr,
          newBookmark: tgt,
          changedAttribute: "index",
        });
      }
    }
  }

  // Items in current but not in target -> deletions
  for (const curr of currentActive) {
    if (!targetKeys.has(bookmarkKey(curr))) {
      deletions.push(curr);
    }
  }

  return { insertions, deletions, updates };
}

// ============================================
// CATEGORIZE CHANGES (4-of-4 exact matching)
// ============================================

/**
 * Categorize what changed between old and current state
 * Uses 4-of-4 exact matching only
 *
 * Returns: { unchanged, deleted, added }
 */
function categorizeChanges(oldActive, currentActive, currentTombstones) {
  const unchanged = []; // In both, exactly same (4-of-4)
  const deleted = []; // In old, has tombstone in current (4-of-4)
  const added = []; // In current, not in old

  const matchedOld = new Set();
  const matchedCurrent = new Set();

  // Find exact matches between old and current (4-of-4)
  for (let i = 0; i < oldActive.length; i++) {
    const old = oldActive[i];

    const exactMatch = currentActive.findIndex(
      (c, j) => !matchedCurrent.has(j) && bookmarksEqual(old, c),
    );

    if (exactMatch !== -1) {
      unchanged.push({ old, current: currentActive[exactMatch] });
      matchedOld.add(i);
      matchedCurrent.add(exactMatch);
      continue;
    }

    // Check if deleted (must have exact tombstone match)
    const hasTombstone = findExact(old, currentTombstones);
    if (hasTombstone) {
      deleted.push({ old, tombstone: hasTombstone });
      matchedOld.add(i);
    }
    // If no exact match and no tombstone, item is "missing" from this side
    // Will be handled in merge logic
  }

  // Items in current that weren't matched -> added
  for (let j = 0; j < currentActive.length; j++) {
    if (!matchedCurrent.has(j)) {
      added.push(currentActive[j]);
    }
  }

  return { unchanged, deleted, added };
}

/**
 * Identity of a bookmark ignoring its folder path.
 * A move keeps title and url and changes the path, so this identifies the same
 * bookmark at another location. Only meaningful for entries that have a url:
 * two folders sharing a title are not provably the same folder.
 */
function identityKey(bm) {
  return `${bm.title}|${bm.url || ""}`;
}

/**
 * Index active, non-folder entries of a list by identity.
 */
function buildIdentityIndex(list) {
  const index = new Map();
  for (const bm of getActive(list)) {
    if (isFolder(bm)) continue;
    const key = identityKey(bm);
    if (!index.has(key)) {
      index.set(key, []);
    }
    index.get(key).push(bm);
  }
  return index;
}

/**
 * Decide whether an old-path entry is absent from a side because it MOVED there
 * rather than being deleted: that side holds the same bookmark (title and url)
 * under a different path and recorded no tombstone for the old location.
 *
 * @param {Object} old - Entry from the baseline state
 * @param {Array} activeSide - Active entries of the side being examined
 * @param {Map} identityIndex - buildIdentityIndex(activeSide)
 * @param {Array} sideTombstones - Tombstones recorded by that side
 * @returns {Object|null} the entry on that side the bookmark moved to
 */
function findMovedCopy(old, activeSide, identityIndex, sideTombstones) {
  if (isFolder(old) || !old.url) return null;
  if (findExact(old, activeSide)) return null;
  if (findExact(old, sideTombstones)) return null;

  let best = null;
  for (const candidate of identityIndex.get(identityKey(old)) || []) {
    if (arraysEqual(candidate.path, old.path)) continue;
    // The old slot must be free: an identical bookmark still sitting there means
    // this copy is a separate duplicate, not where the bookmark moved.
    const occupiesOldSlot = activeSide.some(
      (b) =>
        b !== candidate &&
        b.title === old.title &&
        (b.url || "") === (old.url || "") &&
        arraysEqual(b.path, old.path) &&
        b.index === old.index,
    );
    if (occupiesOldSlot) continue;
    if (!best || candidate.index < best.index) best = candidate;
  }
  return best;
}

// ============================================
// MERGE FUNCTION - Calculate newState
// ============================================

/**
 * Merge 3 states into newState
 */
function mergeStates(oldState, localState, remoteState) {
  const oldActive = getActive(oldState);
  const localActive = getActive(localState);
  const localTombstones = getTombstones(localState);
  const remoteActive = getActive(remoteState);
  const remoteTombstones = getTombstones(remoteState);

  const localIdentityIndex = buildIdentityIndex(localActive);
  const remoteIdentityIndex = buildIdentityIndex(remoteActive);

  // ----------------------------------------
  // PASS 1: Categorize changes on each side
  // ----------------------------------------

  const localChanges = categorizeChanges(
    oldActive,
    localActive,
    localTombstones,
  );
  const remoteChanges = categorizeChanges(
    oldActive,
    remoteActive,
    remoteTombstones,
  );

  // ----------------------------------------
  // PASS 2: Build newState
  // ----------------------------------------

  const newState = [];
  const addedKeys = new Set();

  // Entries placed from the baseline location. A side's own "addition" of one of
  // these is the same bookmark seen at its new location, not a second copy.
  const keptFromBaseline = [];

  // A side that holds the bookmark under a different path and recorded no
  // tombstone for the old one moved it rather than deleted it.
  const localMovedHereOf = new Map();
  const remoteMovedHereOf = new Map();
  for (const old of oldActive) {
    if (
      !localChanges.unchanged.some((u) => bookmarksEqual(u.old, old)) &&
      !localChanges.deleted.some((d) => bookmarksEqual(d.old, old))
    ) {
      const moved = findMovedCopy(
        old,
        localActive,
        localIdentityIndex,
        localTombstones,
      );
      if (moved) localMovedHereOf.set(old, moved);
    }
    if (
      !remoteChanges.unchanged.some((u) => bookmarksEqual(u.old, old)) &&
      !remoteChanges.deleted.some((d) => bookmarksEqual(d.old, old))
    ) {
      const moved = findMovedCopy(
        old,
        remoteActive,
        remoteIdentityIndex,
        remoteTombstones,
      );
      if (moved) remoteMovedHereOf.set(old, moved);
    }
  }

  /**
   * The location a baseline entry ended up at: its own path when both sides
   * still have it there, otherwise the path of the side that moved it.
   */
  function resolvePlacement(old) {
    const localMoved = localMovedHereOf.get(old);
    const remoteMoved = remoteMovedHereOf.get(old);
    if (localMoved && !remoteMoved) return localMoved;
    if (remoteMoved && !localMoved) return remoteMoved;
    return null;
  }

  // Process old bookmarks
  for (const old of oldActive) {
    // Find what local did to this bookmark
    const localUnchanged = localChanges.unchanged.find((u) =>
      bookmarksEqual(u.old, old),
    );
    const localDeleted = localChanges.deleted.find((d) =>
      bookmarksEqual(d.old, old),
    );

    // Find what remote did to this bookmark
    const remoteUnchanged = remoteChanges.unchanged.find((u) =>
      bookmarksEqual(u.old, old),
    );
    const remoteDeleted = remoteChanges.deleted.find((d) =>
      bookmarksEqual(d.old, old),
    );

    // Both unchanged (3-of-3 match) - check for index differences
    if (localUnchanged && remoteUnchanged) {
      const localCurrent = localUnchanged.current;
      const remoteCurrent = remoteUnchanged.current;
      const placement = resolvePlacement(old);

      // One side moved the bookmark out of this folder while the other side only
      // saw its own indices shift. That move is the intentional change, so the
      // destination wins over the sibling shifts on the untouched side.
      if (placement) {
        const winner =
          localMovedHereOf.get(old) && !remoteMovedHereOf.get(old)
            ? localCurrent.index
            : remoteCurrent.index;
        if (!relocatePlaced(old, { ...placement, index: winner })) {
          newState.push({ ...placement, index: winner });
          addedKeys.add(bookmarkKey(placement));
        }
        continue;
      }

      const baselineIndex = old.index;
      const localIndex = localCurrent.index;
      const remoteIndex = remoteCurrent.index;

      // 3-way merge for index (no conflicts, just pick winner)
      // If local changed from baseline → local wins (intentional)
      // If local unchanged from baseline → remote wins
      const localChanged = localIndex !== baselineIndex;
      const winningIndex = localChanged ? localIndex : remoteIndex;
      newState.push({ ...old, index: winningIndex });
      addedKeys.add(bookmarkKey(old));
      continue;
    }

    // Both deleted
    if (localDeleted && remoteDeleted) {
      newState.push(createTombstone(old));
      continue;
    }

    // Local unchanged, remote deleted
    if (localUnchanged && remoteDeleted) {
      newState.push(createTombstone(old));
      continue;
    }

    // Local deleted, remote unchanged
    if (localDeleted && remoteUnchanged) {
      newState.push(createTombstone(old));
      continue;
    }

    // One side has neither the entry nor a tombstone for it while the other side
    // still has it: the silent side either deleted it or moved it without
    // recording the move. A copy under a different path settles it as a move.
    const localMovedHere = localMovedHereOf.get(old) || null;
    const remoteMovedHere = remoteMovedHereOf.get(old) || null;

    // Local deleted, remote missing (not in remote at all) -> push tombstone
    if (
      localDeleted &&
      !remoteUnchanged &&
      !remoteDeleted &&
      !remoteMovedHere
    ) {
      newState.push(createTombstone(old));
      continue;
    }

    // Remote deleted, local missing (not in local at all) -> push tombstone
    if (remoteDeleted && !localUnchanged && !localDeleted && !localMovedHere) {
      newState.push(createTombstone(old));
      continue;
    }

    // One side deleted this location while the other side moved the bookmark
    // away without recording it. The move is the intentional change and the
    // deleting side never saw the new location, so the bookmark survives at that
    // location and the old one is dropped. Without this the entry matches none of
    // the branches below and the SAFETY fallback would resurrect the deleted
    // baseline location.
    if (remoteDeleted && localMovedHere && !localUnchanged && !localDeleted) {
      addedKeys.add(bookmarkKey(old));
      continue;
    }
    if (localDeleted && remoteMovedHere && !remoteUnchanged && !remoteDeleted) {
      addedKeys.add(bookmarkKey(old));
      continue;
    }

    // Local unchanged, remote missing (no match, no tombstone) -> keep it
    if (localUnchanged && !remoteUnchanged && !remoteDeleted) {
      if (remoteMovedHere) {
        // Remote moved it elsewhere without a tombstone (cleared, or the move
        // was never recorded): the local copy is a stale location and the
        // remote one takes its place as a remote addition below. Keeping both
        // would push a duplicate back to remote.
        addedKeys.add(bookmarkKey(old));
      } else {
        // Remote lost the entry silently: the local copy is authoritative.
        newState.push(localUnchanged.current);
        addedKeys.add(bookmarkKey(localUnchanged.current));
      }
      continue;
    }

    // Remote unchanged, local missing (no match, no tombstone) -> keep it
    if (remoteUnchanged && !localUnchanged && !localDeleted) {
      if (localMovedHere) {
        // Local moved it elsewhere: the copy remote has is a stale location and
        // the local one takes its place as a local addition below.
        addedKeys.add(bookmarkKey(old));
      } else {
        newState.push(old);
        addedKeys.add(bookmarkKey(old));
        keptFromBaseline.push(old);
      }
      continue;
    }

    // Both sides missing (no match, no tombstone on either side)
    // This can happen if the item was never on this machine
    // Don't add to newState (effectively deleted)
    if (
      !localUnchanged &&
      !localDeleted &&
      !remoteUnchanged &&
      !remoteDeleted
    ) {
      continue;
    }

    // SAFETY: If we reach here, no condition matched - this should not happen
    // To prevent accidental data loss, keep the bookmark and log a warning
    console.warn(
      `[SYNC WARNING] Bookmark "${old.title}" did not match any merge condition. ` +
        `Keeping it to prevent data loss. ` +
        `local: unchanged=${!!localUnchanged} deleted=${!!localDeleted}, ` +
        `remote: unchanged=${!!remoteUnchanged} deleted=${!!remoteDeleted}`,
    );
    newState.push(old);
    addedKeys.add(bookmarkKey(old));
  }

  /**
   * Replace a baseline entry already placed in newState with the copy a side has
   * at the bookmark's current location. Keeps the merge order of newState and
   * lets the following diff report a move instead of delete plus insert.
   */
  function relocatePlaced(old, moved) {
    const at = newState.findIndex((b) => bookmarksEqual(b, old));
    if (at === -1) return false;
    newState[at] = moved;
    addedKeys.delete(bookmarkKey(old));
    addedKeys.add(bookmarkKey(moved));
    return true;
  }

  // Process local additions
  for (const localAdd of localChanges.added) {
    const key = bookmarkKey(localAdd);
    if (addedKeys.has(key)) continue;

    // The baseline already placed this bookmark elsewhere: it moved here, so
    // keep this copy and drop the stale baseline location.
    const superseded = findExact(localAdd, keptFromBaseline);
    if (superseded) {
      const at = newState.indexOf(superseded);
      if (at !== -1) newState.splice(at, 1);
      addedKeys.delete(bookmarkKey(superseded));
    }

    // Check if remote has exact same
    const remoteExact = findExact(localAdd, remoteActive);
    if (remoteExact) {
      newState.push(localAdd);
      addedKeys.add(key);
      continue;
    }

    // Check if remote deleted this (exact tombstone match)
    const remoteTomb = findExact(localAdd, remoteTombstones);
    if (remoteTomb) {
      // Local added, remote has tombstone - local wins (recreated)
      newState.push(localAdd);
      addedKeys.add(key);
      continue;
    }

    // Normal local add
    newState.push(localAdd);
    addedKeys.add(key);
  }

  // Process remote additions
  for (const remoteAdd of remoteChanges.added) {
    const key = bookmarkKey(remoteAdd);
    if (addedKeys.has(key)) continue;

    // Already placed by the baseline or by a local addition of the same bookmark
    if (findExact(remoteAdd, keptFromBaseline)) continue;

    // Check if local deleted this (exact tombstone match)
    const localTomb = findExact(remoteAdd, localTombstones);
    if (localTomb) {
      // Remote added, local has tombstone - remote wins (recreated)
      newState.push(remoteAdd);
      addedKeys.add(key);
      continue;
    }

    // Normal remote add
    newState.push(remoteAdd);
    addedKeys.add(key);
  }

  return { newState };
}

// ============================================
// FOLDER PROTECTION
// ============================================

/**
 * Check if a folder has any content in the given bookmark list
 * @param {Object} folder - The folder bookmark (no url)
 * @param {Array} bookmarks - List of bookmarks to check
 * @returns {boolean} true if folder has content
 */
function folderHasContent(folder, bookmarks) {
  const folderPath = [...folder.path, folder.title];
  return bookmarks.some((bm) => {
    if (isTombstone(bm)) return false;
    return pathStartsWith(bm.path, folderPath);
  });
}

/**
 * Remove folder tombstones from newState if the folder has content
 * This prevents deleting folders that contain new bookmarks
 *
 * @param {Array} newState - The merged state
 * @returns {Array} newState with protected folders converted back to active
 */
function protectFoldersWithContent(newState) {
  const activeBookmarks = getActive(newState);
  const result = [];

  for (const item of newState) {
    // If it's a folder tombstone, check if folder has content
    if (isTombstone(item) && isFolder(item)) {
      if (folderHasContent(item, activeBookmarks)) {
        // Convert tombstone back to active folder
        result.push({
          title: item.title,
          path: item.path,
          index: item.index,
          // No url (it's a folder), no deleted flag
        });
        continue;
      }
    }
    result.push(item);
  }

  return result;
}

// ============================================
// MAIN SYNC FUNCTION
// ============================================

/**
 * Calculate sync changes based on 3 states
 */
function calcSyncChanges(
  oldRemoteState,
  currentLocalState,
  currentRemoteState,
) {
  // Step 1: Merge to get newState
  let { newState } = mergeStates(
    oldRemoteState || [],
    currentLocalState || [],
    currentRemoteState || [],
  );

  // Step 2: Protect folders that have content from deletion
  newState = protectFoldersWithContent(newState);

  // Step 3: Diff currentLocalState vs newState -> localChanges
  const localChanges = diffStates(
    currentLocalState || [],
    newState,
    "LOCAL->newState",
  );

  // Step 4: Diff currentRemoteState vs newState -> remoteChanges
  const remoteChanges = diffStates(
    currentRemoteState || [],
    newState,
    "REMOTE->newState",
  );

  return {
    localChanges,
    remoteChanges,
    newState,
  };
}

// ============================================
// EXPORTS
// ============================================

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    calcSyncChanges,
    diffStates,
    mergeStates,
    categorizeChanges,
    protectFoldersWithContent,
    folderHasContent,
    arraysEqual,
    bookmarkKey,
    match3of4,
    bookmarksEqual,
    bookmarksEqualExact,
    findExact,
    find3of4,
    isTombstone,
    isFolder,
    getActive,
    getTombstones,
    createTombstone,
    calcMove,
    pathStartsWith,
    ROOT_FOLDER_NAMES,
    syncTitle,
    rootFolderId,
    canonicalizeRootNames,
    rootFolderIndex,
    isSyncableEntry,
    normalizeStoredState,
    getBookmarksInFolder,
    findDifferingAttribute,
  };
}

// For eval-based loading in tests
({
  calcSyncChanges,
  diffStates,
  mergeStates,
  categorizeChanges,
  protectFoldersWithContent,
  folderHasContent,
  arraysEqual,
  bookmarkKey,
  match3of4,
  bookmarksEqual,
  bookmarksEqualExact,
  findExact,
  find3of4,
  isTombstone,
  isFolder,
  getActive,
  getTombstones,
  createTombstone,
  calcMove,
  pathStartsWith,
  ROOT_FOLDER_NAMES,
  syncTitle,
  rootFolderId,
  canonicalizeRootNames,
  rootFolderIndex,
  isSyncableEntry,
  normalizeStoredState,
  getBookmarksInFolder,
  findDifferingAttribute,
});
