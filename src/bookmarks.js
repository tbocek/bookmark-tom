/**
 * Browser bookmark operations
 * Functions for reading, modifying, and managing local bookmarks
 *
 * Note: Uses arraysEqual(), pathStartsWith() and the root folder helpers from
 * sync.js (loaded first via manifest). Root folders always go by the names
 * the sync uses (syncTitle), never by the translated names Firefox shows.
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
 * @param {Array<Object>} expected - One entry per event: { type, id } or, for
 *   a new bookmark, { type: "created", parentId, title, url }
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

/**
 * The bookmarks API for changes the sync makes (see takeOwnEvent). Each
 * change is in the id map once the call returns: the event usually put it
 * there already, and the lookups of the next change depend on it.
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
    const entry = idMap[id];
    if (entry && destination.parentId && entry.parentId !== destination.parentId) {
      updateIdMap(idMap, "moved", id, destination);
    }
    return node;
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
  return JSON.stringify([title, node.url || ""]);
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
  return indexAmong(
    await browser.bookmarks.getChildren(parentId),
    index,
    movingId,
  );
}

/** firefoxIndex for a folder whose `children` are known. */
function indexAmong(children, index, movingId = null) {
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
// Entry: { title, url, type, index, parentId, path }. `path` is null for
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

/** The ids of everything inside folder `id`, at any depth. */
function idMapDescendants(map, id) {
  const children = new Map();
  for (const entry of Object.values(map)) {
    if (!children.has(entry.parentId)) children.set(entry.parentId, []);
    children.get(entry.parentId).push(entry.id);
  }
  const result = [];
  const queue = [...(children.get(id) || [])];
  while (queue.length > 0) {
    const next = queue.shift();
    result.push(next);
    queue.push(...(children.get(next) || []));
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

// Per id map: its ids by title and url, so that lookups need not go through
// every bookmark. Built on the first lookup and kept up to date by
// updateIdMap. A move leaves it as it is; lookups check the path.
const nameIndexes = new WeakMap();

function nameKey(title, url) {
  return JSON.stringify([title, url || ""]);
}

/** The ids in `map` with this title and url ("" for folders). */
function idsNamed(map, title, url) {
  if (!nameIndexes.has(map)) {
    nameIndexes.set(map, new Map());
    for (const id in map) indexEntry(map, map[id]);
  }
  return nameIndexes.get(map).get(nameKey(title, url)) || [];
}

function indexEntry(map, entry) {
  const index = nameIndexes.get(map);
  if (!index) return;
  const key = nameKey(entry.title, entry.url);
  if (!index.has(key)) index.set(key, new Set());
  index.get(key).add(entry.id);
}

function unindexEntry(map, entry) {
  nameIndexes.get(map)?.get(nameKey(entry.title, entry.url))?.delete(entry.id);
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
    case "moved":
      if (!entry) break;
      entry.parentId = info.parentId;
      entry.index = info.index;
      entry.path = idMapChildPath(map[info.parentId]);
      if (!entry.url) refreshPathsInside(map, id);
      break;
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
 * @returns {Promise<Array>} the tree it was read from (getTree)
 */
async function loadIdMap() {
  eventsWhileLoading = [];
  try {
    const tree = await browser.bookmarks.getTree();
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
  const parentPath = path.slice(0, -1);
  for (const id of idsNamed(idMap, path[path.length - 1], "")) {
    const entry = idMap[id];
    if (entry.path !== null && arraysEqual(entry.path, parentPath)) return id;
  }
  return null;
}

/**
 * The ids of the bookmarks with this url and title at sync path `path`: more
 * than one if there are copies.
 */
function bookmarkIdsAt(url, title, path) {
  if (!url) return [];
  return [...idsNamed(idMap, title, url)].filter(
    (id) => idMap[id].path !== null && arraysEqual(idMap[id].path, path),
  );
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
 * @returns {Promise<Object>} translated name -> sync name
 */
async function getRootNameMap() {
  const tree = await browser.bookmarks.getTree();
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
      const key = top ? JSON.stringify([title, node.url || ""]) : childKey(node);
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
 * @returns {Promise<boolean>} true if it was created
 * @throws {Error} if Firefox refuses it or its path does not start with a
 *   root folder
 */
async function ensureLocalBookmark(item) {
  if (!item.url) {
    // The tree root
    if (item.path.length === 0 && item.title === "") return false;
    if (folderIdAt([...item.path, item.title])) return false;
    // Nothing can be created at the top level; the root folders exist
    if (item.path.length === 0) throw unknownRootError(item.title);
    const parentId = await ensureFolder(item.path);
    await ownBookmarks.create({
      parentId,
      title: item.title,
      ...atIndex(await firefoxIndex(parentId, item.index)),
    });
    return true;
  }

  if (bookmarkIdsAt(item.url, item.title, item.path).length > 0) {
    return false;
  }
  const parentId = await ensureFolder(item.path);
  await ownBookmarks.create({
    parentId,
    title: item.title,
    url: item.url,
    ...atIndex(await firefoxIndex(parentId, item.index)),
  });
  return true;
}

/**
 * Pair deletions and insertions that are the same bookmark (same title and
 * url) at another path: the sync reports a move as delete + insert, but
 * applying it as a real move keeps the bookmark's id, date added and tags.
 * Folders are never paired - without a url there is no proof two folders are
 * the same one.
 *
 * @returns {{ moves: Array<{from: Object, to: Object}>, deletions: Array, insertions: Array }}
 */
function pairMoves(deletions, insertions) {
  const remainingDeletions = [...deletions];
  const remainingInsertions = [];
  const moves = [];

  for (const ins of insertions) {
    const at = ins.url
      ? remainingDeletions.findIndex(
          (del) =>
            del.url === ins.url &&
            del.title === ins.title &&
            !arraysEqual(del.path, ins.path),
        )
      : -1;
    if (at === -1) {
      remainingInsertions.push(ins);
    } else {
      moves.push({ from: remainingDeletions.splice(at, 1)[0], to: ins });
    }
  }

  return {
    moves,
    deletions: remainingDeletions,
    insertions: remainingInsertions,
  };
}

/**
 * Move a bookmark from `move.from` to `move.to` (path and index).
 * @param {string|undefined} knownId - Id if the bookmark was already moved
 *   out of a folder that is deleted
 * @returns {Promise<boolean>} false if the bookmark could not be found
 */
async function moveBookmark(move, knownId) {
  const [id] = knownId
    ? [knownId]
    : bookmarkIdsAt(move.from.url, move.from.title, move.from.path);
  if (!id) return false;

  const parentId = await ensureFolder(move.to.path);
  const index = await firefoxIndex(parentId, move.to.index, id);
  if (index !== null) {
    await ownBookmarks.move(id, { parentId, ...atIndex(index) });
  }
  return true;
}

/**
 * Apply deletions and insertions to local bookmarks. A deletion and an
 * insertion of the same bookmark (title and url) at another path are applied
 * as one move.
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
  const made = (deletion, insertion) => {
    if (deletion) done.deletions.push(deletion);
    if (insertion) done.insertions.push(insertion);
  };
  const paired = pairMoves(delBookmarks, insBookmarks);
  const { moves } = paired;
  delBookmarks = paired.deletions;

  // A bookmark moving out of a folder that is about to be deleted has to
  // leave before the folder goes, or it is deleted along with it. Its final
  // position is set with the other moves below.
  const deletedFolderPaths = delBookmarks
    .filter((del) => !del.url)
    .map((del) => [...del.path, del.title]);
  const evacuatedIds = new Map();
  for (const move of moves) {
    if (interrupted()) return failures;
    const leavesDeletedFolder = deletedFolderPaths.some((folderPath) =>
      pathStartsWith(move.from.path, folderPath),
    );
    if (!leavesDeletedFolder) continue;
    try {
      const [id] = bookmarkIdsAt(move.from.url, move.from.title, move.from.path);
      if (id) {
        const parentId = await ensureFolder(move.to.path);
        await ownBookmarks.move(id, { parentId });
        evacuatedIds.set(move, id);
        made(move.from, move.to);
      }
    } catch (error) {
      // The move below creates the bookmark at its target if it is gone by
      // then, and reports it if that fails too
      console.warn("Could not move bookmark out of a deleted folder:", move.from, error);
    }
  }

  // Sort deletions to handle contents before folders
  const sortedDeletions = [...delBookmarks].sort((a, b) => {
    const aIsFolder = !a.url;
    const bIsFolder = !b.url;
    if (aIsFolder !== bIsFolder) {
      return aIsFolder ? 1 : -1;
    }
    return b.path.length - a.path.length;
  });

  // Delete bookmarks
  for (const delBookmark of sortedDeletions) {
    if (interrupted()) return failures;
    try {
      const isFolder = !delBookmark.url;

      // Top-level folders belong to Firefox and cannot be deleted
      if (isFolder && delBookmark.path.length === 0) {
        console.warn("Top-level folders cannot be deleted:", delBookmark);
        continue;
      }

      if (isFolder) {
        const id = folderIdAt([...delBookmark.path, delBookmark.title]);
        if (!id) {
          // Already gone
          made(delBookmark);
          continue;
        }
        // Its synced contents went before it. What is left would go with it
        // without anyone deciding so: bookmarks in folders without a name
        // (never synced), or put there while this sync runs.
        if (await holdsBookmarks(id)) {
          console.warn("Folder kept, it still holds bookmarks:", delBookmark);
          continue;
        }
        await removeEmptyFolder(id);
        made(delBookmark);
        continue;
      }

      // Copies are one bookmark to the sync: remove them all. None: already
      // gone.
      for (const id of bookmarkIdsAt(delBookmark.url, delBookmark.title, delBookmark.path)) {
        await ownBookmarks.remove(id);
      }
      made(delBookmark);
    } catch (error) {
      console.error("Error deleting bookmark:", delBookmark, error);
      failures.push(applyFailure("delete", delBookmark, error));
    }
  }

  // Insertions and moves by target index (ascending), so that most land at
  // their place right away; arrangeFolders sets the final order. A move
  // lands in its target folder exactly like an insertion.
  const steps = [
    ...paired.insertions.map((ins) => ({ target: ins })),
    ...moves.map((move) => ({ target: move.to, move })),
  ].sort((a, b) => a.target.index - b.target.index);

  for (const { target: insBookmark, move } of steps) {
    if (interrupted()) return failures;
    try {
      // A move whose bookmark is gone (e.g. its folder was removed) is
      // created at the target instead
      if (!move || !(await moveBookmark(move, evacuatedIds.get(move)))) {
        await ensureLocalBookmark(insBookmark);
      }
      made(move?.from, insBookmark);
    } catch (error) {
      console.error("Error adding or moving bookmark:", insBookmark, error);
      failures.push(applyFailure(move ? "move" : "add", insBookmark, error));
    }
  }

  return failures;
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
 * the end. Folders already in order are left alone, and so are the root
 * folders (Firefox does not let them move). Entries of `target` missing here
 * (a change that failed) are skipped; entries here that `target` lacks end up
 * after the others.
 *
 * @param {Array} target - The merged state (active entries and tombstones)
 * @param {Function} [interrupted] - See modifyLocalBookmarks
 * @returns {Promise<Array>} the moves that failed (see applyFailure)
 */
async function arrangeFolders(target, interrupted = () => false) {
  const failures = [];
  const keyOf = (entry) => JSON.stringify([entry.title, entry.url || ""]);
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
      .map(keyOf);
    const present = new Set(current);
    const order = wanted
      .sort((a, b) => a.index - b.index)
      .map(keyOf)
      .filter((key) => present.has(key));
    const inOrder = new Set(order);
    if (arraysEqual(order, current.filter((key) => inOrder.has(key)))) continue;

    const folderId = folderIdAt(JSON.parse(pathKey));
    if (!folderId) continue;
    // One position after another: what is before position k is in place
    for (let k = 0; k < order.length; k++) {
      if (interrupted()) return failures;
      try {
        const children = await browser.bookmarks.getChildren(folderId);
        const node = syncedChildren(children).find(
          (child) => childKey(child) === order[k],
        );
        if (!node) continue;
        const index = indexAmong(children, k, node.id);
        if (index === null) continue;
        await ownBookmarks.move(node.id, { parentId: folderId, ...atIndex(index) });
      } catch (error) {
        console.error("Error ordering bookmark:", order[k], error);
        const [title, url] = JSON.parse(order[k]);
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
  syncedChildren,
  firefoxIndex,
  buildIdMap,
  entriesRemovedBy,
  updateIdMap,
  getRootNameMap,
  retrieveLocalBookmarks,
  getLocalBookmarksSnapshot,
  loadIdMap,
  recordBookmarkEvent,
  folderIdAt,
  bookmarkIdsAt,
  ensureFolder,
  ensureLocalBookmark,
  pairMoves,
  applyFailure,
  modifyLocalBookmarks,
  arrangeFolders,
});
