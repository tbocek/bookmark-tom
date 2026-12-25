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
