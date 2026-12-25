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

/** The bookmarks API for changes the sync makes (see takeOwnEvent). */
const ownBookmarks = {
  create: (props) =>
    ownChange(
      [
        {
          type: "created",
          parentId: props.parentId,
          title: props.title || "",
          url: normalizeUrl(props.url),
        },
      ],
      () => browser.bookmarks.create(props),
    ),
  move: (id, destination) =>
    ownChange([{ type: "moved", id }], () =>
      browser.bookmarks.move(id, destination),
    ),
  remove: (id) =>
    ownChange([{ type: "removed", id }], () => browser.bookmarks.remove(id)),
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
      map[id] = {
        id,
        title: info.title || "",
        url: info.url,
        type: info.type,
        index: info.index,
        parentId: info.parentId,
        path: idMapChildPath(map[info.parentId]),
      };
      break;
    case "changed":
      if (!entry) break;
      if (info.url !== undefined) entry.url = info.url;
      if (
        info.title !== undefined &&
        info.title !== entry.title &&
        !Object.hasOwn(ROOT_FOLDER_NAMES, id)
      ) {
        entry.title = info.title;
        if (!entry.url) refreshPathsInside(map, id);
      }
      break;
    case "moved":
      if (!entry) break;
      entry.parentId = info.parentId;
      entry.index = info.index;
      entry.path = idMapChildPath(map[info.parentId]);
      if (!entry.url) refreshPathsInside(map, id);
      break;
    case "removed":
      if (entry && !entry.url) {
        for (const descendant of idMapDescendants(map, id)) {
          delete map[descendant];
        }
      }
      delete map[id];
      break;
  }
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
 * The sync path of a folder: the names from the top down to and including
 * the folder `parentId`.
 * @returns {Promise<Array|null>} null if it is inside a folder without a
 *   name (not synced)
 */
async function getBookmarkPath(parentId) {
  const path = [];
  let currentId = parentId;
  while (currentId) {
    try {
      const [node] = await browser.bookmarks.get(currentId);
      const title = syncTitle(node);
      if (title) {
        path.unshift(title);
      } else if (node.parentId) {
        return null;
      }
      currentId = node.parentId;
    } catch (e) {
      break;
    }
  }
  return path;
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
async function retrieveLocalBookmarks(bookmarks, parentPathArray = []) {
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

  walk(bookmarks, parentPathArray);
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
 * The ids of the bookmarks with this url and title at `pathArray`: more than
 * one if there are copies.
 * @returns {Promise<Array<string>>}
 */
async function locateBookmarkIds(url, title, pathArray) {
  if (!url) return [];
  let searchResults;
  try {
    searchResults = await browser.bookmarks.search({ url });
    if (searchResults.length === 0) {
      searchResults = await browser.bookmarks.search({ query: url });
    }
    if (searchResults.length === 0) {
      searchResults = await browser.bookmarks.search({
        query: decodeURIComponent(url),
      });
    }
  } catch (error) {
    console.error("Error searching by URL:", error);
    if (!title) return [];
    searchResults = await browser.bookmarks.search({ title });
  }

  const ids = [];
  for (const bookmark of searchResults) {
    if (bookmark.title === title && bookmark.url === url) {
      // null: inside a folder without a name, which the sync does not see
      const currentPath = await getBookmarkPath(bookmark.parentId);
      if (currentPath && arraysEqual(currentPath, pathArray)) {
        ids.push(bookmark.id);
      }
    }
  }
  return ids;
}

/** The id of the bookmark with this url and title at `pathArray`, or null. */
async function locateBookmarkId(url, title, pathArray) {
  const [id] = await locateBookmarkIds(url, title, pathArray);
  return id || null;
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

/**
 * The folders of this browser by sync path, read with one getTree for a
 * whole batch of changes (on first use) and kept up to date with the
 * batch's own folder changes. A bookmark is never taken for a folder, and
 * folders without a name are left out.
 */
function createFolderIndex() {
  let rootId = null;
  let folders = null;
  let loading = null;
  const keyOf = (path) => JSON.stringify(path);

  async function read() {
    const [root] = await browser.bookmarks.getTree();
    const found = new Map();
    const walk = (nodes, path) => {
      for (const node of nodes || []) {
        const title = syncTitle(node);
        if (node.url || title === "") continue;
        const folderPath = [...path, title];
        // Two folders with the same name: the first one in tree order
        if (!found.has(keyOf(folderPath))) found.set(keyOf(folderPath), node.id);
        walk(node.children, folderPath);
      }
    };
    walk(root.children, []);
    rootId = root.id;
    folders = found;
  }

  async function ready() {
    if (!loading) loading = read();
    await loading;
  }

  const index = {
    /** The id of the folder at `path` (the tree root for []), or null. */
    async find(path) {
      await ready();
      if (!path || path.length === 0) return rootId;
      return folders.get(keyOf(path)) || null;
    },

    /**
     * The id of the folder at `path`, creating missing folders below the
     * root folder it starts with.
     * @throws {Error} if `path` does not start with a root folder
     */
    async ensure(path) {
      const found = await index.find(path);
      if (found) return found;
      if (path.length === 1) throw unknownRootError(path[0]);
      const parentId = await index.ensure(path.slice(0, -1));
      const folder = await ownBookmarks.create({
        parentId,
        title: path[path.length - 1],
      });
      folders.set(keyOf(path), folder.id);
      return folder.id;
    },

    /** Note a folder created at `path`. */
    async add(path, id) {
      await ready();
      if (!folders.has(keyOf(path))) folders.set(keyOf(path), id);
    },

    /** Drop the folder at `path` and everything inside it (removed). */
    async forget(path) {
      await ready();
      for (const key of [...folders.keys()]) {
        if (pathStartsWith(JSON.parse(key), path)) folders.delete(key);
      }
    },
  };
  return index;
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

/** Is `bookmark` (of a sync state) one of Firefox's root folders? */
function isRootFolder(bookmark) {
  return (
    !bookmark.url &&
    (bookmark.path || []).length === 0 &&
    Boolean(rootFolderId(bookmark.title))
  );
}

/**
 * Create `item` (a bookmark or folder of a sync state) at its path unless it
 * is already there.
 * @param {Object} folders - createFolderIndex()
 * @returns {Promise<boolean>} true if it was created
 * @throws {Error} if Firefox refuses it or its path does not start with a
 *   root folder
 */
async function ensureLocalBookmark(item, folders) {
  if (!item.url) {
    // The tree root
    if (item.path.length === 0 && item.title === "") return false;
    const folderPath = [...item.path, item.title];
    if (await folders.find(folderPath)) return false;
    // Nothing can be created at the top level; the root folders exist
    if (item.path.length === 0) throw unknownRootError(item.title);
    const parentId = await folders.ensure(item.path);
    const folder = await ownBookmarks.create({
      parentId,
      title: item.title,
      ...atIndex(await firefoxIndex(parentId, item.index)),
    });
    await folders.add(folderPath, folder.id);
    return true;
  }

  if (await locateBookmarkId(item.url, item.title, item.path)) {
    return false;
  }
  const parentId = await folders.ensure(item.path);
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
 * @param {string|null} knownId - Id if the bookmark was already located
 * @param {Object} folders - createFolderIndex()
 * @returns {Promise<boolean>} false if the bookmark could not be found
 */
async function moveBookmark(move, knownId, folders) {
  const id =
    knownId ||
    (await locateBookmarkId(
      move.from.url,
      move.from.title,
      move.from.path,
    ));
  if (!id) return false;

  const parentId = await folders.ensure(move.to.path);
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
 * failure.
 *
 * @param {Array} delBookmarks - Bookmarks to delete
 * @param {Array} insBookmarks - Bookmarks to insert
 * @param {Array} updates - Bookmark updates
 * @param {Object} [folders] - createFolderIndex(), to share it with other steps
 * @returns {Promise<Array>} the changes that failed (see applyFailure)
 */
async function modifyLocalBookmarks(
  delBookmarks,
  insBookmarks,
  updates = [],
  folders = createFolderIndex(),
) {
  const failures = [];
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
    const leavesDeletedFolder = deletedFolderPaths.some((folderPath) =>
      pathStartsWith(move.from.path, folderPath),
    );
    if (!leavesDeletedFolder) continue;
    try {
      const id = await locateBookmarkId(
        move.from.url,
        move.from.title,
        move.from.path,
      );
      if (id) {
        const parentId = await folders.ensure(move.to.path);
        await ownBookmarks.move(id, { parentId });
        evacuatedIds.set(move, id);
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
    try {
      const isFolder = !delBookmark.url;

      // Top-level folders belong to Firefox and cannot be deleted
      if (isFolder && delBookmark.path.length === 0) {
        console.warn("Top-level folders cannot be deleted:", delBookmark);
        continue;
      }

      if (isFolder) {
        const folderPath = [...delBookmark.path, delBookmark.title];

        const hasNewInsert = insBookmarks.some((ins) =>
          pathStartsWith(ins.path, folderPath),
        );
        const hasNewUpdate = updates.some((upd) =>
          pathStartsWith(upd.newBookmark?.path || [], folderPath),
        );

        // Something still goes into the folder: keep it
        if (hasNewInsert || hasNewUpdate) {
          continue;
        }

        const id = await folders.find(folderPath);
        if (!id) {
          console.warn("folder not found", delBookmark);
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
        await folders.forget(folderPath);
        continue;
      }

      // Copies are one bookmark to the sync: remove them all
      const ids = await locateBookmarkIds(
        delBookmark.url,
        delBookmark.title,
        delBookmark.path,
      );
      if (ids.length === 0) {
        // Already gone
        console.warn("bookmark not found", delBookmark);
        continue;
      }
      for (const id of ids) {
        await ownBookmarks.remove(id);
      }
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
    try {
      // A move whose bookmark is gone (e.g. its folder was removed) is
      // created at the target instead
      if (move && (await moveBookmark(move, evacuatedIds.get(move), folders))) {
        continue;
      }
      await ensureLocalBookmark(insBookmark, folders);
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
 * @param {Object} folders - createFolderIndex()
 * @returns {Promise<Array>} the moves that failed (see applyFailure)
 */
async function arrangeFolders(target, folders) {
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
  const here = byPath(await getLocalBookmarksSnapshot());

  for (const [pathKey, wanted] of byPath(target)) {
    const current = (here.get(pathKey) || [])
      .sort((a, b) => a.index - b.index)
      .map(keyOf);
    const position = new Map(current.map((key, i) => [key, i]));
    // Equal positions (from two machines) keep the order they have here
    const order = wanted
      .filter((entry) => position.has(keyOf(entry)))
      .sort(
        (a, b) =>
          a.index - b.index || position.get(keyOf(a)) - position.get(keyOf(b)),
      )
      .map(keyOf);
    const inOrder = new Set(order);
    if (arraysEqual(order, current.filter((key) => inOrder.has(key)))) continue;

    const folderId = await folders.find(JSON.parse(pathKey));
    if (!folderId) continue;
    // One position after another: what is before position k is in place
    for (let k = 0; k < order.length; k++) {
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
  getBookmarkPath,
  retrieveLocalBookmarks,
  getLocalBookmarksSnapshot,
  locateBookmarkId,
  locateBookmarkIds,
  createFolderIndex,
  ensureLocalBookmark,
  pairMoves,
  applyFailure,
  modifyLocalBookmarks,
  arrangeFolders,
});
