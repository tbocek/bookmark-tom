// Failures listed in the popup; the rest is summed up in one line
const FAILURES_SHOWN = 3;

/** One local change Firefox refused, as a sentence. */
function describeFailure(failure) {
  const name = failure.title || failure.url || "(no title)";
  const where = (failure.path || []).join(" › ") || "(root)";
  return `Could not ${failure.action} "${name}" in ${where}: ${failure.error}`;
}

async function syncMessage() {
  const lastSynced = document.getElementById("last-synced");
  const failureList = document.getElementById("sync-failures");
  const { message, syncFailed, syncFailures = [] } =
    await browser.storage.local.get(["message", "syncFailed", "syncFailures"]);
  if (message) {
    lastSynced.textContent = message;
  }
  lastSynced.classList.toggle("failed", Boolean(syncFailed));

  const items = syncFailures
    .slice(0, FAILURES_SHOWN)
    .map((failure) => describeFailure(failure));
  if (syncFailures.length > FAILURES_SHOWN) {
    items.push(`and ${syncFailures.length - FAILURES_SHOWN} more`);
  }
  failureList.replaceChildren(
    ...items.map((text) => {
      const li = document.createElement("li");
      li.textContent = text;
      return li;
    }),
  );
  failureList.classList.toggle("hidden", items.length === 0);
}

document.addEventListener("DOMContentLoaded", async () => {
  const syncButton = document.getElementById("sync-button");
  const settingsButton = document.getElementById("settings-button");

  // Settings button opens options page
  settingsButton.addEventListener("click", () => {
    browser.runtime.openOptionsPage();
  });

  // Sync button triggers sync; show progress until the sync returns
  const syncSpinner = document.getElementById("sync-spinner");
  syncButton.addEventListener("click", async () => {
    syncButton.disabled = true;
    syncSpinner.classList.remove("hidden");
    try {
      await browser.runtime.sendMessage({ command: "syncAllBookmarks" });
    } finally {
      syncButton.disabled = false;
      syncSpinner.classList.add("hidden");
    }
  });

  // Each new status is stored
  browser.storage.onChanged.addListener(syncMessage);
  await syncMessage();
});
