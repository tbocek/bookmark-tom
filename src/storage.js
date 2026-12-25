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
 * Add tombstones to local storage in one write, skipping those already there
 * @param {Array} newTombstones - Tombstone objects (createTombstone)
 * @param {Function} matches - Function to check whether two entries match
 */
async function addLocalTombstones(newTombstones, matches) {
  if (newTombstones.length === 0) return;
  const tombstones = await getLocalTombstones();
  const missing = newTombstones.filter(
    (tombstone) => !tombstones.some((t) => matches(tombstone, t)),
  );
  if (missing.length > 0) {
    await saveLocalTombstones([...tombstones, ...missing]);
  }
}

/**
 * Add an already-created tombstone to local storage
 * @param {Object} tombstone - The tombstone object (already created via calcMove/createTombstone)
 * @param {Function} match3of4 - Function to check 3-of-4 match
 */
async function addLocalTombstoneDirectly(tombstone, match3of4) {
  const tombstones = await getLocalTombstones();
  const exists = tombstones.some((t) => match3of4(tombstone, t));
  if (!exists) {
    tombstones.push(tombstone);
    await saveLocalTombstones(tombstones);
  }
}

/**
 * Remove tombstones for a folder path (when folder is revived)
 * @param {Array} pathArray - Folder path
 * @param {Function} arraysEqual - Function to compare arrays
 */
async function removeLocalTombstonesForPath(pathArray, arraysEqual) {
  const tombstones = await getLocalTombstones();
  const filtered = tombstones.filter((t) => {
    if (arraysEqual(t.path, pathArray)) {
      return false;
    }
    if (t.path && t.path.length > pathArray.length) {
      const isInside = pathArray.every((segment, i) => t.path[i] === segment);
      if (isInside) {
        return false;
      }
    }
    return true;
  });
  if (filtered.length !== tombstones.length) {
    await saveLocalTombstones(filtered);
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
  // DEBUG: Uncomment to trace baseline saves
  // console.log("=== DEBUG: saveLastSyncedState ===");
  // console.log("Stack:", new Error().stack);
  // console.log("State:", JSON.stringify(state));

  await browser.storage.local.set({
    lastSyncedState: state,
    lastSyncTimestamp: Date.now(),
  });
}

// ============================================
// DEBUG LOGS
// ============================================

const MAX_DEBUG_LOGS = 3;

async function saveDebugLog(logEntry) {
  const storage = await browser.storage.local.get(["debugLogs"]);
  const logs = storage.debugLogs || [];
  logs.unshift(logEntry); // Add to front
  if (logs.length > MAX_DEBUG_LOGS) {
    logs.length = MAX_DEBUG_LOGS; // Keep only last 3
  }
  await browser.storage.local.set({ debugLogs: logs });
}

async function getDebugLogs() {
  const storage = await browser.storage.local.get(["debugLogs"]);
  return storage.debugLogs || [];
}

// ============================================
// EXPORTS
// ============================================

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    getLocalTombstones,
    saveLocalTombstones,
    addLocalTombstones,
    addLocalTombstoneDirectly,
    removeLocalTombstonesForPath,
    getLastSyncedState,
    saveLastSyncedState,
    saveDebugLog,
    getDebugLogs,
  };
}

// For eval-based loading in tests
({
  getLocalTombstones,
  saveLocalTombstones,
  addLocalTombstones,
  addLocalTombstoneDirectly,
  removeLocalTombstonesForPath,
  getLastSyncedState,
  saveLastSyncedState,
  saveDebugLog,
  getDebugLogs,
});
