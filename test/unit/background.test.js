import { expect } from "chai";
import sinon from "sinon";
import { loadModule } from "../setup.js";
import { fakeBookmarks, separator } from "../fake-bookmarks.js";

// Load dependencies in order (matching manifest.json load order)
const syncMod = loadModule("src/sync.js");

// Make sync.js functions available globally (as they would be in the browser)
global.arraysEqual = syncMod.arraysEqual;
global.calcSyncChanges = syncMod.calcSyncChanges;
global.createTombstone = syncMod.createTombstone;
global.bookmarkKey = syncMod.bookmarkKey;
global.movedKeys = syncMod.movedKeys;
global.placeFreeKey = syncMod.placeFreeKey;
global.folderKey = syncMod.folderKey;
global.foldersHolding = syncMod.foldersHolding;
global.getActive = syncMod.getActive;
global.getTombstones = syncMod.getTombstones;
global.isTombstone = syncMod.isTombstone;
global.isFolder = syncMod.isFolder;
global.ROOT_FOLDER_NAMES = syncMod.ROOT_FOLDER_NAMES;
global.syncTitle = syncMod.syncTitle;
global.rootFolderId = syncMod.rootFolderId;
global.canonicalizeRootNames = syncMod.canonicalizeRootNames;
global.rootFolderIndex = syncMod.rootFolderIndex;
global.normalizeStoredState = syncMod.normalizeStoredState;
global.baselineAfterApply = syncMod.baselineAfterApply;
global.baselineKnownTo = syncMod.baselineKnownTo;

// Load storage.js and make functions global
const storageMod = loadModule("src/storage.js");
global.getLocalTombstones = storageMod.getLocalTombstones;
global.saveLocalTombstones = storageMod.saveLocalTombstones;
global.addLocalTombstones = storageMod.addLocalTombstones;
global.getLastSyncedState = storageMod.getLastSyncedState;
global.saveLastSyncedState = storageMod.saveLastSyncedState;
global.isBaselineAgreed = storageMod.isBaselineAgreed;
global.saveDebugLog = storageMod.saveDebugLog;
global.getDebugLogs = storageMod.getDebugLogs;

// Load webdav.js and make functions global
const webdavMod = loadModule("src/webdav.js");
global.fetchWebDAV = webdavMod.fetchWebDAV;
global.webdavFile = webdavMod.webdavFile;
global.updateWebDAV = webdavMod.updateWebDAV;
global.createRemoteChangedError = webdavMod.createRemoteChangedError;
global.isRemoteUnchanged = webdavMod.isRemoteUnchanged;
global.updateWebDAVIfUnchanged = webdavMod.updateWebDAVIfUnchanged;
global.loadConfig = webdavMod.loadConfig;

// Load bookmarks.js and make functions global
const bookmarksMod = loadModule("src/bookmarks.js");
global.rootNameMap = bookmarksMod.rootNameMap;
global.retrieveLocalBookmarks = bookmarksMod.retrieveLocalBookmarks;
global.getLocalBookmarksSnapshot = bookmarksMod.getLocalBookmarksSnapshot;
global.takeOwnEvent = bookmarksMod.takeOwnEvent;
global.ownBookmarks = bookmarksMod.ownBookmarks;
global.isSeparator = bookmarksMod.isSeparator;
global.firefoxIndex = bookmarksMod.firefoxIndex;
global.buildIdMap = bookmarksMod.buildIdMap;
global.entriesRemovedBy = bookmarksMod.entriesRemovedBy;
global.updateIdMap = bookmarksMod.updateIdMap;
global.modifyLocalBookmarks = bookmarksMod.modifyLocalBookmarks;
global.applyFailure = bookmarksMod.applyFailure;
global.arrangeFolders = bookmarksMod.arrangeFolders;
global.removeIfStillIn = bookmarksMod.removeIfStillIn;
global.loadIdMap = bookmarksMod.loadIdMap;
global.recordBookmarkEvent = bookmarksMod.recordBookmarkEvent;
global.childKey = bookmarksMod.childKey;

// Now load background.js
const bgMod = loadModule("src/background.js");
const {
  keptTombstones,
  buildMasterRemoteState,
  needsConfirmation,
  runExclusive,
  handleForcePushLocal,
  handleClearTombstones,
  initializeBaseline,
  handleSync,
  applySync,
  syncAllBookmarks,
  queueBookmarkEvent,
  displayConfirmationPage,
  closeConfirmationWindow,
  removeDuplicateBookmarks,
  removeAllDuplicates,
  formatSyncTime,
} = bgMod;

describe("Background Module", () => {
  beforeEach(() => {
    sinon.resetBehavior();
    browser.bookmarks.get.reset();
    browser.bookmarks.getTree.reset();
    browser.bookmarks.getChildren.reset();
    browser.bookmarks.create.reset();
    browser.bookmarks.remove.reset();
    browser.bookmarks.move.reset();
    browser.storage.local.get.reset();
    browser.storage.local.set.reset();
    global.fetch.reset();

    // Default resolves
    browser.bookmarks.create.resolves({ id: "new1" });
    browser.bookmarks.remove.resolves();
    browser.bookmarks.move.resolves();
    browser.storage.local.get.resolves({});
    browser.storage.local.set.resolves();
    // The children of a folder in whatever tree the test serves
    browser.bookmarks.getChildren.callsFake(async (id) => {
      const find = (nodes) => {
        for (const n of nodes || []) {
          if (n.id === id) return n;
          const inside = find(n.children);
          if (inside) return inside;
        }
        return null;
      };
      const folder = find(await browser.bookmarks.getTree());
      return ((folder && folder.children) || []).map((c) => ({ ...c, parentId: id }));
    });
  });

  afterEach(() => {
    sinon.restore();
  });

  // ============================================
  // formatSyncTime
  // ============================================

  describe("formatSyncTime()", () => {
    it("returns a date string", () => {
      const result = formatSyncTime();
      expect(result).to.be.a("string");
      expect(result.length).to.be.greaterThan(0);
    });
  });

  // ============================================
  // keptTombstones
  // ============================================

  describe("keptTombstones()", () => {
    const keeps = (tombstone, active) => keptTombstones(active, [tombstone]).length === 1;

    it("keeps one tombstone per bookmark: the first, with its date", () => {
      const tombstone = (deletedAt) => ({ title: "X", url: "http://x.com", path: ["Toolbar"], deleted: true, deletedAt });

      const kept = keptTombstones([], [tombstone(1)], [tombstone(2), { title: "Y", url: "http://y.com", path: ["Toolbar"] }]);

      expect(kept).to.deep.equal([tombstone(1)]);
    });

    it("removes folder tombstone when folder has active content", () => {
      const tombstone = {
        title: "F",
        path: ["Toolbar"],
        deleted: true,
        deletedAt: Date.now(),
      };
      const activeBookmarks = [
        { title: "X", url: "http://x.com", path: ["Toolbar", "F"], index: 0 },
      ];
      // Folder has content -> should NOT keep tombstone
      expect(keeps(tombstone, activeBookmarks)).to.be.false;
    });

    it("keeps folder tombstone when folder has no content", () => {
      const tombstone = {
        title: "F",
        path: ["Toolbar"],
        deleted: true,
        deletedAt: Date.now(),
      };
      const activeBookmarks = [
        { title: "X", url: "http://x.com", path: ["Other"], index: 0 },
      ];
      expect(keeps(tombstone, activeBookmarks)).to.be.true;
    });

    it("removes bookmark tombstone when revived (3-of-3 match)", () => {
      const tombstone = {
        title: "X",
        url: "http://x.com",
        path: ["Toolbar"],
        index: 0,
        deleted: true,
        deletedAt: Date.now(),
      };
      const activeBookmarks = [
        { title: "X", url: "http://x.com", path: ["Toolbar"], index: 0 },
      ];
      expect(keeps(tombstone, activeBookmarks)).to.be.false;
    });

    it("keeps bookmark tombstone when not revived", () => {
      const tombstone = {
        title: "X",
        url: "http://x.com",
        path: ["Toolbar"],
        index: 0,
        deleted: true,
        deletedAt: Date.now(),
      };
      const activeBookmarks = [
        { title: "Y", url: "http://y.com", path: ["Toolbar"], index: 0 },
      ];
      expect(keeps(tombstone, activeBookmarks)).to.be.true;
    });

    it("removes bookmark tombstone when revived with different index", () => {
      // A bookmark is its title, url and folder, not its position
      const tombstone = {
        title: "X",
        url: "http://x.com",
        path: ["Toolbar"],
        index: 0,
        deleted: true,
        deletedAt: Date.now(),
      };
      const activeBookmarks = [
        { title: "X", url: "http://x.com", path: ["Toolbar"], index: 5 },
      ];
      expect(keeps(tombstone, activeBookmarks)).to.be.false;
    });

    it("removes folder tombstone when content is deeply nested", () => {
      const tombstone = {
        title: "F",
        path: ["Toolbar"],
        deleted: true,
        deletedAt: Date.now(),
      };
      const activeBookmarks = [
        {
          title: "X",
          url: "http://x.com",
          path: ["Toolbar", "F", "Sub", "Deep"],
          index: 0,
        },
      ];
      expect(keeps(tombstone, activeBookmarks)).to.be.false;
    });

    it("keeps empty folder tombstone (no content, not revived as folder)", () => {
      const tombstone = {
        title: "EmptyF",
        path: ["Toolbar"],
        deleted: true,
        deletedAt: Date.now(),
      };
      const activeBookmarks = [];
      expect(keeps(tombstone, activeBookmarks)).to.be.true;
    });
  });

  // ============================================
  // Recording a rename (onChanged) from the id map
  // ============================================

  describe("recording a rename", () => {
    // Toolbar > F > [Sub > c, a]
    const tree = [
      {
        id: "root",
        title: "",
        children: [
          {
            id: "tb",
            title: "Toolbar",
            index: 0,
            children: [
              {
                id: "f",
                title: "F",
                index: 0,
                children: [
                  {
                    id: "sub",
                    title: "Sub",
                    index: 0,
                    children: [
                      { id: "c", title: "c", url: "http://c.com", index: 0 },
                    ],
                  },
                  { id: "a", title: "a", url: "http://a.com", index: 1 },
                ],
              },
            ],
          },
        ],
      },
    ];
    // Flat state of the same tree with the folder named `name`
    const flat = (name) => [
      { title: name, path: ["Toolbar"], index: 0 },
      { title: "Sub", path: ["Toolbar", name], index: 0 },
      { title: "c", url: "http://c.com", path: ["Toolbar", name, "Sub"], index: 0 },
      { title: "a", url: "http://a.com", path: ["Toolbar", name], index: 1 },
    ];
    const describeTomb = (t) => `${t.title}|${t.path.join("/")}`;
    const onChanged = queueBookmarkEvent("changed");
    const onRemoved = queueBookmarkEvent("removed");

    let store;
    let clock;
    beforeEach(async () => {
      // The debounced sync after each event must not run
      clock = sinon.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      store = { tombstones: [] };
      browser.storage.local.get.callsFake(async (keys) => {
        const out = {};
        for (const k of [].concat(keys)) if (k in store) out[k] = store[k];
        return out;
      });
      browser.storage.local.set.callsFake(async (obj) => Object.assign(store, obj));
      browser.bookmarks.getTree.resolves(tree);
      await loadIdMap();
      // Firefox has applied the change by the time the listener runs; the
      // recording needs nothing from it but the duplicate check
      browser.bookmarks.get.rejects(new Error("not needed"));
    });

    afterEach(() => {
      clock.restore();
    });

    it("folder rename tombstones the folder and everything inside at the old path", async () => {
      await onChanged("f", { title: "G" });

      expect(store.tombstones.map(describeTomb).sort()).to.deep.equal([
        "F|Toolbar",
        "Sub|Toolbar/F",
        "a|Toolbar/F",
        "c|Toolbar/F/Sub",
      ]);
    });

    it("after a folder rename, changes inside are recorded at the new path", async () => {
      await onChanged("f", { title: "G" });
      store.tombstones = [];

      await onRemoved("c", { parentId: "sub", index: 0, node: { id: "c", title: "c", url: "http://c.com" } });

      expect(store.tombstones.map(describeTomb)).to.deep.equal(["c|Toolbar/G/Sub"]);
    });

    it("the rename then syncs without reviving the old folder", async () => {
      await onChanged("f", { title: "G" });

      const result = syncMod.calcSyncChanges(
        flat("F"),
        [...flat("G"), ...store.tombstones],
        flat("F"),
      );

      const active = result.newState.filter((b) => !b.deleted);
      expect(
        active.filter((b) => b.title === "F" || b.path.includes("F")),
        "nothing left of F",
      ).to.be.empty;
      expect(result.localChanges.insertions, "local insertions").to.be.empty;
      expect(result.localChanges.deletions, "local deletions").to.be.empty;
      expect(result.remoteChanges.insertions).to.have.lengthOf(4);
      expect(result.remoteChanges.deletions).to.have.lengthOf(4);
    });

    it("bookmark rename tombstones only the old bookmark", async () => {
      await onChanged("a", { title: "b" });

      expect(store.tombstones.map(describeTomb)).to.deep.equal(["a|Toolbar/F"]);
    });

    it("url change of a bookmark tombstones the old url", async () => {
      await onChanged("a", { url: "http://new.com/" });

      expect(store.tombstones.map((t) => t.url)).to.deep.equal(["http://a.com"]);
    });

    it("records nothing when nothing changed or the entry is unknown", async () => {
      await onChanged("f", { title: "F" });
      await onChanged("x", { title: "Y" });

      expect(store.tombstones).to.be.empty;
    });
  });

  // ============================================
  // removeDuplicateBookmarks
  // ============================================

  describe("removeDuplicateBookmarks()", () => {
    it("does nothing when no duplicates", async () => {
      browser.bookmarks.get.resolves([
        { id: "bm1", title: "X", url: "http://x.com", parentId: "toolbar" },
      ]);
      browser.bookmarks.getChildren.resolves([
        { id: "bm1", title: "X", url: "http://x.com" },
        { id: "bm2", title: "Y", url: "http://y.com" },
      ]);

      await removeDuplicateBookmarks("bm1");

      expect(browser.bookmarks.remove.called).to.be.false;
    });

    it("removes duplicate bookmark (same title/url, different id)", async () => {
      browser.bookmarks.get.resolves([
        { id: "bm1", title: "X", url: "http://x.com", parentId: "toolbar" },
      ]);
      browser.bookmarks.getChildren.resolves([
        { id: "bm1", title: "X", url: "http://x.com" },
        { id: "bm2", title: "X", url: "http://x.com" }, // duplicate
      ]);

      await removeDuplicateBookmarks("bm1");

      expect(browser.bookmarks.remove.calledOnce).to.be.true;
      expect(browser.bookmarks.remove.firstCall.args[0]).to.equal("bm2");
    });

    it("leaves a copy the user moved to another folder after the folder was read", async () => {
      browser.bookmarks.get
        .withArgs("bm1")
        .resolves([{ id: "bm1", title: "X", url: "http://x.com", parentId: "toolbar" }]);
      browser.bookmarks.get
        .withArgs("bm2")
        .resolves([{ id: "bm2", title: "X", url: "http://x.com", parentId: "other" }]);
      browser.bookmarks.getChildren.resolves([
        { id: "bm1", title: "X", url: "http://x.com" },
        { id: "bm2", title: "X", url: "http://x.com" },
      ]);

      await removeDuplicateBookmarks("bm1");

      expect(browser.bookmarks.remove.called).to.be.false;
    });

    it("merges duplicate folder children before removing", async () => {
      browser.bookmarks.get.resolves([
        { id: "f1", title: "Folder", parentId: "toolbar" }, // No url = folder
      ]);
      browser.bookmarks.getChildren.withArgs("toolbar").resolves([
        { id: "f1", title: "Folder" },
        { id: "f2", title: "Folder" }, // duplicate folder
      ]);
      browser.bookmarks.getChildren
        .withArgs("f2")
        .resolves([
          { id: "child1", title: "A", url: "http://a.com", index: 0 },
        ]);
      browser.bookmarks.getChildren.withArgs("f1").resolves([]); // for recursive check

      // The folder the change was about
      browser.bookmarks.get
        .withArgs("f2")
        .resolves([{ id: "f2", title: "Folder", parentId: "toolbar" }]);
      browser.bookmarks.get
        .withArgs("toolbar")
        .resolves([{ id: "toolbar", title: "Toolbar", parentId: "root" }]);
      browser.bookmarks.get
        .withArgs("root")
        .resolves([{ id: "root", title: "" }]);

      browser.storage.local.get.resolves({ tombstones: [] });

      await removeDuplicateBookmarks("f1");

      // Child should be moved to f1
      expect(browser.bookmarks.move.calledWith("child1", { parentId: "f1" })).to
        .be.true;
      // Duplicate folder f2 should be removed
      expect(browser.bookmarks.remove.calledWith("f2")).to.be.true;
    });

    it("leaves separators alone: they all look alike but are not copies", async () => {
      const separator = (id) => ({ id, title: "", url: "data:", type: "separator", parentId: "toolbar" });
      browser.bookmarks.get.resolves([separator("s1")]);
      browser.bookmarks.getChildren.resolves([separator("s1"), separator("s2")]);

      await removeDuplicateBookmarks("s1");

      expect(browser.bookmarks.remove.called).to.be.false;
    });

    it("does not look through a folder that had no copy", async () => {
      browser.bookmarks.get.resolves([{ id: "f1", title: "Folder", parentId: "toolbar" }]);
      browser.bookmarks.getChildren.withArgs("toolbar").resolves([
        { id: "f1", title: "Folder" },
        { id: "f2", title: "Other" },
      ]);

      await removeDuplicateBookmarks("f1");

      expect(browser.bookmarks.getChildren.calledOnce, "only the folder's siblings").to.be.true;
      expect(browser.bookmarks.remove.called).to.be.false;
    });

    it("leaves folders without a name alone: they are not copies of each other", async () => {
      browser.bookmarks.get.resolves([{ id: "n1", title: "", parentId: "toolbar" }]);
      browser.bookmarks.getChildren.withArgs("toolbar").resolves([
        { id: "n1", title: "" },
        { id: "n2", title: "" },
      ]);

      await removeDuplicateBookmarks("n1");

      expect(browser.bookmarks.move.called, "nothing moved").to.be.false;
      expect(browser.bookmarks.remove.called, "nothing removed").to.be.false;
    });

    it("keeps the copy the user just put there", async () => {
      browser.bookmarks.get.resolves([{ id: "bm2", title: "X", url: "http://x.com", parentId: "toolbar" }]);
      browser.bookmarks.getChildren.resolves([
        { id: "bm1", title: "X", url: "http://x.com" },
        { id: "bm2", title: "X", url: "http://x.com" },
      ]);

      await removeDuplicateBookmarks("bm2");

      expect(browser.bookmarks.remove.calledOnceWith("bm1")).to.be.true;
    });

    it("handles bookmark not found gracefully", async () => {
      browser.bookmarks.get.rejects(new Error("Not found"));

      // Should not throw
      await removeDuplicateBookmarks("nonexistent");
    });
  });

  // ============================================
  // "This version is master"
  // ============================================

  const bm = (title, folder, index = 0) => ({
    title,
    url: `http://${title.toLowerCase()}.com`,
    path: ["Toolbar", ...(folder ? [folder] : [])],
    index,
  });
  const folder = (title, index) => ({ title, path: ["Toolbar"], index });
  const tomb = (entry, deletedAt = 1000) => ({
    ...entry,
    url: entry.url || "",
    deleted: true,
    deletedAt,
  });
  const key = (b) =>
    `${b.title}|${(b.path || []).join("/")}|${b.url || ""}${b.deleted ? " [DEL]" : ""}`;

  describe("buildMasterRemoteState()", () => {
    it("pushes the local bookmarks and tombstones what only remote has", () => {
      const local = [folder("P", 0), bm("X", "P")];
      const remote = [folder("P", 0), bm("X", "P"), bm("Dup", "P", 1)];

      const result = buildMasterRemoteState(local, [], remote);

      expect(result.filter((b) => !b.deleted).map(key)).to.deep.equal(
        local.map(key),
      );
      expect(result.filter((b) => b.deleted).map(key)).to.deep.equal([
        "Dup|Toolbar/P|http://dup.com [DEL]",
      ]);
    });

    it("keeps existing tombstones with their original deletedAt", () => {
      const old = tomb(bm("Gone", "P"), 42);
      const result = buildMasterRemoteState([folder("P", 0)], [], [old]);

      const kept = result.find((b) => b.deleted && b.title === "Gone");
      expect(kept.deletedAt).to.equal(42);
    });

    it("includes local tombstones once, even if remote has the same one", () => {
      const t = tomb(bm("Gone", "P"));
      const result = buildMasterRemoteState([folder("P", 0)], [t], [t]);

      expect(result.filter((b) => b.deleted)).to.have.lengthOf(1);
    });

    it("drops tombstones for entries the master keeps", () => {
      // X is alive locally (different index does not matter), folder F has
      // content locally: neither may be pushed as deleted.
      const local = [folder("F", 0), bm("X", "F", 3)];
      const remote = [tomb(bm("X", "F")), tomb(folder("F", 0))];

      const result = buildMasterRemoteState(local, [], remote);

      expect(result.filter((b) => b.deleted)).to.be.empty;
    });

    it("does not tombstone remote entries that only differ by index", () => {
      const result = buildMasterRemoteState(
        [bm("X", null, 0)],
        [],
        [bm("X", null, 7)],
      );
      expect(result.filter((b) => b.deleted)).to.be.empty;
    });

    it("other machines converge to the master on their next sync", () => {
      // Machine A moved X from P to Q and also has a duplicate D in P.
      // Machine B (stale, the chosen master) still has X in P and no D.
      const machineA = [folder("P", 0), folder("Q", 1), bm("X", "Q"), bm("D", "P")];
      const machineB = [folder("P", 0), folder("Q", 1), bm("X", "P")];

      const pushed = buildMasterRemoteState(machineB, [], machineA);

      // A syncs: its baseline and local are what it last pushed
      const result = syncMod.calcSyncChanges(machineA, machineA, pushed);

      expect(result.remoteChanges.insertions, "A pushes nothing back").to.be
        .empty;
      expect(result.remoteChanges.deletions).to.be.empty;
      expect(result.localChanges.deletions.map(key).sort()).to.deep.equal([
        "D|Toolbar/P|http://d.com",
        "X|Toolbar/Q|http://x.com",
      ]);
      expect(result.localChanges.insertions.map(key)).to.deep.equal([
        "X|Toolbar/P|http://x.com",
      ]);
    });
  });

  describe("handleClearTombstones()", () => {
    const config = { url: "http://dav/bm.json", username: "u", password: "p" };
    const day = 24 * 60 * 60 * 1000;
    const tomb = (title, daysAgo) => ({
      title,
      url: `http://${title}.com`,
      path: ["Toolbar"],
      deleted: true,
      deletedAt: Date.now() - daysAgo * day,
    });
    const x = { title: "X", url: "http://x.com", path: ["Toolbar"], index: 0 };
    const puts = () => global.fetch.getCalls().filter((c) => c.args[1] && c.args[1].method === "PUT");
    const serve = (remote) =>
      global.fetch.callsFake(async (url, opts) =>
        opts && opts.method === "PUT"
          ? { ok: true, status: 201 }
          : { status: 200, ok: true, text: async () => JSON.stringify(remote) },
      );

    it("removes the tombstones older than the given days, on WebDAV and here", async () => {
      serve([x, tomb("Old", 40), tomb("New", 2)]);
      browser.storage.local.get.resolves({ tombstones: [tomb("Old", 40), tomb("Mine", 1)] });

      const result = await handleClearTombstones(config, 30);

      expect(result).to.include({ success: true, clearedRemote: 1, clearedLocal: 1 });
      expect(JSON.parse(puts()[0].args[1].body).map((e) => e.title)).to.deep.equal(["X", "New"]);
      const saved = browser.storage.local.set.getCalls().filter((c) => "tombstones" in c.args[0]);
      expect(saved.pop().args[0].tombstones.map((t) => t.title)).to.deep.equal(["Mine"]);
    });

    it("keeps the tombstones here of deletions that have not reached WebDAV yet", async () => {
      serve([x]);
      // Deleted here while WebDAV was down: still in the baseline
      browser.storage.local.get.resolves({
        tombstones: [tomb("Unsynced", 40), tomb("Synced", 40)],
        lastSyncedState: [{ title: "Unsynced", url: "http://Unsynced.com", path: ["Toolbar"], index: 0 }],
      });

      const result = await handleClearTombstones(config, 0);

      expect(result).to.include({ success: true, clearedLocal: 1 });
      const saved = browser.storage.local.set.getCalls().filter((c) => "tombstones" in c.args[0]);
      expect(saved.pop().args[0].tombstones.map((t) => t.title)).to.deep.equal(["Unsynced"]);
    });

    it("writes nothing when no tombstone is old enough", async () => {
      serve([x, tomb("New", 2)]);
      browser.storage.local.get.resolves({ tombstones: [tomb("Mine", 1)] });

      const result = await handleClearTombstones(config, 30);

      expect(result).to.include({ success: true, clearedRemote: 0, clearedLocal: 0 });
      expect(puts()).to.be.empty;
      expect(browser.storage.local.set.getCalls().filter((c) => "tombstones" in c.args[0])).to.be.empty;
    });
  });

  describe("handleForcePushLocal()", () => {
    const config = { url: "http://dav/bm.json", username: "u", password: "p" };
    // Local tree: Toolbar > X
    const tree = [
      {
        id: "root",
        title: "",
        children: [
          {
            id: "tb",
            title: "Toolbar",
            index: 0,
            children: [{ id: "x", title: "X", url: "http://x.com", index: 0 }],
          },
        ],
      },
    ];

    function stubRemote(getResponse) {
      global.fetch.callsFake(async (url, opts) => {
        if (opts && opts.method === "PUT") return { ok: true, status: 201 };
        return getResponse;
      });
    }

    function putCalls() {
      return global.fetch
        .getCalls()
        .filter((c) => c.args[1] && c.args[1].method === "PUT");
    }

    function storedValue(name) {
      const call = browser.storage.local.set
        .getCalls()
        .find((c) => name in c.args[0]);
      return call ? call.args[0][name] : undefined;
    }

    beforeEach(() => {
      browser.bookmarks.getTree.resolves(tree);
    });

    it("overwrites the remote with local bookmarks plus removal tombstones", async () => {
      const remote = [
        { title: "Toolbar", path: [], index: 0 },
        bm("X"),
        bm("Dup", null, 1),
      ];
      stubRemote({
        status: 200,
        ok: true,
        text: sinon.stub().resolves(JSON.stringify(remote)),
      });

      const result = await handleForcePushLocal(config);

      expect(result.success).to.be.true;
      expect(putCalls()).to.have.lengthOf(1);
      const body = JSON.parse(putCalls()[0].args[1].body);
      expect(body.filter((b) => !b.deleted).map((b) => b.title)).to.include.members(
        ["Toolbar", "X"],
      );
      expect(body.filter((b) => b.deleted).map((b) => b.title)).to.deep.equal([
        "Dup",
      ]);

      // Baseline is the pushed local state, so the next sync is a no-op
      expect(storedValue("lastSyncedState").map((b) => b.title)).to.include("X");
      expect(storedValue("baselineAgreedWith")).to.equal(webdavFile(config));
      expect(storedValue("tombstones").map((b) => b.title)).to.deep.equal([
        "Dup",
      ]);
    });

    it("writes the local state when the remote file does not exist yet", async () => {
      stubRemote({ status: 404, ok: false });

      const result = await handleForcePushLocal(config);

      expect(result.success).to.be.true;
      const body = JSON.parse(putCalls()[0].args[1].body);
      expect(body.some((b) => b.deleted)).to.be.false;
    });

    it("aborts without writing anything when the remote cannot be read", async () => {
      stubRemote({ status: 503, ok: false });

      let error = null;
      try {
        await handleForcePushLocal(config);
      } catch (e) {
        error = e;
      }

      expect(error).to.be.an("error");
      expect(putCalls()).to.be.empty;
      expect(storedValue("lastSyncedState")).to.be.undefined;
    });

    it("aborts when another machine writes between its read and its write", async () => {
      let reads = 0;
      global.fetch.callsFake(async (url, opts) => {
        if (opts && opts.method === "PUT") return { ok: true, status: 201 };
        reads++;
        const remote = reads === 1 ? [bm("X")] : [bm("X"), bm("New")];
        return { status: 200, ok: true, text: async () => JSON.stringify(remote) };
      });

      let error = null;
      try {
        await handleForcePushLocal(config);
      } catch (e) {
        error = e;
      }

      expect(error.remoteChanged).to.be.true;
      expect(putCalls()).to.be.empty;
      expect(storedValue("lastSyncedState")).to.be.undefined;
    });

    it("refuses to run without a configured URL", async () => {
      let error = null;
      try {
        await handleForcePushLocal({ url: "" });
      } catch (e) {
        error = e;
      }

      expect(error).to.be.an("error");
      expect(global.fetch.called).to.be.false;
    });
  });

  // ============================================
  // Remote changed since it was read
  // ============================================

  describe("remote changed since it was read", () => {
    const config = { url: "http://dav/bm.json", username: "u", password: "p" };
    const tree = [
      {
        id: "root",
        title: "",
        children: [
          {
            id: "tb",
            title: "Toolbar",
            index: 0,
            children: [{ id: "x", title: "X", url: "http://x.com", index: 0 }],
          },
        ],
      },
    ];
    // What a snapshot of `tree` looks like after a JSON round trip
    const snapshot = [
      { title: "", path: [] },
      { title: "Toolbar", index: 0, path: [] },
      { title: "X", index: 0, path: ["Toolbar"], url: "http://x.com" },
    ];
    const noChanges = { insertions: [], deletions: [], updates: [] };

    // GET serves the next entry of `reads` (repeating the last one); PUT succeeds
    function serveReads(...reads) {
      let n = 0;
      global.fetch.callsFake(async (url, opts) => {
        if (opts && opts.method === "PUT") return { ok: true, status: 201 };
        const remote = reads[Math.min(n++, reads.length - 1)];
        if (remote === null) return { status: 404, ok: false };
        return { status: 200, ok: true, text: async () => JSON.stringify(remote) };
      });
    }
    const putCalls = () =>
      global.fetch.getCalls().filter((c) => c.args[1] && c.args[1].method === "PUT");
    const messages = () =>
      browser.storage.local.set
        .getCalls()
        .map((c) => c.args[0].message)
        .filter(Boolean);

    beforeEach(() => {
      // The top-level sinon.resetBehavior() wipes the setup.js defaults
      browser.runtime.getURL.returns("mockedURL");
      browser.tabs.query.resolves([]);
      browser.tabs.create.resolves({ id: 1 });
      browser.tabs.get.resolves(null);
      browser.tabs.update.resolves();
      browser.tabs.remove.resolves();
      browser.storage.local.remove.resolves();

      browser.bookmarks.getTree.resolves(tree);
      browser.storage.local.get.resolves({
        lastSyncedState: snapshot,
        tombstones: [],
      });
    });

    it("Proceed on a stale confirmation page applies nothing and recalculates", async () => {
      // The page was built while remote held only the Toolbar folder and
      // wants to insert Y locally. Since then another machine pushed X.
      const staleRemote = snapshot.slice(0, 2);
      await displayConfirmationPage({
        localChanges: {
          ...noChanges,
          insertions: [{ title: "Y", url: "http://y.com", path: ["Toolbar"], index: 1 }],
        },
        remoteChanges: noChanges,
        remoteBookmarks: staleRemote,
        pendingNewState: staleRemote,
      });
      serveReads(snapshot);

      await handleSync(config);

      expect(browser.bookmarks.create.called, "no local inserts").to.be.false;
      expect(putCalls(), "nothing written to WebDAV").to.be.empty;
      expect(messages().some((m) => m.includes("WebDAV changed"))).to.be.true;
    });

    it("Proceed writes to WebDAV when the remote is unchanged", async () => {
      await displayConfirmationPage({ localChanges: noChanges, remoteChanges: noChanges, remoteBookmarks: snapshot, pendingNewState: snapshot });
      serveReads(snapshot);

      await handleSync(config);

      expect(putCalls()).to.have.lengthOf(1);
    });

    it("background sync skips its write when the remote changes mid-sync", async () => {
      // First read: file missing -> initial push. Before the push another
      // machine creates the file.
      serveReads(null, snapshot);

      await syncAllBookmarks(config, false);

      expect(putCalls()).to.be.empty;
      expect(messages().some((m) => m.includes("WebDAV changed"))).to.be.true;
    });
  });
  // ============================================
  // needsConfirmation
  // ============================================

  describe("needsConfirmation()", () => {
    const toolbar = { title: "Toolbar", path: [], index: 0 };
    const site = (title, folder = null, index = 0) => ({
      title,
      url: `http://${title.toLowerCase()}.com`,
      path: folder ? ["Toolbar", folder] : ["Toolbar"],
      index,
    });
    const many = (prefix, n) =>
      Array.from({ length: n }, (_, i) => site(`${prefix}${i}`, null, i));
    const none = () => ({ insertions: [], deletions: [], updates: [] });
    // Runs the real merge, then asks the policy
    function decide(baseline, local, remote, mode = "removals") {
      const result = syncMod.calcSyncChanges(baseline, local, remote);
      return needsConfirmation(mode, local, remote, result.newState, result);
    }

    it("pushes your own new bookmark without asking", () => {
      const base = [toolbar, site("X")];
      expect(decide(base, [...base, site("Y", null, 1)], base)).to.be.false;
    });

    it("pulls another machine's new bookmark without asking", () => {
      const base = [toolbar, site("X")];
      expect(decide(base, base, [...base, site("Z", null, 1)])).to.be.false;
    });

    it("follows another machine's move without asking", () => {
      const base = [toolbar, { title: "F", path: ["Toolbar"], index: 1 }, site("X")];
      const moved = [toolbar, { title: "F", path: ["Toolbar"], index: 1 }, site("X", "F")];
      const remote = [...moved, tomb(site("X"))];
      expect(decide(base, base, remote)).to.be.false;
    });

    it("drops a duplicate without asking when the url stays", () => {
      const base = [toolbar, { title: "F", path: ["Toolbar"], index: 1 }, site("X"), site("X", "F")];
      const remote = [toolbar, { title: "F", path: ["Toolbar"], index: 1 }, site("X"), tomb(site("X", "F"))];
      expect(decide(base, base, remote)).to.be.false;
    });

    it("asks before deleting a bookmark from this browser", () => {
      const base = [toolbar, site("X")];
      expect(decide(base, base, [toolbar, tomb(site("X"))])).to.be.true;
    });

    it("asks when another machine changed a url (the old url disappears)", () => {
      const base = [toolbar, site("X")];
      const changed = { ...site("X"), url: "http://elsewhere.com" };
      expect(decide(base, base, [toolbar, changed, tomb(site("X"))])).to.be.true;
    });

    it("asks when more than 10 bookmarks arrive at once", () => {
      const base = [toolbar];
      expect(decide(base, base, [toolbar, ...many("N", 11)])).to.be.true;
      expect(decide(base, base, [toolbar, ...many("N", 10)])).to.be.false;
    });

    it("asks when more than 10 of your deletions would be pushed", () => {
      const base = [toolbar, ...many("D", 11)];
      const local = [toolbar, ...many("D", 11).map(tomb)];
      expect(decide(base, local, base)).to.be.true;

      const few = [toolbar, ...many("D", 3).map(tomb), ...many("D", 11).slice(3)];
      expect(decide(base, few, base)).to.be.false;
    });

    it("never asks for position-only changes, even in 'always' mode", () => {
      const base = [toolbar, site("X", null, 0), site("Y", null, 1)];
      const swapped = [toolbar, site("X", null, 1), site("Y", null, 0)];
      expect(decide(base, base, swapped, "always")).to.be.false;
    });

    it("'always' mode asks for any insertion or deletion", () => {
      const base = [toolbar, site("X")];
      expect(decide(base, [...base, site("Y", null, 1)], base, "always")).to.be.true;
    });
  });

  // ============================================
  // runExclusive
  // ============================================

  describe("runExclusive()", () => {
    it("runs tasks one at a time, in order", async () => {
      const log = [];
      const task = (name, ms) => async () => {
        log.push(`${name} start`);
        await new Promise((r) => setTimeout(r, ms));
        log.push(`${name} end`);
        return name;
      };

      const results = await Promise.all([
        runExclusive(task("a", 10)),
        runExclusive(task("b", 1)),
      ]);

      expect(results).to.deep.equal(["a", "b"]);
      expect(log).to.deep.equal(["a start", "a end", "b start", "b end"]);
    });

    it("a failing task does not block the next one", async () => {
      const failed = runExclusive(async () => {
        throw new Error("boom");
      });
      const next = runExclusive(async () => "ran");

      let error = null;
      try {
        await failed;
      } catch (e) {
        error = e;
      }
      expect(error.message).to.equal("boom");
      expect(await next).to.equal("ran");
    });
  });

  // ============================================
  // Automatic apply in syncAllBookmarks
  // ============================================

  describe("syncAllBookmarks() automatic apply", () => {
    const config = { url: "http://dav/bm.json", username: "u", password: "p" };
    const node = (id, title, url, index) => ({ id, title, url, index });
    const treeWith = (...children) => [
      { id: "root", title: "", children: [{ ...node("tb", "Toolbar", undefined, 0), children }] },
    ];
    // Flat entries as getLocalBookmarksSnapshot returns them
    const root = { title: "", path: [] };
    const toolbar = { title: "Toolbar", index: 0, path: [] };
    const entry = (title, index) => ({
      title,
      index,
      path: ["Toolbar"],
      url: `http://${title.toLowerCase()}.com`,
    });

    function serve(remote) {
      global.fetch.callsFake(async (url, opts) => {
        if (opts && opts.method === "PUT") return { ok: true, status: 201 };
        return { status: 200, ok: true, text: async () => JSON.stringify(remote) };
      });
    }
    const putCalls = () =>
      global.fetch.getCalls().filter((c) => c.args[1] && c.args[1].method === "PUT");
    const messages = () =>
      browser.storage.local.set
        .getCalls()
        .map((c) => c.args[0].message)
        .filter(Boolean);

    function setup({ tree, baseline, remote, confirmMode }) {
      // Not reset by the top-level beforeEach; earlier tests opened tabs
      browser.tabs.create.reset();
      browser.notifications.create.reset();
      browser.runtime.getURL.returns("mockedURL");
      browser.tabs.query.resolves([]);
      browser.tabs.create.resolves({ id: 1 });
      browser.tabs.get.resolves(null);
      browser.tabs.update.resolves();
      browser.tabs.remove.resolves();
      browser.storage.local.remove.resolves();
      browser.storage.sync.get.resolves(confirmMode ? { confirmMode } : {});
      browser.bookmarks.getTree.resolves(tree);
      browser.storage.local.get.resolves({ lastSyncedState: baseline, tombstones: [] });
      serve(remote);
    }

    it("pushes your own new bookmark without opening the confirmation tab", async () => {
      const base = [root, toolbar, entry("X", 0)];
      setup({
        tree: treeWith(node("x", "X", "http://x.com", 0), node("y", "Y", "http://y.com", 1)),
        baseline: base,
        remote: base,
      });

      await syncAllBookmarks(config, false);

      expect(browser.tabs.create.called, "no confirmation tab").to.be.false;
      expect(putCalls()).to.have.lengthOf(1);
      const pushed = JSON.parse(putCalls()[0].args[1].body);
      expect(pushed.map((b) => b.title)).to.include("Y");
      expect(messages().some((m) => m.includes("applied automatically"))).to.be.true;
    });

    it("without a baseline (storage cleared) it merges with WebDAV instead of overwriting it", async () => {
      const tombstoneW = { ...entry("W", 2), deleted: true, deletedAt: 1 };
      setup({
        tree: treeWith(node("x", "X", "http://x.com", 0), node("y", "Y", "http://y.com", 1)),
        baseline: [],
        remote: [root, toolbar, entry("X", 0), entry("Z", 1), tombstoneW],
      });
      browser.bookmarks.create.callsFake(async (props) => ({ id: "new-z", ...props }));

      await syncAllBookmarks(config, true);

      const saved = browser.storage.local.set.getCalls().filter((c) => "lastSyncedState" in c.args[0]);
      expect(saved[0].args[0].lastSyncedState.map((b) => b.title), "the bookmarks here").to.deep.equal(["", "Toolbar", "X", "Y"]);
      expect(saved[0].calledBefore(browser.bookmarks.create.firstCall), "saved before anything changes").to.be.true;
      expect(browser.bookmarks.create.calledWithMatch({ title: "Z", url: "http://z.com" }), "Z added here").to.be.true;
      const written = JSON.parse(putCalls()[0].args[1].body);
      expect(written.filter((b) => !b.deleted).map((b) => b.title)).to.include.members(["X", "Y"]);
      expect(written.some((b) => b.deleted && b.title === "W"), "WebDAV's tombstone kept").to.be.true;
    });

    it("without a baseline a bookmark WebDAV has a tombstone for is not pushed back", async () => {
      const tombstoneV = { ...entry("V", 1), deleted: true, deletedAt: 1 };
      setup({
        tree: treeWith(node("x", "X", "http://x.com", 0), node("v", "V", "http://v.com", 1)),
        baseline: [],
        remote: [root, toolbar, entry("X", 0), tombstoneV],
      });

      await syncAllBookmarks(config, false);

      const pushedV = putCalls().some((c) =>
        JSON.parse(c.args[1].body).some((b) => !b.deleted && b.title === "V"),
      );
      expect(pushedV, "V stays deleted on WebDAV").to.be.false;
      expect(browser.tabs.create.called, "removing V here is confirmed first").to.be.true;
    });

    it("a bookmark both sides added is in the baseline after a sync without changes, so removing it later sticks", async () => {
      // Z was added here and on another machine; the baseline does not know it
      const both = [root, toolbar, entry("X", 0), entry("Z", 1)];
      setup({
        tree: treeWith(node("x", "X", "http://x.com", 0), node("z", "Z", "http://z.com", 1)),
        baseline: [root, toolbar, entry("X", 0)],
        remote: both,
      });

      await syncAllBookmarks(config, true);

      expect(putCalls(), "nothing to write").to.be.empty;
      const saved = browser.storage.local.set.getCalls().filter((c) => "lastSyncedState" in c.args[0]);
      expect(saved).to.have.lengthOf(1);
      const baseline = saved[0].args[0].lastSyncedState;
      expect(baseline.map((b) => b.title)).to.include("Z");

      // The user removes Z here
      const tombstoneZ = { ...entry("Z", 1), deleted: true, deletedAt: 1 };
      browser.bookmarks.getTree.resolves(treeWith(node("x", "X", "http://x.com", 0)));
      browser.storage.local.get.resolves({ lastSyncedState: baseline, tombstones: [tombstoneZ] });
      global.fetch.resetHistory();

      await syncAllBookmarks(config, true);

      expect(browser.bookmarks.create.called, "Z not brought back").to.be.false;
      const written = JSON.parse(putCalls()[0].args[1].body);
      expect(written.filter((b) => !b.deleted).map((b) => b.title)).to.not.include("Z");
      expect(written.some((b) => b.deleted && b.title === "Z"), "its tombstone goes to WebDAV").to.be.true;
    });

    it("separators and second copies here change nothing: no write when nothing else changed", async () => {
      const separator = (id, index) => ({ id, title: "", url: "data:", type: "separator", index });
      setup({
        tree: treeWith(
          separator("s1", 0),
          node("x", "X", "http://x.com", 1),
          separator("s2", 2),
          node("x2", "X", "http://x.com", 3),
          node("y", "Y", "http://y.com", 4),
        ),
        baseline: [root, toolbar, entry("X", 0), entry("Y", 1)],
        // An earlier version wrote the separators into the file
        remote: [
          root,
          toolbar,
          entry("X", 0),
          entry("Y", 1),
          { title: "", url: "data:", path: ["Toolbar"], index: 0 },
          { title: "", url: "data:", path: ["Toolbar"], index: 2 },
        ],
      });

      for (let i = 0; i < 2; i++) {
        await syncAllBookmarks(config, true);
      }

      expect(putCalls()).to.be.empty;
      expect(browser.bookmarks.create.called).to.be.false;
      expect(browser.bookmarks.move.called).to.be.false;
    });

    it("a sync without changes forgets an older pending confirmation and logs nothing", async () => {
      const base = [root, toolbar, entry("X", 0)];
      setup({ tree: treeWith(node("x", "X", "http://x.com", 0)), baseline: base, remote: base });
      browser.notifications.clear.resetHistory();
      const log = sinon.stub(console, "log");

      try {
        await syncAllBookmarks(config, true);
      } finally {
        log.restore();
      }

      expect(putCalls()).to.be.empty;
      expect(browser.notifications.clear.calledWith("bookmark-sync")).to.be.true;
      expect(log.getCalls().some((c) => String(c.args[0]).startsWith("=== SYNC"))).to.be.false;
    });

    it("pulls another machine's bookmark without asking", async () => {
      const base = [root, toolbar, entry("X", 0)];
      setup({
        tree: treeWith(node("x", "X", "http://x.com", 0)),
        baseline: base,
        remote: [...base, entry("Z", 1)],
      });

      await syncAllBookmarks(config, true);

      expect(browser.tabs.create.called, "no confirmation tab").to.be.false;
      expect(browser.notifications.create.called, "no notification").to.be.false;
      expect(
        browser.bookmarks.create.calledWithMatch({ title: "Z", url: "http://z.com" }),
        "Z created locally",
      ).to.be.true;
      expect(putCalls()).to.have.lengthOf(1);
    });

    it("opens the confirmation tab before deleting a bookmark here", async () => {
      const base = [root, toolbar, entry("X", 0)];
      setup({
        tree: treeWith(node("x", "X", "http://x.com", 0)),
        baseline: base,
        remote: [root, toolbar, tomb(entry("X", 0))],
      });

      await syncAllBookmarks(config, false);

      expect(browser.tabs.create.calledOnce, "confirmation tab").to.be.true;
      expect(browser.bookmarks.remove.called, "nothing deleted yet").to.be.false;
      expect(putCalls(), "nothing written yet").to.be.empty;
    });

    it("'always' mode asks even for your own new bookmark", async () => {
      const base = [root, toolbar, entry("X", 0)];
      setup({
        tree: treeWith(node("x", "X", "http://x.com", 0), node("y", "Y", "http://y.com", 1)),
        baseline: base,
        remote: base,
        confirmMode: "always",
      });

      await syncAllBookmarks(config, false);

      expect(browser.tabs.create.calledOnce).to.be.true;
      expect(putCalls()).to.be.empty;
    });
  });

  // ============================================
  // One queue: bookmark events, syncs, Proceed
  // ============================================

  describe("bookmark events in the shared queue", () => {
    let clock;
    const tick = () => new Promise((resolve) => setImmediate(resolve));

    // storage.local that really stores, and answers a moment later like the
    // real one (so overlapping read-modify-write cycles can interleave)
    function realisticStorage(initial) {
      const data = JSON.parse(JSON.stringify(initial));
      browser.storage.local.get.callsFake(async (keys) => {
        await tick();
        const result = {};
        for (const key of [].concat(keys)) {
          if (key in data) result[key] = JSON.parse(JSON.stringify(data[key]));
        }
        return result;
      });
      browser.storage.local.set.callsFake(async (values) => {
        await tick();
        Object.assign(data, JSON.parse(JSON.stringify(values)));
      });
      return data;
    }

    // root > Toolbar > [ a, b, c, A > [x], B ]
    const tree = () => [
      {
        id: "root",
        title: "",
        children: [
          {
            id: "toolbar",
            title: "Toolbar",
            index: 0,
            children: [
              ...["a", "b", "c"].map((id, index) => ({ id, title: id.toUpperCase(), url: `http://${id}.com`, index })),
              { id: "fa", title: "A", index: 3, children: [{ id: "x", title: "X", url: "http://x.com", index: 0 }] },
              { id: "fb", title: "B", index: 4, children: [] },
            ],
          },
        ],
      },
    ];
    const onMoved = queueBookmarkEvent("moved");
    const onRemoved = queueBookmarkEvent("removed");
    const removal = (id, title, parentId = "toolbar") => [
      id,
      { parentId, index: 0, node: { id, title, url: `http://${id}.com`, type: "bookmark" } },
    ];

    beforeEach(async () => {
      // The debounced sync after each event must not run
      clock = sinon.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      browser.bookmarks.getTree.resolves(tree());
      await loadIdMap();
      // By the time a listener runs, Firefox has applied the change: what
      // was removed cannot be looked up any more
      browser.bookmarks.get.rejects(new Error("Bookmark not found"));
    });

    afterEach(() => {
      clock.restore();
    });

    it("deleting several bookmarks at once keeps a tombstone for each", async () => {
      const data = realisticStorage({ tombstones: [] });

      // Firefox fires these back to back, without waiting for the listeners
      await Promise.all([
        onRemoved(...removal("a", "A")),
        onRemoved(...removal("b", "B")),
        onRemoved(...removal("c", "C")),
      ]);

      expect(data.tombstones.map((t) => t.title).sort()).to.deep.equal(["A", "B", "C"]);
      expect(data.tombstones.every((t) => t.deleted && t.path[0] === "Toolbar")).to.be.true;
    });

    it("a move and a removal right after it each leave the place they took away", async () => {
      const data = realisticStorage({ tombstones: [] });

      await Promise.all([
        onMoved("x", { parentId: "fb", index: 0, oldParentId: "fa", oldIndex: 0 }),
        onRemoved(...removal("x", "X", "fb")),
      ]);

      expect(data.tombstones.map((t) => t.path.join("/"))).to.deep.equal([
        "Toolbar/A",
        "Toolbar/B",
      ]);
    });

    it("an event that arrives while the bookmarks are read again is not lost", async () => {
      const data = realisticStorage({ tombstones: [] });
      const onCreated = queueBookmarkEvent("created");
      let answer;
      browser.bookmarks.getTree.returns(new Promise((resolve) => (answer = resolve)));

      const loading = loadIdMap();
      // The user adds N to B while Firefox is still reading the tree, which
      // it reads without N
      const created = onCreated("n", { parentId: "fb", title: "N", url: "http://n.com", index: 0 });
      answer(tree());
      await loading;
      await created;
      // A move needs the map to know where N was
      await onMoved("n", { parentId: "fa", index: 1, oldParentId: "fb", oldIndex: 0 });

      expect(data.tombstones.map((t) => `${t.path.join("/")}/${t.title}`)).to.deep.equal(["Toolbar/B/N"]);
    });

    it("a move within its folder is not checked for copies, a move to another folder is", async () => {
      realisticStorage({ tombstones: [] });
      browser.bookmarks.get.resetHistory();
      browser.bookmarks.get.resolves([{ id: "a", parentId: "fb" }]);

      // Sorting a folder moves each bookmark in it
      await onMoved("a", { parentId: "toolbar", index: 2, oldParentId: "toolbar", oldIndex: 0 });
      expect(browser.bookmarks.get.called, "a reorder makes no copy").to.be.false;

      await onMoved("a", { parentId: "fb", index: 0, oldParentId: "toolbar", oldIndex: 2 });
      expect(browser.bookmarks.get.calledWith("a"), "checked in its new folder").to.be.true;
    });

    it("events the sync causes itself are not recorded, the user's at the same time are", async () => {
      const data = realisticStorage({ tombstones: [] });
      let userRecording;
      // Firefox sends the event before it answers the call
      browser.bookmarks.remove.callsFake(async (id) => {
        expect(onRemoved(...removal(id, id.toUpperCase())), "own event").to.be.undefined;
        // The user removes b at the same moment
        userRecording = onRemoved(...removal("b", "B"));
      });

      await ownBookmarks.remove("a");
      await userRecording;

      expect(data.tombstones.map((t) => t.title)).to.deep.equal(["B"]);
    });
  });

  describe("bookmark changes while a sync runs", () => {
    const config = { url: "http://dav/bm.json", username: "u", password: "p" };
    let clock;
    const root = { title: "", path: [] };
    const toolbar = { title: "Toolbar", index: 0, path: [] };
    const entry = (title, index) => ({
      title,
      index,
      path: ["Toolbar"],
      url: `http://${title.toLowerCase()}.com`,
    });
    const node = (title, index) => ({
      id: title.toLowerCase(),
      title,
      url: `http://${title.toLowerCase()}.com`,
      index,
    });
    const base = [root, toolbar, entry("X", 0)];
    const putCalls = () =>
      global.fetch.getCalls().filter((c) => c.args[1] && c.args[1].method === "PUT");
    const getCalls = () =>
      global.fetch.getCalls().filter((c) => !c.args[1] || c.args[1].method !== "PUT");
    const savedBaseline = () =>
      browser.storage.local.set.getCalls().some((c) => "lastSyncedState" in c.args[0]);
    const messages = () =>
      browser.storage.local.set
        .getCalls()
        .map((c) => c.args[0].message)
        .filter(Boolean);
    const statusSets = () =>
      browser.storage.local.set.getCalls().filter((c) => "syncFailed" in c.args[0]);

    // A user change, as the bookmark listener sees it
    const userChange = queueBookmarkEvent("changed");

    /** Serve `remote` to every GET; `onGet(n)` runs at the n-th GET (1-based). */
    function serve(remote, onGet = () => {}) {
      let gets = 0;
      global.fetch.callsFake(async (url, opts) => {
        if (opts && opts.method === "PUT") return { ok: true, status: 201 };
        onGet(++gets);
        return { status: 200, ok: true, text: async () => JSON.stringify(remote) };
      });
    }

    beforeEach(() => {
      clock = sinon.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      browser.tabs.create.reset();
      browser.browserAction.setBadgeText.resetHistory();
      browser.runtime.getURL.returns("mockedURL");
      browser.tabs.query.resolves([]);
      browser.tabs.create.resolves({ id: 1 });
      browser.tabs.get.resolves(null);
      browser.tabs.update.resolves();
      browser.tabs.remove.resolves();
      browser.storage.local.remove.resolves();
      browser.storage.sync.get.resolves({});
      browser.storage.local.get.resolves({ lastSyncedState: base, tombstones: [] });
    });

    afterEach(() => {
      clock.restore();
    });

    // Local has a new bookmark Y: the sync pushes it without asking.
    // GET 1: the sync reads WebDAV; GET 2: applySync checks it is unchanged;
    // GET 3: the check right before the write.
    function pushY() {
      browser.bookmarks.getTree.resolves([
        {
          id: "root",
          title: "",
          children: [
            { id: "tb", title: "Toolbar", index: 0, children: [node("X", 0), node("Y", 1)] },
          ],
        },
      ]);
    }

    it("the sync after a bookmark change asks with a notification, not a tab", async () => {
      // Another machine deleted X: removing it here needs confirmation
      browser.bookmarks.getTree.resolves([
        { id: "root", title: "", children: [{ id: "tb", title: "Toolbar", index: 0, children: [node("X", 0), node("Y", 1)] }] },
      ]);
      serve([root, toolbar, { ...entry("X", 0), deleted: true, deletedAt: 1 }]);
      browser.storage.sync.get.resolves({ webdavUrl: config.url });
      browser.notifications.create.reset();
      browser.notifications.create.resolves();

      await userChange("y", {});
      clock.tick(1000);
      await new Promise((resolve) => setImmediate(resolve));
      await runExclusive(() => {});

      expect(messages().some((m) => m.includes("waiting for your confirmation"))).to.be.true;
      expect(browser.notifications.create.called, "notification").to.be.true;
      expect(browser.tabs.create.called, "no tab").to.be.false;
    });

    it("no notification while the confirmation page is open: it shows the changes already", async () => {
      browser.bookmarks.getTree.resolves([
        { id: "root", title: "", children: [{ id: "tb", title: "Toolbar", index: 0, children: [node("X", 0)] }] },
      ]);
      serve([root, toolbar, { ...entry("X", 0), deleted: true, deletedAt: 1 }]);
      browser.notifications.create.reset();
      browser.notifications.create.resolves();
      await syncAllBookmarks(config, false);
      expect(browser.tabs.create.calledOnce, "the page opened").to.be.true;
      browser.tabs.get.withArgs(1).resolves({ id: 1, url: "mockedURL" });

      // The timer finds the same changes
      await syncAllBookmarks(config, true);
      expect(browser.notifications.create.called, "none while the page is open").to.be.false;

      // The user closed the page: the next one asks again
      browser.tabs.get.withArgs(1).rejects(new Error("no tab"));
      await syncAllBookmarks(config, true);
      expect(browser.notifications.create.calledOnce, "a notification once it is closed").to.be.true;

      // A page restored after a restart shows no changes: it does not count
      const onMessage = browser.runtime.onMessage.addListener.lastCall.args[0];
      await onMessage({ command: "cancel" }, {});
      browser.tabs.query.resolves([{ id: 5, url: "mockedURL" }]);
      await syncAllBookmarks(config, true);
      expect(browser.notifications.create.calledTwice, "a notification despite the restored page").to.be.true;
    });

    it("the confirmation page gets the changes it shows, not the states behind them", async () => {
      browser.bookmarks.getTree.resolves([
        { id: "root", title: "", children: [{ id: "tb", title: "Toolbar", index: 0, children: [node("X", 0)] }] },
      ]);
      serve([root, toolbar, { ...entry("X", 0), deleted: true, deletedAt: 1 }]);
      const onMessage = browser.runtime.onMessage.addListener.lastCall.args[0];
      await syncAllBookmarks(config, false);

      const data = await onMessage({ command: "getConfirmationData" }, {});

      expect(Object.keys(data).sort()).to.deep.equal(["id", "localChanges", "remoteChanges"]);
      expect(data.localChanges.deletions.map((b) => b.title)).to.deep.equal(["X"]);
    });

    it("a change during the local apply stops it, so that nothing undoes the change", async () => {
      browser.bookmarks.getTree.resolves([
        { id: "root", title: "", children: [{ id: "tb", title: "Toolbar", index: 0, children: [node("X", 0)] }] },
      ]);
      serve([root, toolbar, entry("X", 0), entry("Y", 1), entry("Z", 2)]);
      browser.bookmarks.create.resetHistory();
      browser.bookmarks.create.callsFake(async (props) => {
        userChange("x", {}); // the user edits a bookmark right after the first one arrives
        return { id: props.title.toLowerCase(), ...props };
      });

      await syncAllBookmarks(config, false);

      expect(browser.bookmarks.create.calledOnce, "Z not added after the change").to.be.true;
      expect(putCalls(), "nothing written").to.be.empty;
      // The baseline records Y, which arrived, and not Z, which did not: in it,
      // Z would look like a bookmark removed here, and its removal be pushed
      const baselines = browser.storage.local.set.getCalls().filter((c) => "lastSyncedState" in c.args[0]);
      expect(baselines.pop().args[0].lastSyncedState.map((b) => b.title)).to.deep.equal(["", "Toolbar", "X", "Y"]);
    });

    it("a change before the local apply stops the sync before it touches anything", async () => {
      pushY();
      serve(base, (n) => n === 2 && userChange("y", {}));

      await syncAllBookmarks(config, false);

      expect(putCalls(), "nothing written").to.be.empty;
      expect(savedBaseline(), "baseline kept").to.be.false;
      expect(messages().some((m) => m.includes("Bookmarks changed during sync"))).to.be.true;
    });

    it("a change during a sync without changes keeps the old baseline", async () => {
      browser.bookmarks.getTree.resolves([
        { id: "root", title: "", children: [{ id: "tb", title: "Toolbar", index: 0, children: [node("X", 0)] }] },
      ]);
      const other = [root, toolbar, entry("X", 0), entry("Z", 1)];
      browser.storage.local.get.resolves({ lastSyncedState: other, tombstones: [] });
      serve(base, (n) => n === 1 && userChange("x", {}));

      await syncAllBookmarks(config, false);

      expect(putCalls()).to.be.empty;
      expect(savedBaseline(), "baseline kept").to.be.false;
    });

    it("a change during the write counts against what was written", async () => {
      pushY();
      serve(base, (n) => n === 3 && userChange("y", {}));

      await syncAllBookmarks(config, false);

      expect(putCalls(), "the write had started").to.have.lengthOf(1);
      const baselines = browser.storage.local.set.getCalls().filter((c) => "lastSyncedState" in c.args[0]);
      expect(baselines.pop().args[0].lastSyncedState.map((b) => b.title), "what was written").to.include("Y");
    });

    it("a sync does not start while bookmark changes still wait to be recorded", async () => {
      pushY();
      serve(base);
      let release;
      // The recording waits for Firefox (the duplicate check)
      browser.bookmarks.get
        .withArgs("slow")
        .returns(new Promise((resolve) => (release = resolve)));
      const recording = userChange("slow", { title: "Slow" });

      try {
        await syncAllBookmarks(config, false);
        expect(getCalls(), "WebDAV not even read").to.be.empty;
        expect(messages().pop()).to.equal("Recording bookmark changes, the sync follows");
      } finally {
        // Unblock the shared queue for the following tests
        release([]);
        await recording;
      }
    });

    it("a refused local change writes nothing to WebDAV and is shown", async () => {
      browser.bookmarks.getTree.resolves([
        {
          id: "root",
          title: "",
          children: [{ id: "tb", title: "Toolbar", index: 0, children: [node("X", 0)] }],
        },
      ]);
      browser.bookmarks.create.rejects(new Error("parentGuid must be a folder"));
      serve([...base, entry("Z", 1)]);

      const result = await syncAllBookmarks(config, false);

      expect(result.success).to.be.false;
      expect(putCalls(), "nothing written").to.be.empty;
      expect(savedBaseline(), "baseline kept").to.be.false;
      const status = statusSets().pop().args[0];
      expect(status.syncFailed).to.be.true;
      expect(status.message).to.match(/^Sync failed: 1 change could not be applied/);
      expect(status.syncFailures).to.deep.equal([
        {
          action: "add",
          title: "Z",
          url: "http://z.com",
          path: ["Toolbar"],
          error: "parentGuid must be a folder",
        },
      ]);
      expect(browser.browserAction.setBadgeText.lastCall.args[0]).to.deep.equal({ text: "!" });
    });

    it("an unreachable server is shown as a failure, not as a sync", async () => {
      pushY();
      global.fetch.rejects(new TypeError("NetworkError when attempting to fetch resource."));

      const result = await syncAllBookmarks(config, true);

      expect(result.success).to.be.false;
      expect(messages().some((m) => m.startsWith("Last sync"))).to.be.false;
      const status = statusSets().pop().args[0];
      expect(status.syncFailed).to.be.true;
      expect(status.message).to.include("Could not read WebDAV: NetworkError");
    });

    it("a working sync clears the failure mark", async () => {
      pushY();
      serve(base);

      await syncAllBookmarks(config, false);

      expect(statusSets().pop().args[0].syncFailed).to.be.false;
      expect(browser.browserAction.setBadgeText.lastCall.args[0]).to.deep.equal({ text: "" });
    });

    describe("while the sync changes the bookmarks here", () => {
      const onCreated = queueBookmarkEvent("created");
      const onRemoved = queueBookmarkEvent("removed");
      // Z arrives from another machine; the sync creates it here
      let duringCreate;

      beforeEach(async () => {
        browser.bookmarks.getTree.resolves([
          {
            id: "root",
            title: "",
            children: [{ id: "tb", title: "Toolbar", index: 0, children: [node("X", 0)] }],
          },
        ]);
        await loadIdMap();
        duringCreate = () => {};
        // Firefox sends the event before it answers the call
        browser.bookmarks.create.callsFake(async (props) => {
          const created = { id: "z", ...props, url: new URL(props.url).href };
          onCreated("z", created);
          duringCreate();
          return created;
        });
        serve([...base, entry("Z", 1)]);
      });

      it("its own changes do not count as changes of the user's", async () => {
        const result = await syncAllBookmarks(config, false);

        expect(result.success).to.be.true;
        expect(browser.bookmarks.create.calledOnce).to.be.true;
        expect(putCalls(), "written").to.have.lengthOf(1);
        expect(savedBaseline()).to.be.true;
        expect(messages().some((m) => m.includes("changed during sync"))).to.be.false;
      });

      it("a change the user makes meanwhile is recorded and stops the write", async () => {
        let recording;
        duringCreate = () => {
          recording = onRemoved("x", {
            parentId: "tb",
            index: 0,
            node: { id: "x", title: "X", url: "http://x.com", type: "bookmark" },
          });
        };

        await syncAllBookmarks(config, false);
        await recording;

        expect(putCalls(), "nothing written").to.be.empty;
        expect(messages().some((m) => m.includes("Bookmarks changed during sync"))).to.be.true;
        const saved = browser.storage.local.set.getCalls().filter((c) => "tombstones" in c.args[0]);
        expect(saved.pop().args[0].tombstones.map((t) => t.title)).to.deep.equal(["X"]);
        // The baseline records what the sync pulled (Z); X stays in it, so
        // its removal is the user's for the next sync
        const baselines = browser.storage.local.set.getCalls().filter((c) => "lastSyncedState" in c.args[0]);
        expect(baselines).to.have.lengthOf(1);
        expect(baselines[0].args[0].lastSyncedState.map((b) => b.title)).to.include.members(["X", "Z"]);
        expect(baselines[0].args[0].baselineAgreedWith).to.equal(webdavFile(config));
      });

      it("a bookmark the user removes meanwhile is not put back", async () => {
        // Y is new here and about to be pushed; the user removes it while
        // the sync creates Z
        const toolbarChildren = [node("X", 0), node("Y", 1)];
        browser.bookmarks.getTree.callsFake(async () => [
          { id: "root", title: "", children: [{ id: "tb", title: "Toolbar", index: 0, children: [...toolbarChildren] }] },
        ]);
        await loadIdMap();
        let recording;
        duringCreate = () => {
          toolbarChildren.splice(1, 1);
          recording = onRemoved("y", {
            parentId: "tb",
            index: 1,
            node: { id: "y", title: "Y", url: "http://y.com", type: "bookmark" },
          });
        };

        await syncAllBookmarks(config, false);
        await recording;

        expect(browser.bookmarks.create.getCalls().map((c) => c.args[0].title)).to.deep.equal(["Z"]);
        expect(putCalls(), "nothing written").to.be.empty;
        expect(messages().pop()).to.include("Bookmarks changed during sync");
      });

      it("a change that fails because of the user's change meanwhile is retried, not reported", async () => {
        let recording;
        // The user removes the toolbar's last bookmark; Firefox then refuses Z
        browser.bookmarks.create.callsFake(async () => {
          recording = onRemoved("x", {
            parentId: "tb",
            index: 0,
            node: { id: "x", title: "X", url: "http://x.com", type: "bookmark" },
          });
          throw new Error("parentGuid must be a folder");
        });

        const result = await syncAllBookmarks(config, false);
        await recording;

        expect(result.success).to.be.true;
        expect(statusSets().pop().args[0]).to.include({ syncFailed: false });
        expect(messages().pop()).to.include("Bookmarks changed during sync");
      });
    });
  });

  describe("applySync() when the write is refused", () => {
    const config = { url: "http://dav/bm.json", username: "u", password: "p" };
    const none = { insertions: [], deletions: [], updates: [] };
    const base = [
      { title: "", path: [] },
      { title: "Toolbar", index: 0, path: [] },
    ];
    const v = { title: "V", url: "http://v.com", path: ["Toolbar"], index: 1, deleted: true, deletedAt: 1 };

    it("keeps the local tombstones", async () => {
      browser.bookmarks.getTree.resolves([
        { id: "root", title: "", children: [{ id: "tb", title: "Toolbar", index: 0, children: [] }] },
      ]);
      browser.storage.local.get.resolves({ tombstones: [v] });
      // Another machine writes between the first check and the write
      let gets = 0;
      global.fetch.callsFake(async (url, opts) => {
        if (opts && opts.method === "PUT") return { ok: true, status: 201 };
        const remote = ++gets === 1 ? base : [...base, { title: "Q", url: "http://q.com", path: ["Toolbar"], index: 0 }];
        return { status: 200, ok: true, text: async () => JSON.stringify(remote) };
      });

      let error = null;
      try {
        await applySync(config, {
          localChanges: none,
          remoteBookmarks: base,
          pendingNewState: [...base, v],
        });
      } catch (e) {
        error = e;
      }

      expect(error && error.remoteChanged, String(error)).to.be.true;
      const tombstoneWrites = browser.storage.local.set.getCalls().filter((c) => "tombstones" in c.args[0]);
      expect(tombstoneWrites, "local tombstones untouched").to.be.empty;
    });
  });

  describe("closeConfirmationWindow()", () => {
    const pageUrl = "moz-extension://id/confirmation/confirmation.html";

    beforeEach(async () => {
      browser.runtime.getURL.returns(pageUrl);
      browser.tabs.update.resolves();
      browser.tabs.remove.resolves();
      // Forget a page an earlier test opened
      browser.tabs.get.rejects(new Error("no tab"));
      await closeConfirmationWindow({ restoreFocus: false });

      browser.tabs.query.callsFake(async (q) => (q.url ? [] : [{ id: 7 }]));
      browser.tabs.create.resolves({ id: 1 });
      await displayConfirmationPage({ localChanges: {}, remoteChanges: {}, remoteBookmarks: [] });
      browser.tabs.remove.resetHistory();
      browser.tabs.update.resetHistory();
    });

    it("closes the page and goes back to the tab that was active before", async () => {
      browser.tabs.get.withArgs(1).resolves({ id: 1, url: pageUrl });

      await closeConfirmationWindow();

      expect(browser.tabs.remove.calledWith(1)).to.be.true;
      expect(browser.tabs.update.calledWith(7, { active: true })).to.be.true;
    });

    it("leaves the tab alone when the user opened another page in it", async () => {
      browser.tabs.get.withArgs(1).resolves({ id: 1, url: "https://example.com/" });

      await closeConfirmationWindow();

      expect(browser.tabs.remove.called).to.be.false;
      expect(browser.tabs.update.called, "stays on that page").to.be.false;
    });
  });

  describe("displayConfirmationPage()", () => {
    it("shows the changes in a page restored after a restart instead of opening another", async () => {
      browser.runtime.getURL.returns("mockedURL");
      browser.tabs.update.resolves();
      browser.tabs.reload.resolves();
      browser.tabs.remove.resolves();
      // Forget a page an earlier test opened
      browser.tabs.get.rejects(new Error("no tab"));
      await closeConfirmationWindow({ restoreFocus: false });
      browser.tabs.query.callsFake(async (q) => (q.url === "mockedURL" ? [{ id: 5, url: "mockedURL" }] : []));
      browser.tabs.create.resetHistory();
      browser.tabs.reload.resetHistory();

      await displayConfirmationPage({ localChanges: {}, remoteChanges: {}, remoteBookmarks: [] });

      expect(browser.tabs.create.called, "no second page").to.be.false;
      expect(browser.tabs.reload.calledWith(5)).to.be.true;
    });
  });

  describe("Proceed", () => {
    const config = { url: "http://dav/bm.json", username: "u", password: "p" };
    const snapshot = [
      { title: "", path: [] },
      { title: "Toolbar", index: 0, path: [] },
    ];
    const noChanges = { insertions: [], deletions: [], updates: [] };
    const putCalls = () =>
      global.fetch.getCalls().filter((c) => c.args[1] && c.args[1].method === "PUT");

    beforeEach(() => {
      browser.runtime.getURL.returns("mockedURL");
      browser.tabs.query.resolves([]);
      browser.tabs.create.resolves({ id: 1 });
      browser.tabs.get.resolves(null);
      browser.tabs.update.resolves();
      browser.tabs.remove.resolves();
      browser.storage.local.remove.resolves();
      browser.bookmarks.getTree.resolves([
        { id: "root", title: "", children: [{ id: "tb", title: "Toolbar", index: 0, children: [] }] },
      ]);
      browser.storage.local.get.resolves({ lastSyncedState: snapshot, tombstones: [] });
      global.fetch.callsFake(async (url, opts) => {
        if (opts && opts.method === "PUT") return { ok: true, status: 201 };
        return { status: 200, ok: true, text: async () => JSON.stringify(snapshot) };
      });
    });

    const showPage = () =>
      displayConfirmationPage({ localChanges: noChanges, remoteChanges: noChanges, remoteBookmarks: snapshot, pendingNewState: snapshot });

    it("applies only the changes its page shows: a page with older ones is reloaded", async () => {
      const onMessage = browser.runtime.onMessage.addListener.lastCall.args[0];
      browser.storage.sync.get.resolves({ webdavUrl: config.url });
      browser.tabs.reload.resetHistory();
      await showPage();
      const shown = await onMessage({ command: "getConfirmationData" }, {});
      await showPage(); // a newer sync replaces the changes before the click

      const result = await onMessage({ command: "proceed", id: shown.id }, { tab: { id: 7 } });

      expect(result).to.include({ success: false, resynced: true });
      expect(putCalls(), "nothing applied").to.be.empty;
      expect(browser.tabs.reload.calledWith(7), "page shows the newer ones").to.be.true;

      const current = await onMessage({ command: "getConfirmationData" }, {});
      const applied = await onMessage({ command: "proceed", id: current.id }, { tab: { id: 7 } });
      expect(applied.success).to.be.true;
      expect(putCalls()).to.have.lengthOf(1);
    });

    it("a sync that finds nothing to do closes the page, without switching tabs", async () => {
      const onMessage = browser.runtime.onMessage.addListener.lastCall.args[0];
      browser.tabs.query.callsFake(async (q) => (q.url ? [] : [{ id: 7 }]));
      browser.tabs.get.withArgs(1).resolves({ id: 1, url: "mockedURL" });
      await showPage();
      browser.tabs.remove.resetHistory();
      browser.tabs.update.resetHistory();

      await syncAllBookmarks(config, true);

      expect(browser.tabs.remove.calledWith(1), "page closed").to.be.true;
      expect(browser.tabs.update.called, "stays on the tab the user is on").to.be.false;
      expect(await onMessage({ command: "getConfirmationData" }, {})).to.equal(null);
    });

    it("a double click applies the changes once", async () => {
      await showPage();

      const [first, second] = await Promise.all([
        runExclusive(() => handleSync(config)),
        runExclusive(() => handleSync(config)),
      ]);

      expect(first.success).to.be.true;
      expect(second).to.include({ success: false, expired: true });
      expect(putCalls()).to.have.lengthOf(1);
    });

    it("after refused changes a second click does not apply them again", async () => {
      await displayConfirmationPage({
        localChanges: {
          ...noChanges,
          insertions: [{ title: "Y", url: "http://y.com", path: ["Toolbar"], index: 0 }],
        },
        remoteChanges: noChanges,
        remoteBookmarks: snapshot,
        pendingNewState: snapshot,
      });
      browser.bookmarks.create.rejects(new Error("parentGuid must be a folder"));

      const first = await handleSync(config);
      const second = await handleSync(config);

      expect(first.failures).to.have.lengthOf(1);
      expect(second.expired).to.be.true;
      expect(browser.bookmarks.create.calledOnce).to.be.true;
      expect(putCalls()).to.be.empty;
    });

    it("a page without changes behind it (restored tab) touches nothing", async () => {
      await showPage();
      await handleSync(config);
      global.fetch.resetHistory();

      const result = await handleSync(config);

      expect(result.expired).to.be.true;
      expect(global.fetch.called, "WebDAV not contacted").to.be.false;
    });

    it("after a network error Proceed can be tried again", async () => {
      await showPage();
      let online = false;
      global.fetch.callsFake(async (url, opts) => {
        if (!online) throw new TypeError("NetworkError when attempting to fetch resource.");
        if (opts && opts.method === "PUT") return { ok: true, status: 201 };
        return { status: 200, ok: true, text: async () => JSON.stringify(snapshot) };
      });

      const failed = await handleSync(config);
      expect(failed.success).to.be.false;
      expect(failed.error).to.include("NetworkError");

      online = true;
      const retried = await handleSync(config);

      expect(retried.success).to.be.true;
      expect(putCalls()).to.have.lengthOf(1);
    });
  });

  // ============================================
  // Firefox in different languages
  // ============================================

  describe("machines with Firefox in different languages", () => {
    const config = { url: "http://dav/bm.json", username: "u", password: "p" };
    let clock;
    const putCalls = () =>
      global.fetch.getCalls().filter((c) => c.args[1] && c.args[1].method === "PUT");
    const savedTombstones = () =>
      browser.storage.local.set.getCalls().filter((c) => "tombstones" in c.args[0]);

    // This machine: German Firefox with X in the toolbar
    const germanTree = (...toolbarChildren) => [
      {
        id: "root________",
        title: "",
        children: [
          { id: "menu________", title: "Lesezeichen-Menü", index: 0, children: [] },
          {
            id: "toolbar_____",
            title: "Lesezeichen-Symbolleiste",
            index: 1,
            children: [{ id: "x", title: "X", url: "http://x.com", index: 0 }, ...toolbarChildren],
          },
          { id: "unfiled_____", title: "Weitere Lesezeichen", index: 2, children: [] },
          { id: "mobile______", title: "Mobile Lesezeichen", index: 3, children: [] },
        ],
      },
    ];
    // The same bookmarks as stored, with the given root folder names
    const stateWith = (menu, toolbar, other, mobile) => [
      { title: "", path: [] },
      { title: menu, index: 0, path: [] },
      { title: toolbar, index: 1, path: [] },
      { title: "X", index: 0, path: [toolbar], url: "http://x.com" },
      { title: other, index: 2, path: [] },
      { title: mobile, index: 3, path: [] },
    ];
    const german = stateWith(
      "Lesezeichen-Menü",
      "Lesezeichen-Symbolleiste",
      "Weitere Lesezeichen",
      "Mobile Lesezeichen",
    );
    const english = stateWith(
      "Bookmarks Menu",
      "Bookmarks Toolbar",
      "Other Bookmarks",
      "Mobile Bookmarks",
    );

    function setup({ baseline, remote, tombstones = [] }) {
      browser.tabs.create.reset();
      browser.runtime.getURL.returns("mockedURL");
      browser.tabs.query.resolves([]);
      browser.tabs.create.resolves({ id: 1 });
      browser.tabs.get.resolves(null);
      browser.tabs.update.resolves();
      browser.tabs.remove.resolves();
      browser.storage.local.remove.resolves();
      browser.storage.sync.get.resolves({});
      browser.bookmarks.getTree.resolves(germanTree());
      browser.storage.local.get.resolves({ lastSyncedState: baseline, tombstones });
      global.fetch.callsFake(async (url, opts) => {
        if (opts && opts.method === "PUT") return { ok: true, status: 201 };
        return { status: 200, ok: true, text: async () => JSON.stringify(remote) };
      });
    }

    beforeEach(() => {
      clock = sinon.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    });

    afterEach(() => {
      clock.restore();
    });

    it("after the update a German machine sees no changes in its own old files", async () => {
      const oldTombstone = { ...tomb({ title: "Old", url: "http://old.com", path: ["Lesezeichen-Symbolleiste"], index: 3 }) };
      setup({ baseline: german, remote: [...german, oldTombstone] });

      const result = await syncAllBookmarks(config, false);

      expect(result.success).to.be.true;
      expect(browser.tabs.create.called, "nothing to confirm").to.be.false;
      expect(browser.bookmarks.create.called || browser.bookmarks.remove.called || browser.bookmarks.move.called).to.be.false;
      // The file is converted to the English names once
      expect(putCalls()).to.have.lengthOf(1);
      const written = putCalls()[0].args[1].body;
      expect(written).to.not.include("Lesezeichen");
      expect(JSON.parse(written)).to.deep.include({ title: "X", index: 0, path: ["Bookmarks Toolbar"], url: "http://x.com" });
      expect(savedTombstones().pop().args[0].tombstones[0].path).to.deep.equal(["Bookmarks Toolbar"]);
    });

    it("a bookmark from an English machine lands in this toolbar, not in a new folder", async () => {
      const z = { title: "Z", index: 1, path: ["Bookmarks Toolbar"], url: "http://z.com" };
      setup({ baseline: english, remote: [...english, z] });

      const result = await syncAllBookmarks(config, false);

      expect(result.success).to.be.true;
      expect(browser.bookmarks.create.calledOnce).to.be.true;
      expect(browser.bookmarks.create.firstCall.args[0]).to.include({
        parentId: "toolbar_____",
        title: "Z",
      });
      expect(putCalls()).to.have.lengthOf(1);
      expect(putCalls()[0].args[1].body).to.not.include("Lesezeichen");
    });

    it("this machine's new bookmark reaches WebDAV under the English name", async () => {
      setup({ baseline: english, remote: english });
      browser.bookmarks.getTree.resolves(
        germanTree({ id: "y", title: "Y", url: "http://y.com", index: 1 }),
      );

      await syncAllBookmarks(config, false);

      const written = JSON.parse(putCalls()[0].args[1].body);
      expect(written).to.deep.include({ title: "Y", index: 1, path: ["Bookmarks Toolbar"], url: "http://y.com" });
      expect(JSON.stringify(written)).to.not.include("Lesezeichen");
    });
  });

  // ============================================
  // Root folder positions and folders without a name
  // ============================================

  describe("what other profiles and earlier versions wrote", () => {
    const config = { url: "http://dav/bm.json", username: "u", password: "p" };
    let clock;
    const putCalls = () =>
      global.fetch.getCalls().filter((c) => c.args[1] && c.args[1].method === "PUT");
    const statusSets = () =>
      browser.storage.local.set.getCalls().filter((c) => "syncFailed" in c.args[0]);
    // This profile: Firefox numbers Other Bookmarks 3 and Mobile Bookmarks 4
    const tree = (...toolbarChildren) => [
      {
        id: "root________",
        title: "",
        children: [
          { id: "menu________", title: "Bookmarks Menu", index: 0, children: [] },
          {
            id: "toolbar_____",
            title: "Bookmarks Toolbar",
            index: 1,
            children: [{ id: "x", title: "X", url: "http://x.com", index: 0 }, ...toolbarChildren],
          },
          { id: "unfiled_____", title: "Other Bookmarks", index: 3, children: [] },
          { id: "mobile______", title: "Mobile Bookmarks", index: 4, children: [] },
        ],
      },
    ];
    const x = { title: "X", index: 0, path: ["Bookmarks Toolbar"], url: "http://x.com" };
    const stateWithRootsAt = (other, mobile, ...rest) => [
      { title: "", path: [] },
      { title: "Bookmarks Menu", index: 0, path: [] },
      { title: "Bookmarks Toolbar", index: 1, path: [] },
      x,
      { title: "Other Bookmarks", index: other, path: [] },
      { title: "Mobile Bookmarks", index: mobile, path: [] },
      ...rest,
    ];

    function setup({ localTree, baseline, remote }) {
      browser.tabs.create.reset();
      browser.runtime.getURL.returns("mockedURL");
      browser.tabs.query.resolves([]);
      browser.tabs.create.resolves({ id: 1 });
      browser.tabs.get.resolves(null);
      browser.tabs.update.resolves();
      browser.tabs.remove.resolves();
      browser.storage.local.remove.resolves();
      browser.storage.sync.get.resolves({});
      browser.bookmarks.getTree.resolves(localTree);
      const byId = {};
      const walk = (node, parentId) => {
        byId[node.id] = { ...node, parentId };
        (node.children || []).forEach((child) => walk(child, node.id));
      };
      walk(localTree[0], undefined);
      browser.bookmarks.get.callsFake(async (id) => [byId[id]]);
      browser.bookmarks.move.rejects(new Error("It's not possible to move Places root folders."));
      browser.storage.local.get.resolves({ lastSyncedState: baseline, tombstones: [] });
      global.fetch.callsFake(async (url, opts) => {
        if (opts && opts.method === "PUT") return { ok: true, status: 201 };
        return { status: 200, ok: true, text: async () => JSON.stringify(remote) };
      });
    }

    beforeEach(() => {
      clock = sinon.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    });

    afterEach(() => {
      clock.restore();
    });

    it("root folders at other positions in another profile's file are no change", async () => {
      // As an earlier version writes them: Firefox's numbers of that profile.
      // Rewriting the file with fixed positions would make the two versions
      // take turns rewriting it.
      setup({ localTree: tree(), baseline: stateWithRootsAt(2, 3), remote: stateWithRootsAt(5, 6) });

      const result = await syncAllBookmarks(config, false);

      expect(result.success).to.be.true;
      expect(browser.bookmarks.move.called, "no root folder moved").to.be.false;
      expect(putCalls(), "nothing to write").to.be.empty;
    });

    it("a real change next to them goes through, with root folders at fixed positions", async () => {
      const z = { title: "Z", index: 1, path: ["Bookmarks Toolbar"], url: "http://z.com" };
      setup({ localTree: tree(), baseline: stateWithRootsAt(3, 4), remote: stateWithRootsAt(5, 6, z) });

      const result = await syncAllBookmarks(config, false);

      expect(result.success, JSON.stringify(result)).to.be.true;
      expect(browser.bookmarks.create.calledWithMatch({ title: "Z" })).to.be.true;
      expect(browser.bookmarks.move.called).to.be.false;
      const written = JSON.parse(putCalls()[0].args[1].body);
      expect(written.filter((b) => b.path.length === 0 && b.title).map((b) => b.index)).to.deep.equal([0, 1, 2, 3]);
    });

    it("a folder without a name stays here and out of the file, also when an earlier version wrote it", async () => {
      const untitled = { id: "untitled", title: "", index: 1, children: [{ id: "u", title: "U", url: "http://u.com", index: 0 }] };
      const y = { id: "y", title: "Y", url: "http://y.com", index: 2 };
      // An earlier version put the folder in the file, and U at the top level
      const oldFile = stateWithRootsAt(2, 3,
        { title: "", index: 1, path: ["Bookmarks Toolbar"] },
        { title: "U", index: 0, path: [], url: "http://u.com" },
      );
      setup({ localTree: tree(untitled, y), baseline: oldFile, remote: oldFile });

      const result = await syncAllBookmarks(config, false);

      expect(result.success, JSON.stringify(result)).to.be.true;
      expect(statusSets().pop().args[0].syncFailed).to.be.false;
      expect(browser.bookmarks.create.called || browser.bookmarks.remove.called).to.be.false;
      const written = JSON.parse(putCalls()[0].args[1].body);
      expect(written.map((b) => b.title)).to.include("Y");
      expect(written.filter((b) => b.title === "U" || (b.title === "" && b.path.length > 0))).to.be.empty;
    });
  });

  // ============================================
  // On a tree that behaves like Firefox's
  // ============================================

  describe("with a bookmark tree that behaves like Firefox", () => {
    const config = { url: "http://dav/bm.json", username: "u", password: "p" };
    const TB = "Bookmarks Toolbar";
    const site = (title, index) => ({ title, url: `https://${title}.ex/`, path: [TB], index });
    let store;
    let file;
    let failPut;
    let loseAnswer;
    let duringPut;
    const puts = [];

    beforeEach(() => {
      store = {};
      browser.storage.local.get.callsFake(async (keys) => {
        const result = {};
        for (const key of [].concat(keys || Object.keys(store))) {
          if (key in store) result[key] = store[key];
        }
        return result;
      });
      browser.storage.local.set.callsFake(async (values) => Object.assign(store, values));
      browser.storage.local.remove.resolves();
      browser.storage.sync.get.resolves({});
      browser.runtime.getURL.returns("moz-extension://id/confirmation/confirmation.html");
      browser.tabs.query.resolves([]);
      browser.tabs.create.resolves({ id: 1 });
      browser.tabs.get.rejects(new Error("no tab"));
      browser.tabs.update.resolves();
      browser.tabs.remove.resolves();
      failPut = false;
      loseAnswer = false;
      file = undefined;
      puts.length = 0;
      duringPut = async () => {};
      global.fetch.callsFake(async (url, options) => {
        if (options && options.method === "PUT") {
          await duringPut();
          if (failPut) return { ok: false, status: 500 };
          file = JSON.parse(options.body);
          puts.push(file);
          if (loseAnswer) throw new TypeError("NetworkError when attempting to fetch resource.");
          return { ok: true, status: 201 };
        }
        if (file === undefined) return { ok: false, status: 404 };
        return { ok: true, status: 200, text: async () => JSON.stringify(file) };
      });
    });

    it("the first sync writes the file and agrees with it on the baseline, as does a sync with nothing to do", async () => {
      fakeBookmarks({ toolbar_____: [{ title: "X", url: "https://X.ex/" }] }).install(browser.bookmarks);
      await initializeBaseline();
      expect(store.baselineAgreedWith).to.equal(null);

      await syncAllBookmarks(config, false);
      expect(puts, "no file yet: written").to.have.lengthOf(1);
      expect(store.baselineAgreedWith).to.equal(webdavFile(config));

      await syncAllBookmarks(config, false);
      expect(puts, "nothing to do").to.have.lengthOf(1);
      expect(store.baselineAgreedWith).to.equal(webdavFile(config));
    });

    it("a bookmark the user moves while the sync writes it to WebDAV does not come back at its old place", async () => {
      // Fake timers: the sync that the move schedules does not run by itself
      const clock = sinon.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const fake = fakeBookmarks({
          toolbar_____: [
            { title: "X", url: "https://X.ex/" },
            { title: "Y", url: "https://Y.ex/" },
          ],
        }).install(browser.bookmarks);
        await loadIdMap();
        // Y is new here: the sync pushes it
        const synced = (await getLocalBookmarksSnapshot()).filter((b) => b.title !== "Y");
        store.lastSyncedState = synced;
        store.baselineAgreedWith = webdavFile(config);
        store.tombstones = [];
        file = synced;

        const onMoved = queueBookmarkEvent("moved");
        const y = fake.idAt(TB, "Y");
        let recording;
        duringPut = async () => {
          duringPut = async () => {};
          await fake.api.move(y, { parentId: "unfiled_____" });
          recording = onMoved(y, { parentId: "unfiled_____", oldParentId: "toolbar_____", index: 0, oldIndex: 1 });
        };
        await syncAllBookmarks(config, false);
        expect(file.filter((b) => b.url).map((b) => b.title), "Y pushed").to.deep.equal(["X", "Y"]);
        await recording;

        await syncAllBookmarks(config, false);
        expect(fake.titles(TB)).to.deep.equal(["X"]);
        expect(fake.titles("Other Bookmarks")).to.deep.equal(["Y"]);
        const active = file.filter((b) => b.url && !b.deleted).map((b) => `${b.path.join("/")}/${b.title}`);
        expect(active).to.deep.equal([`${TB}/X`, "Other Bookmarks/Y"]);
      } finally {
        clock.restore();
      }
    });

    it("a bookmark pushed by a write whose answer got lost stays deleted when the user deletes it", async () => {
      const clock = sinon.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const fake = fakeBookmarks({
          toolbar_____: [
            { title: "X", url: "https://X.ex/" },
            { title: "Z", url: "https://Z.ex/" },
          ],
        }).install(browser.bookmarks);
        await loadIdMap();
        // Z is new here: the sync pushes it, WebDAV stores it, the answer is lost
        const synced = (await getLocalBookmarksSnapshot()).filter((b) => b.title !== "Z");
        store.lastSyncedState = synced;
        store.baselineAgreedWith = webdavFile(config);
        store.tombstones = [];
        file = synced;
        loseAnswer = true;
        const result = await syncAllBookmarks(config, false);
        loseAnswer = false;
        expect(result.success, "stored, so written").to.be.true;

        // The user deletes Z before the next sync
        const z = fake.idAt(TB, "Z");
        await fake.api.remove(z);
        await queueBookmarkEvent("removed")(z, {
          parentId: "toolbar_____",
          index: 1,
          node: { id: z, title: "Z", url: "https://Z.ex/", type: "bookmark" },
        });
        await syncAllBookmarks(config, false);

        expect(fake.titles(TB)).to.deep.equal(["X"]);
        expect(file.filter((b) => b.url && !b.deleted).map((b) => b.title)).to.deep.equal(["X"]);
      } finally {
        clock.restore();
      }
    });

    describe("messages from the pages", () => {
      const PAGE = "moz-extension://id/confirmation/confirmation.html";
      let onMessage;

      beforeEach(() => {
        browser.storage.sync.get.resolves({ webdavUrl: config.url, webdavUsername: "u", webdavPassword: "p" });
        browser.notifications.create.resolves();
        onMessage = browser.runtime.onMessage.addListener.lastCall.args[0];
      });

      it("the popup's sync waits for what is queued before it and asks in a tab", async () => {
        fakeBookmarks({ toolbar_____: [{ title: "X", url: "https://X.ex/" }] }).install(browser.bookmarks);
        const here = await getLocalBookmarksSnapshot();
        store.lastSyncedState = here;
        store.baselineAgreedWith = webdavFile(config);
        store.tombstones = [];
        // Another machine deleted X: removing it here asks first
        file = [...here.filter((b) => !b.url), { ...site("X", 0), deleted: true, deletedAt: 1 }];

        const tabs = browser.tabs.create.callCount;
        const notifications = browser.notifications.create.callCount;
        let release;
        const before = runExclusive(() => new Promise((resolve) => (release = resolve)));
        const answer = onMessage({ command: "syncAllBookmarks" }, {});
        const reads = global.fetch.callCount;
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(global.fetch.callCount, "waits its turn").to.equal(reads);
        release();
        await before;

        expect((await answer).success).to.be.true;
        expect(browser.tabs.create.callCount - tabs, "asks in a tab").to.equal(1);
        expect(browser.notifications.create.callCount).to.equal(notifications);
      });

      it("push as master, clearing tombstones by age and the debug logs answer the options page", async () => {
        fakeBookmarks({ toolbar_____: [{ title: "X", url: "https://X.ex/" }] }).install(browser.bookmarks);
        const day = 24 * 60 * 60 * 1000;
        store.tombstones = [
          { ...site("Old", 0), deleted: true, deletedAt: Date.now() - 40 * day },
          { ...site("New", 1), deleted: true, deletedAt: Date.now() },
        ];
        store.debugLogs = [{ timestamp: "t" }];

        const pushed = await onMessage({ command: "forcePushLocal" }, {});
        expect(pushed.success).to.be.true;
        expect(puts).to.have.lengthOf(1);
        expect(file.filter((b) => b.deleted).map((b) => b.title)).to.have.members(["Old", "New"]);

        const cleared = await onMessage({ command: "clearRemoteTombstones", maxAgeDays: 30 }, {});
        expect(cleared).to.include({ success: true, clearedLocal: 1, clearedRemote: 1 });
        expect(await onMessage({ command: "getDebugLogs" }, {})).to.deep.equal([{ timestamp: "t" }]);
        expect(await onMessage({ command: "unknown" }, {})).to.equal(undefined);
      });

      it("Cancel on a page restored after a restart closes that tab", async () => {
        await onMessage({ command: "cancel" }, {});
        browser.tabs.get.withArgs(9).resolves({ id: 9, url: PAGE });
        await onMessage({ command: "cancel" }, { tab: { id: 9 } });
        expect(browser.tabs.remove.calledWith(9)).to.be.true;
      });
    });

    it("a bookmark pulled by a sync whose write failed is deleted, not pushed back, when another machine deletes it", async () => {
      const fake = fakeBookmarks({ toolbar_____: [{ title: "X", url: "https://X.ex/" }] }).install(browser.bookmarks);
      const here = await getLocalBookmarksSnapshot();
      store.lastSyncedState = here;
      store.tombstones = [];
      // Another machine added Y
      file = [...here, site("Y", 1)];

      // This machine pulls Y, but WebDAV refuses the write
      failPut = true;
      await syncAllBookmarks(config, false);
      expect(fake.titles(TB)).to.deep.equal(["X", "Y"]);
      expect(store.syncFailed).to.be.true;

      // The other machine deletes Y
      file = [...here, { ...site("Y", 1), deleted: true, deletedAt: 1 }];
      failPut = false;
      await syncAllBookmarks(config, false);

      const pushedBack = puts.some((written) => written.some((b) => !b.deleted && b.title === "Y"));
      expect(pushedBack, "Y not pushed back").to.be.false;
      expect(browser.tabs.create.called, "removing Y here is confirmed first").to.be.true;

      const result = await handleSync(config);

      expect(result.success, JSON.stringify(result)).to.be.true;
      expect(fake.titles(TB)).to.deep.equal(["X"]);
      expect(file.some((b) => b.deleted && b.title === "Y")).to.be.true;
    });

    it("a sync whose write failed records what it added where it is here, so that it does not look moved", async () => {
      const fake = fakeBookmarks({
        toolbar_____: ["a", "b", "c", "d"].map((t) => ({ title: t, url: `https://${t}.ex/` })),
      }).install(browser.bookmarks);
      const here = await getLocalBookmarksSnapshot();
      store.lastSyncedState = here;
      store.tombstones = [];
      // Another machine moved c to the top and added x after a
      file = [...here.filter((b) => !b.url), ...["c", "a", "x", "b", "d"].map((t, i) => site(t, i))];
      failPut = true;

      await syncAllBookmarks(config, false);

      expect(fake.titles(TB)).to.deep.equal(["c", "a", "x", "b", "d"]);
      const baseline = store.lastSyncedState.filter((b) => b.url).sort((p, q) => p.index - q.index);
      expect(baseline.map((b) => b.title), "the old order, x after a as here").to.deep.equal(["a", "x", "b", "c", "d"]);
    });

    it("another machine's new order arrives exactly, and nothing is written back", async () => {
      const titles = ["dog", "bee", "ant", "cat"];
      const fake = fakeBookmarks({
        toolbar_____: titles.map((t) => ({ title: t, url: `https://${t}.ex/` })),
      }).install(browser.bookmarks);
      const here = await getLocalBookmarksSnapshot();
      store.lastSyncedState = here;
      store.tombstones = [];
      // Sorted by name on the other machine
      file = [
        ...here.filter((b) => !b.url),
        ...[...titles].sort().map((t, i) => site(t, i)),
      ];

      await syncAllBookmarks(config, false);

      expect(fake.titles(TB)).to.deep.equal(["ant", "bee", "cat", "dog"]);
      expect(store.message).to.include("applied automatically");
      puts.length = 0;
      await syncAllBookmarks(config, false);
      expect(puts, "the next sync finds nothing to do").to.be.empty;
    });

    /**
     * This machine joins with its own bookmarks: GitHub in the toolbar, MDN in
     * its own folder Work. Another machine has both in Bookmarks Menu/Dev.
     */
    async function joinWithOwnLayout(baseline) {
      const fake = fakeBookmarks({
        toolbar_____: [
          { title: "GitHub", url: "https://github.com/" },
          { title: "Work", children: [{ title: "MDN", url: "https://mdn.dev/" }] },
        ],
      }).install(browser.bookmarks);
      const here = await getLocalBookmarksSnapshot();
      if (baseline === "startup") {
        // Taken from the bookmarks here
        await saveLastSyncedState(here, null);
      } else if (baseline === "other file") {
        // Agreed with the file this machine synced with before
        await saveLastSyncedState(here, webdavFile({ ...config, url: "http://dav/before.json" }));
      } else if (baseline === "other login") {
        // The same address serves another account's file
        await saveLastSyncedState(here, webdavFile({ ...config, username: "someone else" }));
      } else {
        // None (only the baseline removed): what it was agreed with counts
        // for nothing
        store.baselineAgreedWith = webdavFile(config);
      }
      store.tombstones = [];
      const dev = ["Bookmarks Menu", "Dev"];
      file = [
        ...here.filter((b) => !b.url && b.path.length === 0),
        { title: "Dev", path: ["Bookmarks Menu"], index: 0 },
        { title: "GitHub", url: "https://github.com/", path: dev, index: 0 },
        { title: "MDN", url: "https://mdn.dev/", path: dev, index: 1 },
      ];

      await syncAllBookmarks(config, false);

      expect(fake.titles(TB), "nothing follows WebDAV into Dev").to.deep.equal(["GitHub", "Work"]);
      expect(fake.titles(TB, "Work")).to.deep.equal(["MDN"]);
      expect(fake.titles("Bookmarks Menu", "Dev")).to.deep.equal(["GitHub", "MDN"]);
      const written = file.filter((b) => !b.deleted && b.url).map((b) => `${b.path.join("/")}/${b.title}`);
      expect(written.sort()).to.deep.equal([
        "Bookmarks Menu/Dev/GitHub",
        "Bookmarks Menu/Dev/MDN",
        "Bookmarks Toolbar/GitHub",
        "Bookmarks Toolbar/Work/MDN",
      ]);
      expect(store.baselineAgreedWith, "agreed from now on").to.equal(webdavFile(config));
    }

    it("a machine that joins keeps its bookmarks where they are and pushes them, also those WebDAV has elsewhere", async () => {
      await joinWithOwnLayout("startup");
    });

    it("the same without a baseline", async () => {
      await joinWithOwnLayout("none");
    });

    it("the same for a machine pointed at another WebDAV file", async () => {
      await joinWithOwnLayout("other file");
    });

    it("the same for a machine that logs in to another account at the same address", async () => {
      await joinWithOwnLayout("other login");
    });

    it("a machine that joins still deletes what WebDAV has a tombstone for, and pushes what it deleted before", async () => {
      const fake = fakeBookmarks({
        toolbar_____: ["gone", "mine"].map((t) => ({ title: t, url: `https://${t}.ex/` })),
      }).install(browser.bookmarks);
      const here = await getLocalBookmarksSnapshot();
      const old = site("old", 2);
      // The baseline startup took still has old, which the user deleted since
      await saveLastSyncedState([...here, old], null);
      store.tombstones = [{ ...old, deleted: true, deletedAt: 1 }];
      // Another machine has old, and deleted gone
      file = [...here.filter((b) => !b.url), site("old", 0), { ...site("gone", 1), deleted: true, deletedAt: 1 }];

      await syncAllBookmarks(config, false);
      expect(browser.tabs.create.called, "removing gone here is confirmed first").to.be.true;
      await handleSync(config);

      expect(fake.titles(TB)).to.deep.equal(["mine"]);
      expect(file.filter((b) => !b.deleted && b.url).map((b) => b.title)).to.deep.equal(["mine"]);
      expect(file.filter((b) => b.deleted).map((b) => b.title).sort()).to.deep.equal(["gone", "old"]);
    });

    it("startup takes a missing baseline from the bookmarks here, not agreed with WebDAV, and keeps one it has", async () => {
      fakeBookmarks({ toolbar_____: [{ title: "a", url: "https://a.ex/" }] }).install(browser.bookmarks);

      await initializeBaseline();
      expect(store.lastSyncedState.filter((b) => b.url).map((b) => b.title)).to.deep.equal(["a"]);
      expect(store.baselineAgreedWith).to.equal(null);

      const agreed = [{ title: "", path: [] }];
      store.lastSyncedState = agreed;
      store.baselineAgreedWith = webdavFile(config);
      await initializeBaseline();
      expect(store.lastSyncedState).to.equal(agreed);
      expect(store.baselineAgreedWith).to.equal(webdavFile(config));
    });

    it("a first sync that waits for confirmation leaves the baseline not agreed", async () => {
      fakeBookmarks({
        toolbar_____: ["gone", "mine"].map((t) => ({ title: t, url: `https://${t}.ex/` })),
      }).install(browser.bookmarks);
      const here = await getLocalBookmarksSnapshot();
      // Storage cleared: no baseline. Another machine deleted gone.
      store.tombstones = [];
      file = [...here.filter((b) => !b.url), { ...site("gone", 0), deleted: true, deletedAt: 1 }];

      await syncAllBookmarks(config, false);

      expect(browser.tabs.create.called, "removing gone is confirmed first").to.be.true;
      expect(store.baselineAgreedWith).to.equal(null);
    });

    it("reads the tree once for a sync with nothing to do, four times for one that applies changes", async () => {
      const fake = fakeBookmarks({ toolbar_____: [{ title: "a", url: "https://a.ex/" }] }).install(browser.bookmarks);
      const here = await getLocalBookmarksSnapshot();
      store.lastSyncedState = here;
      store.tombstones = [];
      file = here;
      browser.bookmarks.getTree.resetHistory();

      await syncAllBookmarks(config, false);
      expect(browser.bookmarks.getTree.callCount, "nothing to do").to.equal(1);

      // Another machine added b. Read for the merge, before applying, before
      // ordering and for what is written.
      file = [...here, site("b", 1)];
      browser.bookmarks.getTree.resetHistory();
      await syncAllBookmarks(config, false);
      expect(fake.titles(TB)).to.deep.equal(["a", "b"]);
      expect(browser.bookmarks.getTree.callCount, "applied").to.equal(4);
    });

    it("merges copies that exist already, leaving separators and folders without a name alone", async () => {
      const fake = fakeBookmarks({
        toolbar_____: [
          { title: "X", url: "https://X.ex/" },
          { title: "a", url: "https://a.ex/" },
          { title: "X", url: "https://X.ex/" },
          { title: "F", children: [{ title: "p", url: "https://p.ex/" }] },
          { title: "F", children: [{ title: "q", url: "https://q.ex/" }, { title: "p", url: "https://p.ex/" }] },
          separator(),
          separator(),
          { title: "", children: [{ title: "u", url: "https://u.ex/" }] },
          { title: "", children: [{ title: "v", url: "https://v.ex/" }] },
        ],
        menu________: [{ title: "m", url: "https://m.ex/" }],
      }).install(browser.bookmarks);

      await removeAllDuplicates();

      expect(fake.titles(TB)).to.deep.equal(["X", "a", "F", "—", "—", "", ""]);
      expect(fake.titles(TB, "F")).to.deep.equal(["p", "q"]);
      expect(fake.titles("Bookmarks Menu")).to.deep.equal(["m"]);
    });

    it("reads the tree once when there are no copies", async () => {
      fakeBookmarks({
        toolbar_____: [{ title: "F", children: [{ title: "p", url: "https://p.ex/" }] }],
      }).install(browser.bookmarks);
      browser.bookmarks.getChildren.resetHistory();

      await removeAllDuplicates();

      expect(browser.bookmarks.getTree.calledOnce).to.be.true;
      expect(browser.bookmarks.getChildren.called).to.be.false;
    });
  });
});
