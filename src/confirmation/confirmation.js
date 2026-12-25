// Find which attribute differs between two bookmarks
function findChangedAttribute(a, b) {
  if (a.title !== b.title) return "title";
  if ((a.url || "") !== (b.url || "")) return "url";
  const pathA = (a.path || []).join("/");
  const pathB = (b.path || []).join("/");
  if (pathA !== pathB) return "path";
  if (a.index !== b.index) return "index";
  return null;
}

// Show an insertion and a deletion of the same bookmark (same title and
// path, same title and url, or same url and path) as one change
function groupChangesForDisplay(changes) {
  let insertions = [...(changes.insertions || [])];
  let deletions = [...(changes.deletions || [])];
  const updates = [...(changes.updates || [])];

  // Helper to check same title + path (a new url). A bookmark and a folder of
  // the same name are two things.
  const isSameTitlePath = (a, b) => {
    if (a.title !== b.title || Boolean(a.url) !== Boolean(b.url)) return false;
    const pathA = (a.path || []).join("/");
    const pathB = (b.path || []).join("/");
    return pathA === pathB;
  };

  // Helper to check same title + url (move)
  const isSameTitleUrl = (a, b) => {
    return a.title === b.title && (a.url || "") === (b.url || "");
  };

  // PASS 1: Match new urls (same title + path)
  let remainingInsertions = [];
  for (const ins of insertions) {
    const matchIdx = deletions.findIndex((del) => isSameTitlePath(ins, del));
    if (matchIdx !== -1) {
      const del = deletions.splice(matchIdx, 1)[0];
      const attr = findChangedAttribute(del, ins);
      updates.push({
        oldBookmark: del,
        newBookmark: ins,
        changedAttribute: attr,
      });
    } else {
      remainingInsertions.push(ins);
    }
  }

  // PASS 2: Match moves (same title + url, different path)
  insertions = remainingInsertions;
  remainingInsertions = [];
  for (const ins of insertions) {
    const matchIdx = deletions.findIndex((del) => isSameTitleUrl(ins, del));
    if (matchIdx !== -1) {
      const del = deletions.splice(matchIdx, 1)[0];
      const attr = findChangedAttribute(del, ins);
      updates.push({
        oldBookmark: del,
        newBookmark: ins,
        changedAttribute: attr,
      });
    } else {
      remainingInsertions.push(ins);
    }
  }

  // PASS 3: Match new titles (same url + path). Folders have no url, so
  // nothing shows that two of them are the same one.
  insertions = remainingInsertions;
  remainingInsertions = [];
  for (const ins of insertions) {
    const matchIdx = ins.url
      ? deletions.findIndex(
          (del) =>
            del.url === ins.url &&
            (del.path || []).join("/") === (ins.path || []).join("/"),
        )
      : -1;
    if (matchIdx !== -1) {
      const del = deletions.splice(matchIdx, 1)[0];
      updates.push({
        oldBookmark: del,
        newBookmark: ins,
        changedAttribute: "title",
      });
    } else {
      remainingInsertions.push(ins);
    }
  }

  return {
    insertions: remainingInsertions,
    deletions: deletions,
    updates,
  };
}

// ============================================
// Rendering
// ============================================

// Lists longer than this show only the first SHOWN_WHEN_SHORTENED rows and a
// "Show all" button. Deletions are always listed in full: they are what the
// page is for.
const SECTION_LIMIT = 8;
const SHOWN_WHEN_SHORTENED = 5;

const SVG_NS = "http://www.w3.org/2000/svg";
const ICON_PATHS = {
  bookmark: "M7 3.5h10a1 1 0 0 1 1 1V21l-6-3.5L6 21V4.5a1 1 0 0 1 1-1z",
  folder:
    "M3.5 6.5a2 2 0 0 1 2-2h3.6l2 2.2h7.4a2 2 0 0 1 2 2v8.8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z",
  reorder: "M8 4v15m0 0-3.5-3.5M8 19l3.5-3.5M16 20V5m0 0-3.5 3.5M16 5l3.5 3.5",
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function icon(name) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("icon");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", ICON_PATHS[name]);
  svg.appendChild(path);
  return svg;
}

function formatPath(path) {
  return (path || []).join(" › ") || "(root)";
}

function plural(count, one, many) {
  return `${count} ${count === 1 ? one : many}`;
}

/** One local change Firefox refused, as a sentence. */
function describeFailure(failure) {
  const name = failure.title || failure.url || "(no title)";
  return `Could not ${failure.action} "${name}" in ${formatPath(failure.path)}: ${failure.error}`;
}

/**
 * A url as text, clickable for web addresses. Links open in a new tab: this
 * tab holds the pending sync.
 */
function urlNode(url) {
  const isWeb = /^(https?|ftp):/i.test(url);
  const node = el(isWeb ? "a" : "span", "row-url", url);
  node.title = url;
  if (isWeb) {
    node.href = url;
    node.target = "_blank";
    node.rel = "noopener noreferrer";
  }
  return node;
}

/** Row skeleton: icon, title line, meta line (filled by the caller). */
function rowBase(bookmark, kind, iconName) {
  const li = el("li", `row row-${kind}`);
  const iconWrap = el("span", "row-icon");
  iconWrap.appendChild(icon(iconName || (bookmark.url ? "bookmark" : "folder")));

  const main = el("div", "row-main");
  const title = el("div", "row-title", bookmark.title || bookmark.url || "");
  title.title = bookmark.title || "";
  const meta = el("div", "row-meta");
  main.append(title, meta);

  li.append(iconWrap, main);
  return { li, meta };
}

function bookmarkRow(kind) {
  return (bookmark) => {
    const { li, meta } = rowBase(bookmark, kind);
    const path = el("span", "row-path", formatPath(bookmark.path));
    path.title = formatPath(bookmark.path);
    meta.appendChild(path);
    if (bookmark.url) meta.appendChild(urlNode(bookmark.url));
    return li;
  };
}

function moveRow(update) {
  const { li, meta } = rowBase(update.newBookmark, "move");
  meta.append(
    el("span", "row-path row-old", formatPath(update.oldBookmark.path)),
    el("span", "row-arrow", "→"),
    el("span", "row-path row-new", formatPath(update.newBookmark.path)),
  );
  return li;
}

function changeRow(update) {
  const { oldBookmark, newBookmark, changedAttribute } = update;
  const { li, meta } = rowBase(newBookmark, "change");
  meta.appendChild(el("span", "row-path", formatPath(newBookmark.path)));
  if (changedAttribute === "url") {
    const oldUrl = urlNode(oldBookmark.url || "");
    oldUrl.classList.add("row-old");
    meta.append(oldUrl, el("span", "row-arrow", "→"), urlNode(newBookmark.url || ""));
  } else {
    meta.append(
      el("span", "row-old", oldBookmark[changedAttribute] ?? ""),
      el("span", "row-arrow", "→"),
      el("span", "row-new", newBookmark[changedAttribute] ?? ""),
    );
  }
  return li;
}

function positionRow(group) {
  const { li, meta } = rowBase({ title: group.path, url: "" }, "position", "reorder");
  meta.textContent = plural(group.count, "bookmark reordered", "bookmarks reordered");
  return li;
}

/** Position-only updates, one entry per folder. */
function groupPositions(updates) {
  const byPath = new Map();
  for (const update of updates) {
    const key = formatPath(update.newBookmark.path);
    byPath.set(key, (byPath.get(key) || 0) + 1);
  }
  return [...byPath].map(([path, count]) => ({ path, count }));
}

/** A collapsible section for one kind of change. */
function section({ kind, label, hint, items, render, shorten = true }) {
  const details = el("details", `section section-${kind}`);
  details.open = true;

  const summary = el("summary");
  summary.append(
    el("span", `badge badge-${kind}`, label),
    el("span", "count", String(items.length)),
    el("span", "hint", hint),
  );
  details.appendChild(summary);

  const list = el("ul", "rows");
  const shown =
    shorten && items.length > SECTION_LIMIT ? SHOWN_WHEN_SHORTENED : items.length;
  items.slice(0, shown).forEach((item) => list.appendChild(render(item)));
  details.appendChild(list);

  if (shown < items.length) {
    const more = el("button", "link show-more", `Show all ${items.length}`);
    more.type = "button";
    more.addEventListener("click", () => {
      items.slice(shown).forEach((item) => list.appendChild(render(item)));
      more.remove();
    });
    details.appendChild(more);
  }
  return details;
}

/**
 * Render all changes for one destination into `container`; removes the
 * container when there is nothing to show.
 * @returns {number} number of bookmarks this destination loses
 */
function renderGroup(container, { title, subtitle, iconSrc, place, changes }) {
  const deletions = changes.deletions || [];
  const insertions = changes.insertions || [];
  const updates = changes.updates || [];
  const moves = updates.filter((u) => u.changedAttribute === "path");
  const edits = updates.filter(
    (u) => u.changedAttribute === "url" || u.changedAttribute === "title",
  );
  const positions = groupPositions(
    updates.filter((u) => u.changedAttribute === "index"),
  );
  const reordered = positions.reduce((sum, p) => sum + p.count, 0);

  if (!deletions.length && !insertions.length && !moves.length && !edits.length && !reordered) {
    container.remove();
    return 0;
  }

  const head = el("div", "group-head");
  const img = el("img", "direction-icon");
  img.src = iconSrc;
  img.alt = "";
  const titles = el("div", "group-title");
  titles.append(el("h2", null, title), el("p", "group-subtitle", subtitle));
  const chips = el("div", "chips");
  const chip = (kind, text) => chips.appendChild(el("span", `chip chip-${kind}`, text));
  if (deletions.length) chip("delete", `${deletions.length} deleted`);
  if (insertions.length) chip("add", `${insertions.length} added`);
  if (moves.length) chip("move", `${moves.length} moved`);
  if (edits.length) chip("change", `${edits.length} changed`);
  if (reordered) chip("position", `${reordered} reordered`);
  head.append(img, titles, chips);
  container.appendChild(head);

  if (deletions.length) {
    container.appendChild(
      section({
        kind: "delete",
        label: "Delete",
        hint: `removed from ${place}`,
        items: deletions,
        render: bookmarkRow("delete"),
        shorten: false,
      }),
    );
  }
  if (insertions.length) {
    container.appendChild(
      section({
        kind: "add",
        label: "Add",
        hint: `added to ${place}`,
        items: insertions,
        render: bookmarkRow("add"),
      }),
    );
  }
  if (moves.length) {
    container.appendChild(
      section({
        kind: "move",
        label: "Move",
        hint: `moved to another folder in ${place}`,
        items: moves,
        render: moveRow,
      }),
    );
  }
  if (edits.length) {
    container.appendChild(
      section({
        kind: "change",
        label: "Change",
        hint: `updated in ${place}`,
        items: edits,
        render: changeRow,
      }),
    );
  }
  if (reordered) {
    container.appendChild(
      section({
        kind: "position",
        label: "Order",
        hint: "new position within the folder",
        items: positions,
        render: positionRow,
      }),
    );
  }
  return deletions.length;
}

document.addEventListener("DOMContentLoaded", async function () {
  // Request data from background script via message (not storage)
  const data = await browser.runtime.sendMessage({
    command: "getConfirmationData",
  });
  let { localChanges, remoteChanges } = data || {};

  // Pair insert/delete of the same bookmark as moves and edits for display
  localChanges = groupChangesForDisplay(localChanges || {});
  remoteChanges = groupChangesForDisplay(remoteChanges || {});

  const actionSummary = document.getElementById("action-summary");
  const actionError = document.getElementById("action-error");
  const proceedButton = document.getElementById("confirm-force");
  const spinner1 = document.getElementById("spinner1");

  /** Show why an action failed, with the refused changes if there are any. */
  function showActionError(prefix, result) {
    actionError.replaceChildren(
      `${prefix}: ${result?.error || "unknown error"}`,
    );
    const failures = result?.failures || [];
    if (failures.length) {
      const list = el("ul");
      failures.forEach((failure) =>
        list.appendChild(el("li", null, describeFailure(failure))),
      );
      actionError.appendChild(list);
    }
  }

  const deletedHere = renderGroup(document.getElementById("group-local"), {
    title: "This browser",
    subtitle: "Changes coming from WebDAV",
    iconSrc: "../icons/cloud2machine.svg",
    place: "this browser",
    changes: localChanges,
  });
  const deletedRemote = renderGroup(document.getElementById("group-remote"), {
    title: "WebDAV",
    subtitle: "Your changes going to WebDAV",
    iconSrc: "../icons/machine2cloud.svg",
    place: "WebDAV",
    changes: remoteChanges,
  });

  // State the consequence of Proceed next to the button
  if (!data) {
    // A tab restored after a browser restart, or one a newer sync replaced
    proceedButton.disabled = true;
    actionSummary.textContent =
      "These changes are out of date. Close this tab; the next sync shows the current ones.";
  } else if (deletedHere > 0) {
    actionSummary.append(
      "Proceed ",
      el("strong", null, `deletes ${plural(deletedHere, "bookmark", "bookmarks")}`),
      " from this browser",
      deletedRemote > 0 ? ` and ${deletedRemote} from WebDAV.` : ".",
    );
  } else if (deletedRemote > 0) {
    actionSummary.textContent = `Proceed deletes ${plural(deletedRemote, "bookmark", "bookmarks")} from WebDAV.`;
  }

  // Helper to show spinner
  function showSpinner(spinner) {
    spinner.classList.remove("hidden");
  }

  // Proceed: one click applies the changes once
  proceedButton.addEventListener("click", async function () {
    proceedButton.disabled = true;
    actionError.replaceChildren();
    showSpinner(spinner1);

    let result;
    try {
      result = await browser.runtime.sendMessage({ action: "Sync", id: data?.id });
    } catch (error) {
      result = { success: false, error: error.message };
    }
    // On success the background closes this tab; when the changes were out
    // of date it reloads or closes it with the current ones
    if (result?.success || result?.resynced) return;

    spinner1.classList.add("hidden");
    showActionError("Proceed failed", result);
    // A network or server error can be retried. Out of date or partly
    // applied changes cannot: the next sync works out what is left.
    proceedButton.disabled = Boolean(result?.expired || result?.failures?.length);
  });

  document.getElementById("cancel").addEventListener("click", function () {
    browser.runtime.sendMessage({ action: "cancelChanges" });
  });

  // "This version is master": overwrite WebDAV with this browser's bookmarks.
  // Destructive for the remote, so the first click only arms the button.
  const forcePushButton = document.getElementById("force-push-local");
  const forcePushLabel = forcePushButton.querySelector(".button-text");
  const spinner7 = document.getElementById("spinner7");
  const forcePushIdleText = forcePushLabel.textContent;
  let forcePushDisarm = null;

  forcePushButton.addEventListener("click", async function () {
    if (!forcePushDisarm) {
      forcePushButton.classList.add("armed");
      forcePushLabel.textContent = "Click again to overwrite WebDAV";
      forcePushDisarm = setTimeout(() => {
        forcePushButton.classList.remove("armed");
        forcePushLabel.textContent = forcePushIdleText;
        forcePushDisarm = null;
      }, 5000);
      return;
    }

    clearTimeout(forcePushDisarm);
    forcePushDisarm = null;
    forcePushButton.disabled = true;
    actionError.replaceChildren();
    showSpinner(spinner7);

    // On success the background normally closes this tab
    let result;
    try {
      result = await browser.runtime.sendMessage({ command: "forcePushLocal" });
    } catch (error) {
      result = { success: false, error: error.message };
    }
    spinner7.classList.add("hidden");
    if (result && result.success) {
      forcePushLabel.textContent = "Pushed - you can close this tab";
    } else {
      forcePushButton.disabled = false;
      forcePushButton.classList.remove("armed");
      forcePushLabel.textContent = forcePushIdleText;
      showActionError("Push failed", result);
    }
  });
});
