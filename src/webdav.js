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

/** fetch() options that make the request give up after WEBDAV_TIMEOUT_MS. */
function withTimeout(options) {
  return { ...options, signal: AbortSignal.timeout(WEBDAV_TIMEOUT_MS) };
}

/** Turn the abort from withTimeout into an error that says what happened. */
function describeTimeout(error) {
  if (error && error.name === "TimeoutError") {
    return new Error(
      `WebDAV server did not answer within ${WEBDAV_TIMEOUT_MS / 1000} seconds`,
    );
  }
  return error;
}

function createWebDAVHeaders(username, password, isWrite = false) {
  const headers = new Headers();
  headers.set("Authorization", basicAuthorization(username, password));
  if (isWrite) {
    headers.set("Content-Type", "application/json");
  }
  return headers;
}

function addCacheBuster(url) {
  const cacheBuster = `cb=${Date.now()}`;
  return url.includes("?") ? `${url}&${cacheBuster}` : `${url}?${cacheBuster}`;
}

async function fetchWebDAV(url, username, password) {
  if (!url) {
    console.warn("fetchWebDAV: No URL configured");
    return null;
  }

  const headers = createWebDAVHeaders(username, password);

  // Only a missing or empty file means "no remote state yet" (null). Anything
  // else - network failure, auth or server error, content that is not a
  // bookmark list - throws: callers treat null as an empty remote and would
  // overwrite it with the local bookmarks, dropping every tombstone.
  let text;
  try {
    const response = await fetch(
      addCacheBuster(url),
      withTimeout({ headers, credentials: "omit" }),
    );

    if (response.status === 404) {
      return null;
    }
    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }

    // The timeout also covers reading the body
    text = await response.text();
  } catch (error) {
    throw describeTimeout(error);
  }

  if (!text || text.trim() === "") {
    return null;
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
  return data;
}

async function updateWebDAV(url, username, password, bookmarks) {
  const headers = createWebDAVHeaders(username, password, true);

  let response;
  try {
    response = await fetch(
      url,
      withTimeout({
        method: "PUT",
        headers,
        credentials: "omit",
        body: JSON.stringify(bookmarks, null, 2),
      }),
    );
  } catch (error) {
    throw describeTimeout(error);
  }

  if (!response.ok) {
    throw new Error(`HTTP error! status: ${response.status}`);
  }
}

/**
 * Does the folder of the file at `url` exist? Worth asking when the file is
 * missing: the first sync creates the file, but not the folder.
 * @returns {Promise<boolean|null>} null if the server does not tell (it does
 *   not allow PROPFIND, or answers something else)
 */
async function webdavFolderExists(url, username, password) {
  const headers = createWebDAVHeaders(username, password);
  headers.set("Depth", "0");
  let response;
  try {
    response = await fetch(
      new URL(".", url).href,
      withTimeout({ method: "PROPFIND", headers, credentials: "omit" }),
    );
  } catch (error) {
    throw describeTimeout(error);
  }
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
async function isRemoteUnchanged(url, username, password, expected) {
  const current = await fetchWebDAV(url, username, password);
  return JSON.stringify(current) === JSON.stringify(expected ?? null);
}

/**
 * Write the remote file only if it still holds what the caller based its
 * changes on. Another machine may have synced in between (or a confirmation
 * page sat open for minutes); overwriting would drop its changes and bring its
 * deletions back.
 *
 * The check re-reads the file and compares content, which works on every
 * WebDAV server. It narrows the race to the moment between this read and the
 * write; it does not close it the way an If-Match header would.
 *
 * @param {Array|null} expected - The remote state as returned by fetchWebDAV
 *   when the caller read it (null if the file was missing or empty)
 * @throws {Error} with `remoteChanged: true` if the file changed; nothing is written
 */
async function updateWebDAVIfUnchanged(
  url,
  username,
  password,
  bookmarks,
  expected,
) {
  if (!(await isRemoteUnchanged(url, username, password, expected))) {
    throw createRemoteChangedError();
  }
  await updateWebDAV(url, username, password, bookmarks);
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
  withTimeout,
  describeTimeout,
  createWebDAVHeaders,
  addCacheBuster,
  fetchWebDAV,
  webdavFolderExists,
  updateWebDAV,
  createRemoteChangedError,
  isRemoteUnchanged,
  updateWebDAVIfUnchanged,
  loadConfig,
});
