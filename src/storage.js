/**
 * Storage operations for bookmark sync
 * Handles tombstones, sync state and debug logs
 */

// ============================================
// TOMBSTONES
// ============================================

async function getLocalTombstones() {
  const storage = await browser.storage.local.get(["tombstones"]);
  return storage.tombstones || [];
}

async function saveLocalTombstones(tombstones) {
  await browser.storage.local.set({ tombstones });
}

/**
 * Add tombstones to local storage in one write, skipping bookmarks that have
 * one already (bookmarkKey). Uses bookmarkKey() from sync.js.
 * @param {Array} newTombstones - Tombstone objects (createTombstone)
 */
async function addLocalTombstones(newTombstones) {
  if (newTombstones.length === 0) return;
  const tombstones = await getLocalTombstones();
  const known = new Set(tombstones.map(bookmarkKey));
  const missing = newTombstones.filter((tombstone) => {
    const key = bookmarkKey(tombstone);
    if (known.has(key)) return false;
    known.add(key);
    return true;
  });
  if (missing.length > 0) {
    await saveLocalTombstones([...tombstones, ...missing]);
  }
}

// ============================================
// LAST SYNCED STATE
// ============================================

async function getLastSyncedState() {
  const storage = await browser.storage.local.get(["lastSyncedState"]);
  return storage.lastSyncedState || [];
}

async function saveLastSyncedState(state) {
  await browser.storage.local.set({ lastSyncedState: state });
}

// ============================================
// DEBUG LOGS
// ============================================

const MAX_DEBUG_LOGS = 3;

/**
 * Keep `logEntry` as the newest of the last MAX_DEBUG_LOGS logs. Only the
 * newest keeps the states (baseline, local, remote, newState), the older ones
 * their changes: with many bookmarks the states are large, and every sync
 * that changes something rewrites the logs.
 */
async function saveDebugLog(logEntry) {
  const storage = await browser.storage.local.get(["debugLogs"]);
  const older = (storage.debugLogs || [])
    .slice(0, MAX_DEBUG_LOGS - 1)
    .map(({ baseline, local, remote, newState, ...rest }) => rest);
  await browser.storage.local.set({ debugLogs: [logEntry, ...older] });
}

async function getDebugLogs() {
  const storage = await browser.storage.local.get(["debugLogs"]);
  return storage.debugLogs || [];
}

// ============================================
// EXPORTS
// ============================================

// For eval-based loading in tests
({
  getLocalTombstones,
  saveLocalTombstones,
  addLocalTombstones,
  getLastSyncedState,
  saveLastSyncedState,
  saveDebugLog,
  getDebugLogs,
});
