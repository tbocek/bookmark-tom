/**
 * WebDAV operations for bookmark sync
 */

// Every request gives up after this long. Syncs, Proceed and pushes run one at
// a time, so a server that stops answering would otherwise hold all of them
// up until Firefox gives up on the connection, which can take minutes.
const WEBDAV_TIMEOUT_MS = 30000;

/**
 * The Basic auth value for username:password. Text that fits Latin-1 is
 * encoded as before; anything else (€, emoji, Cyrillic), which btoa rejects,
 * is sent as UTF-8, as current browsers and Nextcloud do.
 */
function basicAuthorization(username, password) {
  const credentials = `${username}:${password}`;
  if (/^[\u0000-\u00ff]*$/.test(credentials)) {
    return "Basic " + btoa(credentials);
  }
  const bytes = new TextEncoder().encode(credentials);
  return "Basic " + btoa(String.fromCharCode(...bytes));
}

/**
 * A request to the WebDAV server of `config` ({ url, username, password }):
 * without cookies, and given up after WEBDAV_TIMEOUT_MS with an error that
 * says so. `read` gets the response, within the same time limit.
 */
async function webdavRequest(config, url, options, read = (response) => response) {
  const headers = new Headers(options.headers);
  headers.set("Authorization", basicAuthorization(config.username, config.password));
  try {
    const response = await fetch(url, {
      ...options,
      headers,
      credentials: "omit",
      signal: AbortSignal.timeout(WEBDAV_TIMEOUT_MS),
    });
    return await read(response);
  } catch (error) {
    if (error && error.name === "TimeoutError") {
      throw new Error(
        `WebDAV server did not answer within ${WEBDAV_TIMEOUT_MS / 1000} seconds`,
      );
    }
    throw error;
  }
}

/**
 * What tells one bookmark file from another: its address and the login. Some
 * servers serve each account its own file at the same address (Nextcloud's
 * /remote.php/webdav/).
 */
function webdavFile(config) {
  return JSON.stringify([config.url, config.username]);
}

function addCacheBuster(url) {
  const cacheBuster = `cb=${Date.now()}`;
  return url.includes("?") ? `${url}&${cacheBuster}` : `${url}?${cacheBuster}`;
}

/**
 * Read the file. Only a missing or empty file means "no remote state yet"
 * (null). Anything else - network failure, auth or server error, content that
 * is not a bookmark list - throws: callers treat null as an empty remote and
 * would overwrite it with the local bookmarks, dropping every tombstone.
 * @returns {Promise<{data: Array|null, unchanged: Object}>} `unchanged`: the
 *   headers that let a write succeed only if the file is still this version
 *   (If-Match with its ETag, If-None-Match for a missing file); none if the
 *   server gives no usable ETag
 */
async function readWebDAV(config) {
  if (!config.url) {
    console.warn("No WebDAV URL configured");
    return { data: null, unchanged: {} };
  }
  const { text, unchanged } = await webdavRequest(
    config,
    addCacheBuster(config.url),
    {},
    async (response) => {
      if (response.status === 404) {
        return { text: "", unchanged: { "If-None-Match": "*" } };
      }
      if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
      const etag = response.headers?.get("ETag");
      return {
        text: await response.text(),
        // A weak ETag never matches If-Match
        unchanged: etag && !etag.startsWith("W/") ? { "If-Match": etag } : {},
      };
    },
  );
  if (!text || text.trim() === "") {
    return { data: null, unchanged };
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new Error(`Remote file is not valid JSON: ${error.message}`);
  }
  if (!Array.isArray(data)) {
    throw new Error("Remote file is not a bookmark list (expected a JSON array)");
  }
  return { data, unchanged };
}

/** Read the file: its bookmarks and tombstones, null if missing or empty. */
async function fetchWebDAV(config) {
  return (await readWebDAV(config)).data;
}

/**
 * Write the file.
 * @param {Object} [conditions] - Headers that make the server refuse the
 *   write (412) unless the file is still the version read (readWebDAV)
 * @returns {Promise<boolean>} false if the server refused it for `conditions`
 * @throws {Error} if the write failed. Not when the server stored it and only
 *   its answer got lost (a timeout, a dropped connection, a proxy error): the
 *   file holds what was sent then, and it counts as written.
 */
async function updateWebDAV(config, bookmarks, conditions = {}) {
  let response;
  try {
    response = await webdavRequest(config, config.url, {
      method: "PUT",
      headers: { ...conditions, "Content-Type": "application/json" },
      body: JSON.stringify(bookmarks, null, 2),
    });
  } catch (error) {
    if (await holdsAlready(config, bookmarks)) return true;
    throw error;
  }
  if (response.status === 412 && Object.keys(conditions).length > 0) return false;
  if (!response.ok) {
    if (await holdsAlready(config, bookmarks)) return true;
    throw new Error(`HTTP error! status: ${response.status}`);
  }
  return true;
}

/** Does the file hold `bookmarks`? False if it cannot be read. */
async function holdsAlready(config, bookmarks) {
  try {
    return await isRemoteUnchanged(config, bookmarks);
  } catch (error) {
    return false;
  }
}

/**
 * Does the folder of the file exist? Worth asking when the file is missing:
 * the first sync creates the file, but not the folder.
 * @returns {Promise<boolean|null>} null if the server does not tell (it does
 *   not allow PROPFIND, or answers something else)
 */
async function webdavFolderExists(config) {
  const response = await webdavRequest(config, new URL(".", config.url).href, {
    method: "PROPFIND",
    headers: { Depth: "0" },
  });
  if (response.status === 207 || response.ok) return true;
  if (response.status === 404) return false;
  return null;
}

/**
 * The error for "another machine wrote to WebDAV since it was read". Callers
 * check `error.remoteChanged` to tell it from network or server errors.
 */
function createRemoteChangedError() {
  const error = new Error(
    "WebDAV file changed since it was read (another machine synced)",
  );
  error.remoteChanged = true;
  return error;
}

/**
 * Does the remote file still hold `expected` (a previous fetchWebDAV result)?
 * Compares content, so it works on every WebDAV server.
 */
async function isRemoteUnchanged(config, expected) {
  return sameContent(await fetchWebDAV(config), expected);
}

/** Do two file contents (fetchWebDAV, null: none) hold the same? */
function sameContent(a, b) {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/**
 * Write the remote file only if it still holds what the caller based its
 * changes on. Another machine may have synced in between (or a confirmation
 * page sat open for minutes); overwriting would drop its changes and bring its
 * deletions back.
 *
 * The check re-reads the file and compares content, which works on every
 * WebDAV server. The write then goes through only if the file is still the
 * version read (If-Match), which closes the moment between the two on servers
 * with ETags. If the server refuses it while the file still holds what was
 * read, it handles versions badly; the write goes ahead without.
 *
 * @param {Array|null} expected - The remote state as returned by fetchWebDAV
 *   when the caller read it (null if the file was missing or empty)
 * @throws {Error} with `remoteChanged: true` if the file changed; nothing is written
 */
async function updateWebDAVIfUnchanged(config, bookmarks, expected) {
  const { data, unchanged } = await readWebDAV(config);
  if (!sameContent(data, expected)) {
    throw createRemoteChangedError();
  }
  if (await updateWebDAV(config, bookmarks, unchanged)) return;
  if (!(await isRemoteUnchanged(config, expected))) {
    throw createRemoteChangedError();
  }
  await updateWebDAV(config, bookmarks);
}

async function loadConfig() {
  const result = await browser.storage.sync.get([
    "webdavUrl",
    "webdavUsername",
    "webdavPassword",
    "checkIntervalMinutes",
    "confirmMode",
  ]);

  return {
    url: result.webdavUrl || "",
    username: result.webdavUsername || "",
    password: result.webdavPassword || "",
    // Minutes; none (or 0) means 5, and never less than one: a negative
    // interval would sync non-stop
    checkInterval: Math.max(1, parseInt(result.checkIntervalMinutes, 10) || 5),
    // "always": confirm every sync that adds or removes something.
    // "removals" (default): confirm only removals from this browser and large changes.
    confirmMode: result.confirmMode === "always" ? "always" : "removals",
  };
}

// ============================================
// EXPORTS
// ============================================

// For eval-based loading in tests
({
  WEBDAV_TIMEOUT_MS,
  basicAuthorization,
  addCacheBuster,
  webdavFile,
  readWebDAV,
  fetchWebDAV,
  webdavFolderExists,
  updateWebDAV,
  createRemoteChangedError,
  isRemoteUnchanged,
  updateWebDAVIfUnchanged,
  loadConfig,
});
