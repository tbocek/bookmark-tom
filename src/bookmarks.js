/**
 * Browser bookmark operations
 * Functions for reading, modifying, and managing local bookmarks
 *
 * Note: Uses the comparisons (arraysEqual, bookmarkKey, byKey, folderKey,
 * isFolder, placeFreeKey, movedKeys) and the root folder helpers from sync.js
 * (loaded first via manifest). Root folders always go by the names the sync
 * uses (syncTitle), never by the translated names Firefox shows.
 *
 * Folders without a name are not synced, nor is anything inside them: a path
 * cannot name such a folder, so its contents would end up in the folder
 * above on the other machines. Separators are not synced either: they all
 * look alike, so the sync cannot tell one from another.
 */

// ============================================
// THE SYNC'S OWN CHANGES
// ============================================

// Firefox reports every bookmark change as an event, the sync's own changes
// included. Each change the sync makes is registered here before it is made,
// and the bookmark listeners take its event out again, so they record only
// the changes the user makes - also while a sync is applying its own.
//
// Firefox sends the event before it answers the call. A registration whose
// event never comes (a change that changed nothing) is dropped
// OWN_EVENT_GRACE_MS after the call returned.
const OWN_EVENT_GRACE_MS = 1000;
let ownEvents = [];

function normalizeUrl(url) {
  if (!url) return undefined;
  try {
    return new URL(url).href;
  } catch (e) {
    return url;
  }
}

function isOwnEvent(expected, type, id, info) {
  if (expected.type !== type) return false;
  if (type === "changed") return expected.id === id && expected.title === info.title;
  if (expected.id !== undefined) return expected.id === id;
  // A new bookmark has no id until the call returns
  return (
    expected.parentId === info.parentId &&
    expected.title === (info.title || "") &&
    expected.url === normalizeUrl(info.url)
  );
}

/**
 * Is this bookmark event one of the sync's own changes? Each registered
 * change matches one event.
 * @param {string} type - "created", "changed", "moved" or "removed"
 */
function takeOwnEvent(type, id, info) {
  const now = Date.now();
  ownEvents = ownEvents.filter((expected) => expected.expiresAt > now);
  const at = ownEvents.findIndex((expected) =>
    isOwnEvent(expected, type, id, info),
  );
  if (at === -1) return false;
  ownEvents.splice(at, 1);
  return true;
}

/**
 * Make a change to the bookmarks and register the events it causes as the
 * sync's own.
 * @param {Array<Object>} expected - One entry per event: { type, id }, with
 *   the new title for "changed", or, for a new bookmark,
 *   { type: "created", parentId, title, url }
 * @param {Function} change - Calls the bookmarks API
 */
async function ownChange(expected, change) {
  const entries = expected.map((e) => ({ ...e, expiresAt: Infinity }));
  ownEvents.push(...entries);
  try {
    const result = await change();
    const expiresAt = Date.now() + OWN_EVENT_GRACE_MS;
    for (const entry of entries) {
      if (entry.type === "created" && result) entry.id = result.id;
      entry.expiresAt = expiresAt;
    }
    return result;
  } catch (error) {
    // Nothing changed, so no event comes
    ownEvents = ownEvents.filter((e) => !entries.includes(e));
    throw error;
  }
}

/** Is the event of a change the sync made to `id` still to come? */
function isEventDue(type, id) {
  return ownEvents.some((expected) => expected.type === type && expected.id === id);
}

/**
 * The bookmarks API for changes the sync makes (see takeOwnEvent). Each
 * change is in the id map once the call returns: the event usually put it
 * there already, and the lookups of the next change depend on it. Once the
 * event came, the map stays as it is: the user may have moved or renamed the
 * bookmark again since.
 */
const ownBookmarks = {
  async create(props) {
    const expected = {
      type: "created",
      parentId: props.parentId,
      title: props.title || "",
      url: normalizeUrl(props.url),
    };
    const node = await ownChange([expected], () => browser.bookmarks.create(props));
    if (node && !idMap[node.id]) {
      updateIdMap(idMap, "created", node.id, { ...props, ...node });
    }
    return node;
  },
  async move(id, destination) {
    const node = await ownChange([{ type: "moved", id }], () =>
      browser.bookmarks.move(id, destination),
    );
    const { parentId } = destination;
    if (isEventDue("moved", id) && parentId && idMap[id]?.parentId !== parentId) {
      updateIdMap(idMap, "moved", id, destination);
    }
    return node;
  },
  /** Only to another title: without a change Firefox sends no event. */
  async rename(id, title) {
    await ownChange([{ type: "changed", id, title }], () =>
      browser.bookmarks.update(id, { title }),
    );
    if (isEventDue("changed", id)) updateIdMap(idMap, "changed", id, { title });
  },
  async remove(id) {
    await ownChange([{ type: "removed", id }], () => browser.bookmarks.remove(id));
    if (idMap[id]) updateIdMap(idMap, "removed", id, {});
  },
};

// ============================================
// WHAT THE SYNC READS
// ============================================

function isSeparator(node) {
  return node.type === "separator";
}

/**
 * The key of a node inside a folder (not a root folder), or null if the sync
 * does not read it: a separator, or a folder without a name.
 */
function childKey(node) {
  if (isSeparator(node)) return null;
  const title = syncTitle(node);
  if (!node.url && title === "") return null;
  return placeFreeKey({ title, url: node.url });
}

/**
 * The children of one folder the sync reads, in order (see
 * retrieveLocalBookmarks): no separators, no folders without a name, and of
 * two copies (same title and url) only the first.
 */
function syncedChildren(children) {
  const seen = new Set();
  return children.filter((node) => {
    const key = childKey(node);
    if (key === null || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Firefox's position for the sync's position `index` in folder `parentId`.
 * The sync counts only what it reads (syncedChildren), so a bookmark goes
 * right before the one at that position and separators stay where they are.
 *
 * @param {string|null} [movingId] - The bookmark being moved, if any
 * @returns {Promise<number|undefined|null>} undefined: at the end; null: the
 *   moving bookmark is at that position already
 */
async function firefoxIndex(parentId, index, movingId = null) {
  if (typeof index !== "number") return undefined;
  const children = await browser.bookmarks.getChildren(parentId);
  if (movingId && syncedChildren(children)[index]?.id === movingId) {
    return null;
  }
  const others = children.filter((child) => child.id !== movingId);
  const next = syncedChildren(others)[index];
  return next ? others.indexOf(next) : undefined;
}

/** The `index` property for a create or move (none: at the end). */
function atIndex(index) {
  return index === undefined ? {} : { index };
}

// ============================================
// ID MAP: the bookmarks as they were before each event
// ============================================

// Events tell only what changed: a removed folder does not list its
// contents, a renamed bookmark does not tell its old title. The id map holds
// every bookmark by id with its sync path; the listeners read the old state
// from it and then bring it up to date, synchronously, as each event arrives.
// Entry: { id, title, url, type, index, parentId, path }. `path` is null for
// everything inside a folder without a name.

/** The sync path of what is inside `entry`, or null if it is not synced. */
function idMapChildPath(entry) {
  if (!entry || entry.path === null) return null;
  if (entry.parentId === undefined) return []; // the tree root
  if (entry.title === "") return null; // a folder without a name
  return [...entry.path, entry.title];
}

/** Is `entry` one of the bookmarks the sync knows? */
function isSyncedEntry(entry) {
  return (
    entry.path !== null &&
    entry.parentId !== undefined &&
    !Object.hasOwn(ROOT_FOLDER_NAMES, entry.id) &&
    !isSeparator(entry) &&
    Boolean(entry.url || entry.title !== "")
  );
}

/** Build the id map from browser.bookmarks.getTree(). */
function buildIdMap(tree) {
  const map = {};
  const walk = (node, parentId, path) => {
    map[node.id] = {
      id: node.id,
      title: syncTitle(node) || "",
      url: node.url,
      type: node.type,
      index: node.index,
      parentId,
      path,
    };
    for (const child of node.children || []) {
      walk(child, node.id, idMapChildPath(map[node.id]));
    }
  };
  for (const root of tree) {
    walk(root, root.parentId, []);
  }
  return map;
}

// Per id map: its ids by title and url, and by folder, so that lookups and
// folder events need not go through every bookmark. Built when first needed
// and kept up to date by updateIdMap.
const mapIndexes = new WeakMap();

/** The indexes of `map`: { byName, byParent }, key -> Set of ids. */
function indexesOf(map) {
  if (!mapIndexes.has(map)) {
    mapIndexes.set(map, { byName: new Map(), byParent: new Map() });
    for (const id in map) indexEntry(map, map[id]);
  }
  return mapIndexes.get(map);
}

function indexEntry(map, entry) {
  const indexes = mapIndexes.get(map);
  if (!indexes) return;
  const add = (index, key) => {
    if (!index.has(key)) index.set(key, new Set());
    index.get(key).add(entry.id);
  };
  add(indexes.byName, placeFreeKey(entry));
  add(indexes.byParent, entry.parentId);
}

function unindexEntry(map, entry) {
  const indexes = mapIndexes.get(map);
  if (!indexes) return;
  indexes.byName.get(placeFreeKey(entry))?.delete(entry.id);
  indexes.byParent.get(entry.parentId)?.delete(entry.id);
}

/** The ids of the id map with this title and url ("" for folders) at `path`. */
function idsAt(title, url, path) {
  const named = indexesOf(idMap).byName.get(placeFreeKey({ title, url })) || [];
  return [...named].filter((id) => arraysEqual(idMap[id].path, path));
}

/** The ids of everything inside folder `id`, at any depth. */
function idMapDescendants(map, id) {
  const { byParent } = indexesOf(map);
  const result = [...(byParent.get(id) || [])];
  for (let i = 0; i < result.length; i++) {
    for (const child of byParent.get(result[i]) || []) result.push(child);
  }
  return result;
}

/** Recompute the paths inside folder `id` after it was renamed or moved. */
function refreshPathsInside(map, id) {
  for (const descendant of idMapDescendants(map, id)) {
    const entry = map[descendant];
    entry.path = idMapChildPath(map[entry.parentId]);
  }
}

function syncedCopy(entry, index = entry.index) {
  return { title: entry.title, url: entry.url, path: entry.path, index };
}

/**
 * What a user change takes away from the sync's view of this browser: the
 * bookmarks and folders it removes, renames or moves away, as they were
 * before. These need tombstones; without one the next sync would bring them
 * back from WebDAV. Read before the event is applied to the map.
 *
 * @param {Object} map - The id map before the event
 * @param {string} type - "created", "changed", "moved" or "removed"
 * @param {string} id - The bookmark the event is about
 * @param {Object} info - The event's details
 * @returns {Array<{title, url, path, index}>}
 */
function entriesRemovedBy(map, type, id, info) {
  const entry = map[id];
  const withContents = (old, index) => {
    if (!isSyncedEntry(old)) return [];
    const removed = [syncedCopy(old, index)];
    if (!old.url) {
      for (const descendant of idMapDescendants(map, id)) {
        if (isSyncedEntry(map[descendant])) {
          removed.push(syncedCopy(map[descendant]));
        }
      }
    }
    return removed;
  };

  switch (type) {
    case "changed": {
      if (!entry) return [];
      const titleChanged =
        info.title !== undefined && info.title !== entry.title;
      const urlChanged = info.url !== undefined && info.url !== entry.url;
      if (!titleChanged && !urlChanged) return [];
      // A renamed folder changes the path of everything inside it
      return titleChanged ? withContents(entry) : withContents(entry).slice(0, 1);
    }
    case "moved":
      // A new position in the same folder: the sync ignores positions for
      // identity, so nothing is taken away
      if (!entry || info.parentId === info.oldParentId) return [];
      return withContents(entry, info.oldIndex);
    case "removed": {
      if (entry) return withContents(entry);
      // Not in the map: what the event itself tells
      const path = idMapChildPath(map[info.parentId]);
      const node = { ...info.node, id, parentId: info.parentId, path };
      return path && isSyncedEntry(node) ? [syncedCopy(node)] : [];
    }
    default:
      return [];
  }
}

/** Bring the id map up to date with one event. */
function updateIdMap(map, type, id, info) {
  const entry = map[id];
  switch (type) {
    case "created":
      if (entry) unindexEntry(map, entry);
      map[id] = {
        id,
        title: info.title || "",
        url: info.url,
        type: info.type,
        index: info.index,
        parentId: info.parentId,
        path: idMapChildPath(map[info.parentId]),
      };
      indexEntry(map, map[id]);
      break;
    case "changed":
      if (!entry) break;
      unindexEntry(map, entry);
      if (info.url !== undefined) entry.url = info.url;
      if (
        info.title !== undefined &&
        info.title !== entry.title &&
        !Object.hasOwn(ROOT_FOLDER_NAMES, id)
      ) {
        entry.title = info.title;
        if (!entry.url) refreshPathsInside(map, id);
      }
      indexEntry(map, entry);
      break;
    case "moved": {
      if (!entry) break;
      const sameFolder = entry.parentId === info.parentId;
      unindexEntry(map, entry);
      entry.parentId = info.parentId;
      entry.index = info.index;
      indexEntry(map, entry);
      // In the same folder every path stays as it is
      if (sameFolder) break;
      entry.path = idMapChildPath(map[info.parentId]);
      if (!entry.url) refreshPathsInside(map, id);
      break;
    }
    case "removed":
      if (!entry) break;
      for (const gone of [id, ...(entry.url ? [] : idMapDescendants(map, id))]) {
        unindexEntry(map, map[gone]);
        delete map[gone];
      }
      break;
  }
}

// Every bookmark of this browser by id. Read at startup, at the start of
// each step of a sync and after it (loadIdMap), and kept up to date by every
// event, the sync's own included (recordBookmarkEvent).
let idMap = {};
// Events that arrive while the map is being read, to apply them again to
// the new map; null when no read is running
let eventsWhileLoading = null;

/**
 * Read the id map from the bookmarks. Events that arrive meanwhile may or
 * may not be in what is read; each sets a final state (a title, a place,
 * gone), so applying them again to the new map is harmless.
 *
 * Firefox can answer the read with a change of the user's up to 2 ms before
 * it sends the event of that change (measured in Firefox 162). With the new
 * map in place, the event would find the bookmark already changed: no
 * tombstone for its old name, and a sync about to write would not see that
 * the user changed something. For changes made through the bookmarks API
 * the event was there by the answer to one more call, so the old map stays
 * until then. That narrows the gap, it does not close it: Firefox may take
 * longer to report changes it applies in other ways (its own Sync).
 * @returns {Promise<Array>} the tree it was read from (getTree)
 */
async function loadIdMap() {
  eventsWhileLoading = [];
  try {
    const tree = await browser.bookmarks.getTree();
    try {
      await browser.bookmarks.get(tree[0].id);
    } catch (error) {
      // Only the round trip to Firefox counts, not the answer
    }
    const map = buildIdMap(tree);
    for (const [type, id, info] of eventsWhileLoading) {
      updateIdMap(map, type, id, info);
    }
    idMap = map;
    return tree;
  } finally {
    eventsWhileLoading = null;
  }
}

/**
 * Bring the id map up to date with a bookmark event, when it arrives and
 * before anything else can change the map or the bookmarks.
 * @param {string} type - "created", "changed", "moved" or "removed"
 * @returns {Array|null} null for a change of the sync's own (takeOwnEvent);
 *   for one of the user's, what it takes away from the sync
 *   (entriesRemovedBy)
 */
function recordBookmarkEvent(type, id, info) {
  const own = takeOwnEvent(type, id, info);
  const removed = own ? null : entriesRemovedBy(idMap, type, id, info);
  updateIdMap(idMap, type, id, info);
  if (eventsWhileLoading) eventsWhileLoading.push([type, id, info]);
  return removed;
}

/**
 * The id of the folder at sync path `path` (the tree root for []), or null.
 * A bookmark is never taken for a folder, nor is anything inside a folder
 * without a name; of two folders with the same name, the first found.
 */
function folderIdAt(path) {
  if (path.length === 0) {
    for (const id in idMap) {
      if (idMap[id].parentId === undefined) return id;
    }
    return null;
  }
  return idsAt(path[path.length - 1], "", path.slice(0, -1))[0] || null;
}

/**
 * The ids of the bookmarks with this url and title at sync path `path`: more
 * than one if there are copies.
 */
function bookmarkIdsAt(url, title, path) {
  return url ? idsAt(title, url, path) : [];
}

/**
 * The id of the folder at `path`, creating missing folders below the root
 * folder it starts with.
 * @throws {Error} if `path` does not start with a root folder
 */
async function ensureFolder(path) {
  const found = folderIdAt(path);
  if (found) return found;
  if (path.length <= 1) throw unknownRootError(path[0]);
  const parentId = await ensureFolder(path.slice(0, -1));
  const folder = await ownBookmarks.create({
    parentId,
    title: path[path.length - 1],
  });
  return folder.id;
}

// ============================================
// READ OPERATIONS
// ============================================

/**
 * This browser's translated root folder names that differ from the names the
 * sync uses. Empty in an English Firefox.
 * @param {Array} tree - browser.bookmarks.getTree()
 * @returns {Object} translated name -> sync name
 */
function rootNameMap(tree) {
  const roots = (tree && tree[0] && tree[0].children) || [];
  const map = {};
  for (const root of roots) {
    const name = syncTitle(root);
    if (root.title && root.title !== name) {
      map[root.title] = name;
    }
  }
  return map;
}

/**
 * Recursively retrieve bookmarks in flat format with paths.
 *
 * Left out: separators, folders without a name with everything inside, and
 * second copies (same title and url at the same path; what is inside a second
 * folder is read as if it were in the first). An index counts only what is
 * read, so machines with different separators agree on positions. Root
 * folders get their fixed positions (rootFolderIndex).
 */
function retrieveLocalBookmarks(bookmarks) {
  const results = [];
  // Per path: the keys read there; their number is the next index
  const readAt = new Map();

  const walk = (nodes, path) => {
    const pathKey = JSON.stringify(path);
    if (!readAt.has(pathKey)) readAt.set(pathKey, new Set());
    const read = readAt.get(pathKey);

    for (const node of nodes) {
      const title = syncTitle(node);
      // At the top: the tree root (no name) and the root folders
      const top = path.length === 0;
      const key = top ? placeFreeKey({ title, url: node.url }) : childKey(node);
      if (key === null) continue;

      if (!read.has(key)) {
        const rootIndex = rootFolderIndex(node.id);
        const entry = {
          title,
          index: !top ? read.size : rootIndex === -1 ? node.index : rootIndex,
          path,
        };
        if (node.url) entry.url = node.url;
        read.add(key);
        results.push(entry);
      }

      if (node.children) {
        walk(node.children, title === "" ? [] : [...path, title]);
      }
    }
  };

  walk(bookmarks, []);
  return results;
}

/**
 * Get a snapshot of all local bookmarks
 */
async function getLocalBookmarksSnapshot() {
  const bookmarkTreeNodes = await browser.bookmarks.getTree();
  return retrieveLocalBookmarks(bookmarkTreeNodes);
}

/**
 * The error for a path that starts with a folder this browser does not have
 * at the top level. Usually a file from a machine whose Firefox runs in
 * another language and whose copy of this extension is older.
 */
function unknownRootError(name) {
  return new Error(
    `"${name}" is not a top-level bookmark folder in this browser ` +
      "(a machine with Firefox in another language may still run an older version of this extension)",
  );
}

// ============================================
// WRITE OPERATIONS
// ============================================

/**
 * A local change that could not be applied, in a form the popup and the
 * confirmation page can show (and storage can hold).
 * @param {string} action - "add", "delete", "move", "change" or "reorder"
 */
function applyFailure(action, bookmark, error) {
  return {
    action,
    title: bookmark.title || "",
    url: bookmark.url,
    path: bookmark.path || [],
    error: (error && error.message) || String(error),
  };
}

/**
 * Create `item` (a bookmark or folder of a sync state) at its path unless it
 * is already there.
 * @throws {Error} if Firefox refuses it or its path does not start with a
 *   root folder
 */
async function ensureLocalBookmark(item) {
  if (item.url) {
    if (bookmarkIdsAt(item.url, item.title, item.path).length > 0) return;
  } else {
    // The tree root, or a folder that is there
    if (item.path.length === 0 && item.title === "") return;
    if (folderIdAt([...item.path, item.title])) return;
    // Nothing can be created at the top level; the root folders exist
    if (item.path.length === 0) throw unknownRootError(item.title);
  }
  const parentId = await ensureFolder(item.path);
  await ownBookmarks.create({
    parentId,
    title: item.title,
    ...(item.url ? { url: item.url } : {}),
    ...atIndex(await firefoxIndex(parentId, item.index)),
  });
}

/**
 * Pair deletions and insertions of the same url: the sync reports a move or a
 * new title as delete + insert, but moving or renaming the bookmark keeps its
 * id, date added, tags and keyword (Firefox drops those with the last bookmark
 * of a url). Of several, the one with the same title goes first (a move), then
 * the one in the same folder (a new title), then any (both). Folders have
 * no url to pair them by; see moveFolders.
 *
 * @returns {{ moves: Array<{from: Object, to: Object}>, deletions: Array, insertions: Array }}
 */
function pairMoves(deletions, insertions) {
  const remainingDeletions = [...deletions];
  let remainingInsertions = [...insertions];
  const moves = [];

  for (const same of [
    (del, ins) => del.title === ins.title,
    (del, ins) => arraysEqual(del.path, ins.path),
    () => true,
  ]) {
    remainingInsertions = remainingInsertions.filter((ins) => {
      const at = remainingDeletions.findIndex(
        (del) => ins.url && del.url === ins.url && same(del, ins),
      );
      if (at === -1) return true;
      moves.push({ from: remainingDeletions.splice(at, 1)[0], to: ins });
      return false;
    });
  }

  return {
    moves,
    deletions: remainingDeletions,
    insertions: remainingInsertions,
  };
}

/**
 * Move a bookmark from `move.from` to `move.to` (title, path and index).
 * Copies are one bookmark to the sync: the first moves, the others go as with
 * a deletion.
 * @returns {Promise<boolean>} false if the bookmark could not be found
 */
async function moveBookmark(move) {
  const [id, ...copies] = bookmarkIdsAt(move.from.url, move.from.title, move.from.path);
  if (!id) return false;

  await removeCopies(copies);
  await moveTo(id, move);
  return true;
}

/**
 * Give bookmark or folder `id` the path, index and title of `to`. The title
 * last: Firefox can refuse the move (the folder is gone), and one renamed but
 * not moved would look like another one added here.
 */
async function moveTo(id, { from, to }) {
  const parentId = await ensureFolder(to.path);
  const index = await firefoxIndex(parentId, to.index, id);
  if (index !== null) {
    await ownBookmarks.move(id, { parentId, ...atIndex(index) });
  }
  if (to.title !== from.title) await ownBookmarks.rename(id, to.title);
}

/**
 * Rename or move the folders another machine renamed or moved. The merge
 * reports each as a deletion and an insertion, of the folder and of all that
 * is in it. Moving the bookmarks over to a new folder would lose what the
 * sync does not know: separators, folders without a name, the date added.
 *
 * A folder has no url to tell that it is the same one, but its contents do:
 * it holds a bookmark, and everything the sync knows in it is an insertion at
 * the same place in the new folder. So this only does what the changes ask
 * for. A folder where something differs is left to them.
 *
 * @param {Array} deletions
 * @param {Array} insertions
 * @param {Object} steps - From modifyLocalBookmarks: `interrupted`; `add`,
 *   which makes the insertions given; `made`, which records a deletion and an
 *   insertion as done
 */
async function moveFolders(deletions, insertions, { interrupted, add, made }) {
  const deleted = byKey(deletions);
  const wanted = byKey(insertions);
  // Outer folders first: what is in them moves along
  const folders = deletions
    .filter((del) => isFolder(del) && del.path.length > 0)
    .sort((a, b) => a.path.length - b.path.length);
  const waited = new Set();

  for (const from of folders) {
    if (interrupted()) return;
    const [id, copy] = idsAt(from.title, "", from.path);
    if (!id || copy) continue;
    const inside = idMapDescendants(idMap, id)
      .map((inner) => idMap[inner])
      .filter(isSyncedEntry);
    if (!inside.some((entry) => entry.url)) continue;

    const depth = from.path.length + 1;
    const keyIn = (to, entry) =>
      bookmarkKey({ ...entry, path: [...to.path, to.title, ...entry.path.slice(depth)] });
    const isHere = (folder) => folderIdAt([...folder.path, folder.title]) !== null;
    // isHere last: it is slow where many folders have the same name
    const to = insertions.find(
      (ins) =>
        isFolder(ins) &&
        ins.path.length > 0 &&
        inside.every((entry) => wanted.has(keyIn(ins, entry))) &&
        !isHere(ins),
    );
    if (!to) continue;

    // The new folders it goes into. One may be a folder that was renamed and
    // whose turn is still to come: this one waits until the others are done.
    const parents = to.path
      .map((title, i) => wanted.get(bookmarkKey({ title, path: to.path.slice(0, i) })))
      .filter((parent) => parent && !isHere(parent));
    if (parents.length > 0 && !waited.has(from)) {
      waited.add(from);
      folders.push(from);
      continue;
    }
    // Recorded like any other insertion
    await add(parents);
    if (interrupted()) return;

    // Looked up now: the move changes the paths in the id map
    const changes = inside.map((entry) => [
      deleted.get(bookmarkKey(entry)),
      wanted.get(keyIn(to, entry)),
    ]);
    try {
      await moveTo(id, { from, to });
      for (const [deletion, insertion] of [[from, to], ...changes]) made(deletion, insertion);
    } catch (error) {
      console.error("Error moving folder, moving what is in it instead:", from, error);
    }
  }
}

/**
 * Apply deletions and insertions to local bookmarks. A deletion and an
 * insertion of the same url are applied as one move (see pairMoves).
 *
 * Bookmarks are deleted first, then bookmarks and folders are added and
 * moved, and folders are deleted last: a bookmark moving out of a deleted
 * folder has left it by then. One that could not leave keeps the folder;
 * Firefox removes no folder that holds something. Folders renamed or moved
 * on another machine move as a whole (moveFolders), once what goes elsewhere
 * has left them.
 *
 * Each change is applied on its own: one that fails (Firefox refuses it, its
 * folder cannot be found) is recorded and the others still run. A bookmark
 * that is already where the sync wants it (deleted, or present) is not a
 * failure. Bookmarks and folders are found through the id map, read first.
 *
 * @param {Array} delBookmarks - Bookmarks to delete
 * @param {Array} insBookmarks - Bookmarks to insert
 * @param {Object} [options]
 * @param {Function} [options.interrupted] - True once the user changed
 *   bookmarks: stop, so that nothing undoes their change
 * @param {Object} [options.done] - Filled with the changes that were made, or
 *   were so already: { deletions, insertions }. Not in it: what failed, and
 *   what a stop left out.
 * @returns {Promise<Array>} the changes that failed (see applyFailure)
 */
async function modifyLocalBookmarks(
  delBookmarks,
  insBookmarks,
  { interrupted = () => false, done = { deletions: [], insertions: [] } } = {},
) {
  await loadIdMap();
  const failures = [];
  // Done, or an insertion or move that was tried and failed
  const handled = new Set();
  const made = (deletion, insertion) => {
    if (deletion) done.deletions.push(deletion);
    if (insertion) done.insertions.push(insertion);
    handled.add(deletion).add(insertion);
  };

  // Insertions and moves: folders before what they hold, so that a sync that
  // stops has recorded each folder it made. Then by target index (ascending),
  // so that most land at their place right away; arrangeFolders sets the
  // final order. A move lands in its target folder exactly like an insertion.
  const addOrMove = async (moves, insertions) => {
    const steps = [
      ...insertions.map((ins) => ({ target: ins })),
      ...moves.map((move) => ({ target: move.to, move })),
    ].sort(
      (a, b) =>
        (a.target.path || []).length - (b.target.path || []).length ||
        a.target.index - b.target.index,
    );
    for (const { target: insBookmark, move } of steps) {
      if (interrupted()) return;
      handled.add(move?.from).add(insBookmark);
      try {
        // A move whose bookmark is gone is created at the target instead
        if (!move || !(await moveBookmark(move))) {
          await ensureLocalBookmark(insBookmark);
        }
        made(move?.from, insBookmark);
      } catch (error) {
        console.error("Error adding or moving bookmark:", insBookmark, error);
        failures.push(applyFailure(move ? "move" : "add", insBookmark, error));
      }
    }
  };

  let { moves, deletions, insertions } = pairMoves(delBookmarks, insBookmarks);

  // Bookmarks. Copies are one bookmark to the sync: remove them all. None:
  // already gone. One the user just moved or removed stays as the user left
  // it; their change stops the sync.
  for (const del of deletions.filter((entry) => entry.url)) {
    if (interrupted()) return failures;
    try {
      if (await removeCopies(bookmarkIdsAt(del.url, del.title, del.path))) made(del);
    } catch (error) {
      console.error("Error deleting bookmark:", del, error);
      failures.push(applyFailure("delete", del, error));
    }
  }

  // Folders renamed or moved on another machine, once what it moved out of
  // them has left
  const oldFolders = new Set(deletions.filter(isFolder).map(folderKey));
  const leaves = ({ from, to }) =>
    oldFolders.has(JSON.stringify(from.path)) && folderIdAt(to.path);
  await addOrMove(moves.filter(leaves), []);
  const add = (list) => addOrMove([], list);
  await moveFolders(delBookmarks, insBookmarks, { interrupted, add, made });

  // The rest, paired anew without what the folders took along. That leaves no
  // bookmark to delete, unless Firefox refused a change: then nothing is
  // written, and the next sync deletes it.
  const left = (list) => list.filter((entry) => !handled.has(entry));
  ({ moves, deletions, insertions } = pairMoves(left(delBookmarks), left(insBookmarks)));
  await addOrMove(moves, insertions);

  for (const del of deletions.filter((entry) => !entry.url)) {
    if (interrupted()) return failures;
    // Top-level folders belong to Firefox and cannot be deleted
    if (del.path.length === 0) {
      console.warn("Top-level folders cannot be deleted:", del);
      continue;
    }
    try {
      const id = folderIdAt([...del.path, del.title]);
      if (!id) {
        // Already gone
        made(del);
        continue;
      }
      // Its synced contents are gone or moved out. What is left would go with
      // it without anyone deciding so: a bookmark Firefox did not let move
      // out (reported above), bookmarks in folders without a name (never
      // synced), or put there while this sync runs.
      if (await holdsBookmarks(id)) {
        console.warn("Folder kept, it still holds bookmarks:", del);
        continue;
      }
      await removeEmptyFolder(id);
      made(del);
    } catch (error) {
      console.error("Error deleting folder:", del, error);
      failures.push(applyFailure("delete", del, error));
    }
  }

  return failures;
}

/**
 * Remove bookmark `id` if Firefox still has it in folder `parentId`, with the
 * title and url it is removed for (`key`, see childKey). Right after the
 * user moved, renamed or changed it, its event may not have arrived yet: the
 * id map and the folder read a moment ago still show it as it was, and
 * removing it would delete the bookmark the user just put somewhere else or
 * just edited. Firefox cannot be told to remove it only if it is unchanged,
 * so a change between this look and the removal still goes unseen.
 * @returns {Promise<boolean>} false if it is something or somewhere else
 *   now, or gone
 */
async function removeIfUnchanged(id, parentId, key) {
  if (!(await isUnchanged(id, parentId, key))) return false;
  await ownBookmarks.remove(id);
  return true;
}

/** Does Firefox still have `id` in folder `parentId`, as `key` (childKey)? */
async function isUnchanged(id, parentId, key) {
  try {
    const [node] = await browser.bookmarks.get(id);
    return Boolean(node) && node.parentId === parentId && childKey(node) === key;
  } catch (error) {
    return false; // gone
  }
}

/**
 * Remove the copies `ids` of a bookmark, each only if Firefox still has it as
 * the id map has it now (see removeIfUnchanged). The map is read before
 * anything is removed: read later, it could already show a copy the user
 * moved or changed meanwhile as it is now.
 * @returns {Promise<boolean>} false if one is something or somewhere else
 *   now, or gone
 */
async function removeCopies(ids) {
  const copies = ids.map((id) => [id, idMap[id].parentId, childKey(idMap[id])]);
  let all = true;
  for (const [id, parentId, key] of copies) {
    if (!(await removeIfUnchanged(id, parentId, key))) all = false;
  }
  return all;
}

/** Does folder `id` hold a bookmark anywhere inside (separators aside)? */
async function holdsBookmarks(id) {
  for (const child of await browser.bookmarks.getChildren(id)) {
    if (isSeparator(child)) continue;
    if (child.url || (await holdsBookmarks(child.id))) return true;
  }
  return false;
}

/**
 * Remove folder `id` with what is left in it after holdsBookmarks: separators
 * and empty folders. Not removeTree: Firefox does not remove a folder that is
 * not empty, so a bookmark the user drops in meanwhile keeps the folder.
 */
async function removeEmptyFolder(id) {
  for (const child of await browser.bookmarks.getChildren(id)) {
    if (isSeparator(child)) await ownBookmarks.remove(child.id);
    else if (!child.url) await removeEmptyFolder(child.id);
  }
  await ownBookmarks.remove(id);
}

/**
 * Put what is in each folder into the order of `target` (the merged state).
 * Changes applied one at a time leave the order off: moving items one by one
 * shifts the ones in between, and a folder created for its contents lands at
 * the end. Only what is out of order moves - all but the longest run that is
 * in order already (movedKeys) - each right before the entry that follows it
 * in `target`. Folders in order are left alone, and so are the root folders
 * (Firefox does not let them move). Entries of `target` missing here (a
 * change that failed) are skipped; entries here that `target` lacks stay
 * where they are.
 *
 * @param {Array} target - The merged state (active entries and tombstones)
 * @param {Function} [interrupted] - See modifyLocalBookmarks
 * @returns {Promise<Array>} the moves that failed (see applyFailure)
 */
async function arrangeFolders(target, interrupted = () => false) {
  const failures = [];
  const byPath = (entries) => {
    const groups = new Map();
    for (const entry of entries) {
      if (entry.deleted || (entry.path || []).length === 0) continue;
      const pathKey = JSON.stringify(entry.path);
      if (!groups.has(pathKey)) groups.set(pathKey, []);
      groups.get(pathKey).push(entry);
    }
    return groups;
  };
  // The bookmarks, and the id map the folders are found in, as they are now
  const here = byPath(retrieveLocalBookmarks(await loadIdMap()));

  for (const [pathKey, wanted] of byPath(target)) {
    const current = (here.get(pathKey) || [])
      .sort((a, b) => a.index - b.index)
      .map(placeFreeKey);
    const present = new Set(current);
    const order = wanted
      .sort((a, b) => a.index - b.index)
      .map(placeFreeKey)
      .filter((key) => present.has(key));
    const moved = movedKeys(order, current);
    if (moved.size === 0) continue;

    const folderId = folderIdAt(JSON.parse(pathKey));
    if (!folderId) continue;
    // From the end: the entry each one goes before is in place already
    for (let i = order.length - 1; i >= 0; i--) {
      if (!moved.has(order[i])) continue;
      if (interrupted()) return failures;
      try {
        const children = await browser.bookmarks.getChildren(folderId);
        const synced = syncedChildren(children);
        const at = synced.findIndex((child) => childKey(child) === order[i]);
        if (at === -1) continue;
        // None after it: at the end
        const next = synced.find((child) => childKey(child) === order[i + 1]);
        const others = children.filter((child) => child.id !== synced[at].id);
        const index = next ? others.indexOf(next) : undefined;
        await ownBookmarks.move(synced[at].id, { parentId: folderId, ...atIndex(index) });
      } catch (error) {
        console.error("Error ordering bookmark:", order[i], error);
        const [title, url] = JSON.parse(order[i]);
        failures.push(
          applyFailure("reorder", { title, url, path: JSON.parse(pathKey) }, error),
        );
      }
    }
  }
  return failures;
}

// ============================================
// EXPORTS
// ============================================

// For eval-based loading in tests
({
  takeOwnEvent,
  ownBookmarks,
  isSeparator,
  childKey,
  firefoxIndex,
  buildIdMap,
  entriesRemovedBy,
  updateIdMap,
  rootNameMap,
  retrieveLocalBookmarks,
  getLocalBookmarksSnapshot,
  loadIdMap,
  recordBookmarkEvent,
  folderIdAt,
  bookmarkIdsAt,
  ensureFolder,
  pairMoves,
  applyFailure,
  modifyLocalBookmarks,
  removeIfUnchanged,
  isUnchanged,
  arrangeFolders,
});
