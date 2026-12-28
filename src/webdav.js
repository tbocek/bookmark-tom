/**
 * WebDAV operations for bookmark sync
 */

// Every request gives up after this long. Syncs, Proceed and pushes run one at
// a time, so a server that stops answering would otherwise hold all of them
// up until Firefox gives up on the connection, which can take minutes.
const WEBDAV_TIMEOUT_MS = 30000;

/**
 * The Basic auth value for username:password, as UTF-8: what browsers send
 * and servers expect (btoa alone takes Latin-1 and rejects anything else).
 */
function basicAuthorization(username, password) {
  const bytes = new TextEncoder().encode(`${username}:${password}`);
  return "Basic " + btoa(String.fromCharCode(...bytes));
}

/**
 * A request to the WebDAV server of `config` ({ url, username, password }):
 * without cookies, never answered from the browser's cache, and given up
 * after WEBDAV_TIMEOUT_MS with an error that says so. `read` gets the
 * response, within the same time limit.
 */
async function webdavRequest(config, url, options, read = (response) => response) {
  const headers = new Headers(options.headers);
  headers.set("Authorization", basicAuthorization(config.username, config.password));
  const signal = AbortSignal.timeout(WEBDAV_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      ...options,
      headers,
      credentials: "omit",
      cache: "no-store",
      signal,
    });
    return await read(response);
  } catch (error) {
    if (signal.aborted) {
      throw new Error(
        `WebDAV server did not answer within ${WEBDAV_TIMEOUT_MS / 1000} seconds`,
      );
    }
    throw error;
  }
}

/** The error for an answer that is not what was asked for. */
function httpError(status) {
  const hint =
    status === 401 || status === 403
      ? " - check username and password"
      : status === 404 || status === 409
        ? " - does the folder for the file exist on the server?"
        : "";
  return new Error(`HTTP error! status: ${status}${hint}`);
}

/**
 * What tells one bookmark file from another: its address and the login. Some
 * servers serve each account its own file at the same address (Nextcloud's
 * /remote.php/webdav/).
 */
function webdavFile(config) {
  return JSON.stringify([config.url, config.username]);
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
    config.url,
    {},
    async (response) => {
      if (response.status === 404) {
        return { text: "", unchanged: { "If-None-Match": "*" } };
      }
      if (!response.ok) throw httpError(response.status);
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

  // Not overwritten: it may be another file (a wrong address, a login page)
  const whatToDo = "check the address, or repair or delete the file on the server";
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    // With what was read: a write that was cut off can be sent again
    throw Object.assign(
      new Error(`Remote file is not valid JSON (${error.message}): ${whatToDo}`),
      { text, unchanged },
    );
  }
  if (!Array.isArray(data) || data.some((entry) => !entry || typeof entry !== "object")) {
    throw new Error(`Remote file is not a bookmark list: ${whatToDo}`);
  }
  return { data, unchanged };
}

/** Read the file: its bookmarks and tombstones, null if missing or empty. */
async function fetchWebDAV(config) {
  return (await readWebDAV(config)).data;
}

/** The file's text for these bookmarks and tombstones. */
function fileText(bookmarks) {
  return JSON.stringify(bookmarks, null, 2);
}

/**
 * Is `text` the beginning of the file for `bookmarks`: did its write stop
 * halfway? The cut may have split a character, which reads as U+FFFD.
 */
function isCutOff(text, bookmarks) {
  return fileText(bookmarks).startsWith(text.replace(/\uFFFD+$/, ""));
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
      body: fileText(bookmarks),
    });
  } catch (error) {
    if (await holdsAlready(config, bookmarks)) return true;
    throw error;
  }
  if (response.status === 412 && Object.keys(conditions).length > 0) return false;
  if (!response.ok) {
    if (await holdsAlready(config, bookmarks)) return true;
    throw httpError(response.status);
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
  if (response.ok) return true;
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
 * @param {Function} [beforeWrite] - Called once a write is about to be sent
 * @throws {Error} with `remoteChanged: true` if the file changed; nothing is written
 */
async function updateWebDAVIfUnchanged(config, bookmarks, expected, beforeWrite = async () => {}) {
  const { data, unchanged } = await readWebDAV(config);
  if (!sameContent(data, expected)) {
    throw createRemoteChangedError();
  }
  // Nothing to write (a sync that only changed this browser). A write would
  // give the file a new version for the same content, which the other
  // machines could not tell from a server that handles versions badly.
  if (sameContent(data, bookmarks)) return;
  await beforeWrite();
  if (await updateWebDAV(config, bookmarks, unchanged)) return;
  if (!(await isRemoteUnchanged(config, expected))) {
    throw createRemoteChangedError();
  }
  await updateWebDAV(config, bookmarks);
}

// A timer's delay is a 32-bit number of milliseconds, about 25 days
const MAX_CHECK_INTERVAL_MINUTES = Math.floor((2 ** 31 - 1) / 60000);

async function loadConfig() {
  const result = await browser.storage.sync.get([
    "webdavUrl",
    "webdavUsername",
    "webdavPassword",
    "checkIntervalMinutes",
    "confirmMode",
  ]);

  return {
    // Without the spaces a pasted address or name can end with
    url: (result.webdavUrl || "").trim(),
    username: (result.webdavUsername || "").trim(),
    password: result.webdavPassword || "",
    // Minutes; none (or 0) means 5. Never less than one, and never more than
    // a timer can take: outside of that it would sync non-stop
    checkInterval: Math.min(
      MAX_CHECK_INTERVAL_MINUTES,
      Math.max(1, parseInt(result.checkIntervalMinutes, 10) || 5),
    ),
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
  webdavFile,
  readWebDAV,
  fetchWebDAV,
  webdavFolderExists,
  isCutOff,
  updateWebDAV,
  createRemoteChangedError,
  isRemoteUnchanged,
  sameContent,
  updateWebDAVIfUnchanged,
  loadConfig,
});
