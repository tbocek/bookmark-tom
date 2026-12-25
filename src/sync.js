/**
 * Bookmark Sync Algorithm - 3-State Design with 3-of-3 Matching
 *
 * States:
 * - oldRemoteState: the baseline, the bookmarks as this browser and WebDAV
 *   agreed on them at the last successful sync (no tombstones)
 * - currentLocalState: Current local bookmarks (includes tombstones)
 * - currentRemoteState: Fresh remote state fetched at sync time (includes tombstones)
 *
 * Internal Logic (3-of-3 matching - ignores index):
 * - Two bookmarks are the "same" if title, url, and path match (index ignored)
 * - This allows index shifts (reordering) to not create "new" bookmarks
 * - Second copies (same title, url, path) are left out when the bookmarks are
 *   read (retrieveLocalBookmarks)
 *
 * Sync Flow:
 * 1. Merge: what each side kept, deleted, moved or added (mergeStates)
 * 2. Protect folders that have content from deletion
 * 3. Merge the order of each folder (orderFolders)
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
 * Identity of a bookmark: title, path and url, not its position. As JSON, so
 * that no title or folder name ("a/b") makes two bookmarks look alike.
 */
function bookmarkKey(bm) {
  return JSON.stringify([bm.title, bm.path || [], bm.url || ""]);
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
 * The entry for the tree root itself (no title, no path) stays. Separators
 * are not synced either; earlier versions wrote them as bookmarks without a
 * title and with the url "data:".
 */
function isSyncableEntry(entry) {
  const path = entry.path || [];
  if (entry.url === "data:" && entry.title === "") return false;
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

/**
 * The baseline after a sync changed the bookmarks here but could not save
 * what it wrote (the write failed or did not happen). What it pulled is on
 * both sides now; left out of the baseline, a deletion of it on another
 * machine would look like an addition here and be pushed back. Local changes
 * not written yet stay out, and so does what failed: the next sync tries it
 * again. Positions stay as they were: the sync may have stopped before it put
 * the folders in order, and a baseline with the new order would make the old
 * one here look like a change to push. The next sync applies the order again.
 *
 * @param {Array} baseline - The baseline the changes were computed from
 * @param {Object} localChanges - The changes the sync made here
 * @param {Array} snapshot - The bookmarks here afterwards
 * @param {Array} failures - The changes Firefox refused ({ title, url, path })
 * @returns {Array}
 */
function baselineAfterApply(baseline, localChanges, snapshot, failures) {
  const failed = new Set(failures.map(bookmarkKey));
  const present = new Set(snapshot.map(bookmarkKey));
  // A deletion that did not happen (refused, or its folder was kept) stays
  const gone = new Set(
    (localChanges.deletions || [])
      .map(bookmarkKey)
      .filter((key) => !present.has(key)),
  );
  const result = baseline.filter((entry) => !gone.has(bookmarkKey(entry)));
  const put = (entry) => {
    const key = bookmarkKey(entry);
    if (failed.has(key)) return;
    const at = result.findIndex((b) => bookmarkKey(b) === key);
    if (at === -1) result.push(entry);
    else result[at] = entry;
  };
  for (const insertion of localChanges.insertions || []) put(insertion);
  return result;
}

function pathStartsWith(path, folderPath) {
  if (!path || !folderPath) return false;
  if (path.length < folderPath.length) return false;
  return folderPath.every((segment, i) => path[i] === segment);
}

// ============================================
// DIFF FUNCTION
// ============================================

/**
 * Calculate changes needed to go from `current` to `target`
 * Uses 3-of-3 matching for identity, detects index changes as updates
 */
function diffStates(current, target) {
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
// MERGE FUNCTION - Calculate newState
// ============================================

/** The active entries of a state by key; of two with the same key the first. */
function byKey(list) {
  const map = new Map();
  for (const entry of getActive(list)) {
    const key = bookmarkKey(entry);
    if (!map.has(key)) map.set(key, entry);
  }
  return map;
}

/** A bookmark's identity without its folder: what a move keeps. */
function placeFreeKey(bm) {
  return JSON.stringify([bm.title, bm.url || ""]);
}

/**
 * One side of the merge (this browser or WebDAV): its entries and what it
 * did to each entry of the baseline.
 */
function mergeSide(state) {
  const active = byKey(state);
  const tombstones = new Set(getTombstones(state).map(bookmarkKey));
  const bookmarks = new Set(
    [...active.values()].filter((bm) => bm.url).map(placeFreeKey),
  );
  return {
    active,
    /**
     * What this side did to baseline entry `old`: "kept" it, "deleted" it
     * (tombstone), "moved" it (no tombstone, but the same bookmark - title and
     * url - is in another folder; folders have no url to prove that), or it is
     * "missing" without a trace.
     */
    statusOf(key, old) {
      if (active.has(key)) return "kept";
      if (tombstones.has(key)) return "deleted";
      if (old.url && bookmarks.has(placeFreeKey(old))) return "moved";
      return "missing";
    },
  };
}

/**
 * Merge 3 states into newState. Per entry of the baseline:
 * - deleted on one side: deleted (if the other side moved it, it lives on at
 *   its new place, an addition of that side)
 * - kept on one side and missing without a trace on the other: kept
 * - moved away on one side: nothing at the old place
 * Additions on either side are kept (this browser's version if both added
 * the same), also over a tombstone: added again after the deletion.
 * Positions are set afterwards (orderFolders).
 */
function mergeStates(oldState, localState, remoteState) {
  const baseline = byKey(oldState);
  const local = mergeSide(localState);
  const remote = mergeSide(remoteState);
  const newState = [];

  for (const [key, old] of baseline) {
    const here = local.statusOf(key, old);
    const there = remote.statusOf(key, old);
    if (here === "deleted" || there === "deleted") {
      newState.push(createTombstone(old));
    } else if (here === "kept") {
      if (there !== "moved") newState.push(local.active.get(key));
    } else if (there === "kept" && here === "missing") {
      newState.push(remote.active.get(key));
    }
  }

  for (const [key, entry] of local.active) {
    if (!baseline.has(key)) newState.push(entry);
  }
  for (const [key, entry] of remote.active) {
    if (!baseline.has(key) && !local.active.has(key)) newState.push(entry);
  }

  return { newState };
}

// ============================================
// ORDER
// ============================================

/** Per folder (by path): the keys of a state's entries in their order. */
function folderOrders(state) {
  const orders = new Map();
  const entries = [...byKey(state)].sort((a, b) => a[1].index - b[1].index);
  for (const [key, entry] of entries) {
    const folder = JSON.stringify(entry.path || []);
    if (!orders.has(folder)) orders.set(folder, []);
    orders.get(folder).push(key);
  }
  return orders;
}

/**
 * The keys of `after` whose order relative to the others of `before` changed:
 * all but the longest run that kept its order. One added or removed above a
 * bookmark shifts its index but is no move.
 */
function movedKeys(before, after) {
  const rank = new Map(before.map((key, i) => [key, i]));
  const common = after.filter((key) => rank.has(key));
  // Longest increasing subsequence of the ranks (patience sorting)
  const tails = [];
  const tailAt = [];
  const previous = [];
  common.forEach((key, i) => {
    const r = rank.get(key);
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tails[mid] < r) lo = mid + 1;
      else hi = mid;
    }
    tails[lo] = r;
    tailAt[lo] = i;
    previous[i] = lo > 0 ? tailAt[lo - 1] : -1;
  });
  const kept = new Set();
  for (let i = tails.length ? tailAt[tails.length - 1] : -1; i !== -1; i = previous[i]) {
    kept.add(common[i]);
  }
  return new Set(common.filter((key) => !kept.has(key)));
}

/**
 * Number the entries of each folder of `newState` in the merged order
 * (0, 1, ...). WebDAV's order is the start: it holds the other machines'
 * moves. What this browser moved or added, or has that WebDAV lacks, goes
 * right after the entry it follows here, or to the end if it comes after
 * everything else here (a bookmark added at the end stays at the end); a move
 * here wins over one there. The root folders keep their fixed positions.
 *
 * @returns {Array} newState with the indexes set (entries copied if changed)
 */
function orderFolders(newState, oldState, localState, remoteState) {
  const baselineOrders = folderOrders(oldState);
  const localOrders = folderOrders(localState);
  const remoteOrders = folderOrders(remoteState);

  const merged = folderOrders(newState);
  const index = new Map();
  for (const [folder, keys] of merged) {
    if (folder === "[]") continue;
    const wanted = new Set(keys);
    const here = (localOrders.get(folder) || []).filter((key) => wanted.has(key));
    const there = (remoteOrders.get(folder) || []).filter((key) => wanted.has(key));
    const before = baselineOrders.get(folder) || [];
    const wasThere = new Set(before);
    const inThere = new Set(there);
    const moved = movedKeys(before, here);
    const placedHere = new Set(
      here.filter((key) => moved.has(key) || !wasThere.has(key) || !inThere.has(key)),
    );

    const order = there.filter((key) => !placedHere.has(key));
    const lastKept = here.findLastIndex((key) => !placedHere.has(key));
    here.forEach((key, i) => {
      if (!placedHere.has(key)) return;
      if (lastKept !== -1 && i > lastKept) {
        order.push(key);
        return;
      }
      // The entry before it here is in `order` already
      const after = i > 0 ? order.indexOf(here[i - 1]) : -1;
      order.splice(after + 1, 0, key);
    });
    // Neither side has it in this folder (a folder kept for its contents)
    const placed = new Set(order);
    for (const key of keys) {
      if (!placed.has(key)) order.push(key);
    }
    order.forEach((key, i) => index.set(key, i));
  }

  return newState.map((entry) => {
    if (isTombstone(entry)) return entry;
    const at = index.get(bookmarkKey(entry));
    return at === undefined || at === entry.index ? entry : { ...entry, index: at };
  });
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

  // Step 3: The merged order of each folder
  newState = orderFolders(
    newState,
    oldRemoteState || [],
    currentLocalState || [],
    currentRemoteState || [],
  );

  // Step 4: Diff currentLocalState vs newState -> localChanges
  const localChanges = diffStates(currentLocalState || [], newState);

  // Step 5: Diff currentRemoteState vs newState -> remoteChanges
  const remoteChanges = diffStates(currentRemoteState || [], newState);

  return {
    localChanges,
    remoteChanges,
    newState,
  };
}

// ============================================
// EXPORTS
// ============================================

// For eval-based loading in tests
({
  calcSyncChanges,
  diffStates,
  mergeStates,
  movedKeys,
  orderFolders,
  protectFoldersWithContent,
  folderHasContent,
  arraysEqual,
  bookmarkKey,
  bookmarksEqual,
  isTombstone,
  isFolder,
  getActive,
  getTombstones,
  createTombstone,
  pathStartsWith,
  ROOT_FOLDER_NAMES,
  syncTitle,
  rootFolderId,
  canonicalizeRootNames,
  rootFolderIndex,
  isSyncableEntry,
  normalizeStoredState,
  baselineAfterApply,
});
