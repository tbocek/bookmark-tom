// fetchWebDAV and webdavFolderExists come from webdav.js

document.addEventListener("DOMContentLoaded", () => {
  const saveButton = document.getElementById("save-button");
  const webdavUrlInput = document.getElementById("webdav-url");
  const usernameInput = document.getElementById("username");
  const passwordInput = document.getElementById("password");
  const checkIntervalMinutesInput = document.getElementById(
    "checkIntervalMinutes",
  );
  const confirmModeSelect = document.getElementById("confirm-mode");
  const statusDiv = document.getElementById("status");
  const errorDiv = document.getElementById("error");
  const testButton = document.getElementById("test-button");
  const spinner = document.getElementById("spinner");
  const saveConfigButton = document.getElementById("save-config-button");
  const loadConfigButton = document.getElementById("load-config-button");
  const tombstoneCountSpan = document.getElementById("tombstone-count");
  const tombstoneAgeSelect = document.getElementById("tombstone-age");
  const clearTombstonesButton = document.getElementById(
    "clear-tombstones-button",
  );

  /** The settings in the form, as stored (and downloaded). */
  function formConfig() {
    return {
      webdavUrl: webdavUrlInput.value.trim(),
      webdavUsername: usernameInput.value.trim(),
      webdavPassword: passwordInput.value,
      // As a number of minutes ("1e3" is 1000 to the field)
      checkIntervalMinutes: String(checkIntervalMinutesInput.valueAsNumber || ""),
      confirmMode: confirmModeSelect.value,
    };
  }

  function fillForm(config) {
    webdavUrlInput.value = config.webdavUrl || "";
    usernameInput.value = config.webdavUsername || "";
    passwordInput.value = config.webdavPassword || "";
    // What the timer takes of it (earlier versions stored any text)
    checkIntervalMinutesInput.value = parseInt(config.checkIntervalMinutes, 10) || "";
    confirmModeSelect.value =
      config.confirmMode === "always" ? "always" : "removals";
  }

  browser.storage.sync.get(Object.keys(formConfig())).then(fillForm);

  // Load and display tombstone count
  async function updateTombstoneCount() {
    const storage = await browser.storage.local.get(["tombstones"]);
    const tombstones = storage.tombstones || [];
    const count = tombstones.length;
    tombstoneCountSpan.textContent = `${count} stored`;
  }

  updateTombstoneCount();

  saveButton.addEventListener("click", async () => {
    statusDiv.innerText = "";
    errorDiv.textContent = "";
    try {
      await storeConfiguration();
      statusDiv.innerText = "Configuration saved.";
    } catch (error) {
      errorDiv.textContent = `Error: ${error.message}`;
    }
  });

  /** formConfig(), refusing what the sync could not use. */
  function checkedConfig() {
    const config = formConfig();
    if (config.webdavUrl && !/^https?:\/\//i.test(config.webdavUrl)) {
      throw new Error("The WebDAV URL must start with https:// or http://");
    }
    if (!checkIntervalMinutesInput.checkValidity()) {
      throw new Error("Check every: a whole number of minutes from 1 to 35791");
    }
    return config;
  }

  async function storeConfiguration() {
    await browser.storage.sync.set(checkedConfig());
  }

  testButton.addEventListener("click", async () => {
    statusDiv.innerText = "";
    errorDiv.textContent = "";

    try {
      testButton.disabled = true;
      spinner.classList.remove("hidden");
      const config = checkedConfig();
      const server = {
        url: config.webdavUrl,
        username: config.webdavUsername,
        password: config.webdavPassword,
      };
      if (!server.url) {
        throw new Error("Enter the WebDAV URL");
      }
      // Reads the file as a sync does. A missing or empty file is fine (the
      // first sync creates it, if its folder exists); network, login and
      // server errors and a file that is not a bookmark list are reported.
      const data = await fetchWebDAV(server);
      let note = "";
      if (data === null) {
        const folder = await webdavFolderExists(server);
        if (folder === false) {
          throw new Error("The folder for the file does not exist on the server");
        }
        note = " The file does not exist yet: the first sync creates it.";
      }
      // What was tested: the form may have been edited meanwhile
      await browser.storage.sync.set(config);
      statusDiv.innerText = `Connection successfully tested.${note} Configuration saved.`;
    } catch (error) {
      console.error(error);
      errorDiv.textContent = `Error: ${error.message}`;
    } finally {
      testButton.disabled = false;
      spinner.classList.add("hidden");
    }
  });

  saveConfigButton.addEventListener("click", () => {
    const blob = new Blob([JSON.stringify(formConfig())], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "bookmark-config.json";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  });

  loadConfigButton.addEventListener("click", () => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "application/json";
    input.onchange = (event) => {
      const file = event.target.files[0];
      const reader = new FileReader();
      reader.onload = () => {
        statusDiv.innerText = "";
        errorDiv.textContent = "";
        let config;
        try {
          config = JSON.parse(reader.result);
        } catch (error) {
          errorDiv.textContent = `Error: ${file.name} is not a configuration file (${error.message})`;
          return;
        }
        // A downloaded configuration (see "Download config") always has the
        // URL; anything else would blank the settings
        if (
          !config ||
          typeof config !== "object" ||
          Array.isArray(config) ||
          typeof config.webdavUrl !== "string"
        ) {
          errorDiv.textContent = `Error: ${file.name} is not a configuration file`;
          return;
        }
        fillForm(config);
        storeConfiguration().then(
          () => {
            statusDiv.innerText = "Configuration loaded and saved.";
          },
          (error) => {
            errorDiv.textContent = `Error: ${error.message}`;
          },
        );
      };
      reader.readAsText(file);
    };
    input.click();
  });

  clearTombstonesButton.addEventListener("click", async () => {
    const maxAgeDays = parseInt(tombstoneAgeSelect.value, 10);
    statusDiv.innerText = "";
    errorDiv.textContent = "";

    try {
      clearTombstonesButton.disabled = true;
      const result = await browser.runtime.sendMessage({
        command: "clearRemoteTombstones",
        maxAgeDays,
      });
      await updateTombstoneCount();
      if (result && result.success) {
        const total = result.clearedLocal + result.clearedRemote;
        statusDiv.innerText = `Cleared ${total} tombstone${total !== 1 ? "s" : ""} (${result.clearedLocal} local, ${result.clearedRemote} remote).`;
      } else {
        errorDiv.textContent = `Failed to clear tombstones: ${result?.error || "unknown error"}`;
      }
    } catch (error) {
      errorDiv.textContent = `Failed to clear tombstones: ${error.message}`;
    } finally {
      clearTombstonesButton.disabled = false;
    }
  });

  // "This version is master": overwrite WebDAV with this browser's bookmarks.
  // Destructive for the remote, so the first click only arms the button.
  const forcePushButton = document.getElementById("force-push-button");
  const forcePushLabel = forcePushButton.querySelector(".button-text");
  const forcePushIdleText = forcePushLabel.textContent;
  let forcePushDisarm = null;

  function resetForcePushButton() {
    clearTimeout(forcePushDisarm);
    forcePushDisarm = null;
    forcePushButton.classList.remove("armed");
    forcePushLabel.textContent = forcePushIdleText;
  }

  // Neither the second click of a double click nor a held key confirms
  forcePushButton.addEventListener("keydown", (event) => {
    if (event.repeat) event.preventDefault();
  });
  forcePushButton.addEventListener("click", async (event) => {
    if (event.detail > 1) return;
    if (!forcePushDisarm) {
      forcePushButton.classList.add("armed");
      forcePushLabel.textContent = "Click again to overwrite WebDAV";
      forcePushDisarm = setTimeout(resetForcePushButton, 5000);
      return;
    }

    resetForcePushButton();
    forcePushButton.disabled = true;
    statusDiv.innerText = "";
    errorDiv.textContent = "";
    try {
      const result = await browser.runtime.sendMessage({
        command: "forcePushLocal",
      });
      if (result && result.success) {
        statusDiv.innerText = `Pushed ${result.bookmarks} entries to WebDAV as master (${result.tombstones} tombstone${result.tombstones !== 1 ? "s" : ""}).`;
        await updateTombstoneCount();
      } else {
        errorDiv.textContent = `Push failed: ${result?.error || "unknown error"}`;
      }
    } catch (error) {
      errorDiv.textContent = `Push failed: ${error.message}`;
    } finally {
      forcePushButton.disabled = false;
    }
  });

  // Debug logs button
  const showDebugLogsButton = document.getElementById("show-debug-logs-button");
  showDebugLogsButton.addEventListener("click", async () => {
    errorDiv.textContent = "";
    try {
      const logs = await browser.runtime.sendMessage({
        command: "getDebugLogs",
      });
      if (!logs || logs.length === 0) {
        console.log("No debug logs available.");
        statusDiv.innerText = "No debug logs available.";
        return;
      }
      logs.forEach((log, i) => {
        console.log(`=== SYNC LOG ${i + 1} - ${log.timestamp} ===`);
        // Only the newest log keeps the states
        for (const state of ["baseline", "local", "remote", "newState"]) {
          if (log[state]) console.log(`${state}:`, log[state]);
        }
        console.log("--- CHANGES ---");
        console.log("local.ins:", log.changes.localIns);
        console.log("local.del:", log.changes.localDel);
        console.log("local.upd:", log.changes.localUpd);
        console.log("remote.ins:", log.changes.remoteIns);
        console.log("remote.del:", log.changes.remoteDel);
        console.log("remote.upd:", log.changes.remoteUpd);
        console.log("=== END LOG ===\n");
      });
      statusDiv.innerText = `Printed ${logs.length} log(s) to console.`;
    } catch (error) {
      statusDiv.innerText = "";
      errorDiv.textContent = `Failed to get debug logs: ${error.message}`;
    }
  });
});
