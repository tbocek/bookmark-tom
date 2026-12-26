import { expect } from "chai";
import sinon from "sinon";
import { loadModule } from "../setup.js";

global.bookmarkKey = loadModule("src/sync.js").bookmarkKey;
const mod = loadModule("src/storage.js");
const {
  getLocalTombstones,
  saveLocalTombstones,
  addLocalTombstones,
  getLastSyncedState,
  saveLastSyncedState,
  isBaselineAgreed,
  saveDebugLog,
  getDebugLogs,
} = mod;

describe("Storage Module", () => {
  beforeEach(() => {
    // Reset stubs individually (keeps them as stubs, unlike sinon.restore())
    browser.storage.local.get.reset();
    browser.storage.local.set.reset();
    browser.storage.local.remove.reset();
    browser.bookmarks.getTree.reset();
    browser.bookmarks.get.reset();

    // Default behaviors
    browser.storage.local.get.resolves({});
    browser.storage.local.set.resolves();
    browser.storage.local.remove.resolves();
  });

  // ============================================
  // Tombstones
  // ============================================

  describe("getLocalTombstones()", () => {
    it("returns empty array when none stored", async () => {
      browser.storage.local.get.resolves({});
      const tombs = await getLocalTombstones();
      expect(tombs).to.deep.equal([]);
    });

    it("returns stored tombstones", async () => {
      const stored = [{ title: "X", deleted: true }];
      browser.storage.local.get.resolves({ tombstones: stored });
      const tombs = await getLocalTombstones();
      expect(tombs).to.deep.equal(stored);
    });
  });

  describe("saveLocalTombstones()", () => {
    it("saves tombstones to storage", async () => {
      const tombs = [{ title: "X", deleted: true }];
      await saveLocalTombstones(tombs);
      expect(browser.storage.local.set.calledWith({ tombstones: tombs })).to.be
        .true;
    });
  });

  describe("addLocalTombstones()", () => {
    const tomb = (title, path = ["Toolbar"]) => ({ title, url: `http://${title}.com`, path, deleted: true, deletedAt: 1 });

    it("adds the new tombstones in one write, skipping bookmarks that have one", async () => {
      browser.storage.local.get.resolves({ tombstones: [tomb("a")] });

      await addLocalTombstones([{ ...tomb("a"), deletedAt: 2 }, tomb("b"), tomb("b"), tomb("a", ["Menu"])]);

      expect(browser.storage.local.set.calledOnce).to.be.true;
      const saved = browser.storage.local.set.firstCall.args[0].tombstones;
      expect(saved.map((t) => `${t.path}/${t.title}@${t.deletedAt}`)).to.deep.equal([
        "Toolbar/a@1",
        "Toolbar/b@1",
        "Menu/a@1",
      ]);
    });

    it("writes nothing when all are there or there are none", async () => {
      browser.storage.local.get.resolves({ tombstones: [tomb("a")] });

      await addLocalTombstones([tomb("a")]);
      await addLocalTombstones([]);

      expect(browser.storage.local.set.called).to.be.false;
    });
  });

  // ============================================
  // Last Synced State
  // ============================================

  describe("getLastSyncedState()", () => {
    it("returns empty array when none stored", async () => {
      browser.storage.local.get.resolves({});
      const state = await getLastSyncedState();
      expect(state).to.deep.equal([]);
    });

    it("returns stored state", async () => {
      const stored = [{ title: "X" }];
      browser.storage.local.get.resolves({ lastSyncedState: stored });
      const state = await getLastSyncedState();
      expect(state).to.deep.equal(stored);
    });
  });

  describe("saveLastSyncedState()", () => {
    it("saves the state with the WebDAV file it was agreed with, or none", async () => {
      await saveLastSyncedState([{ title: "X" }], "http://dav/a.json");
      await saveLastSyncedState([{ title: "Y" }]);

      expect(browser.storage.local.set.firstCall.args[0]).to.deep.equal({
        lastSyncedState: [{ title: "X" }],
        baselineAgreedWith: "http://dav/a.json",
      });
      expect(browser.storage.local.set.secondCall.args[0]).to.deep.equal({
        lastSyncedState: [{ title: "Y" }],
        baselineAgreedWith: null,
      });
    });
  });

  describe("isBaselineAgreed()", () => {
    it("is true only for the file a sync agreed on the baseline with", async () => {
      browser.storage.local.get.resolves({ baselineAgreedWith: "http://dav/a.json" });
      expect(await isBaselineAgreed("http://dav/a.json")).to.be.true;
      expect(await isBaselineAgreed("http://dav/b.json"), "another file").to.be.false;
      browser.storage.local.get.resolves({ baselineAgreedWith: null });
      expect(await isBaselineAgreed("http://dav/a.json"), "taken from this browser").to.be.false;
      browser.storage.local.get.resolves({});
      expect(await isBaselineAgreed("http://dav/a.json"), "saved by an earlier version").to.be.false;
      expect(await isBaselineAgreed(undefined), "no address").to.be.false;
    });
  });

  // ============================================
  // Debug Logs
  // ============================================

  describe("saveDebugLog()", () => {
    it("adds log entry to front", async () => {
      browser.storage.local.get.resolves({ debugLogs: [{ ts: 1 }] });

      await saveDebugLog({ ts: 2 });

      const saved = browser.storage.local.set.firstCall.args[0].debugLogs;
      expect(saved[0].ts).to.equal(2);
      expect(saved[1].ts).to.equal(1);
    });

    it("respects MAX_DEBUG_LOGS limit of 3", async () => {
      browser.storage.local.get.resolves({
        debugLogs: [{ ts: 3 }, { ts: 2 }, { ts: 1 }],
      });

      await saveDebugLog({ ts: 4 });

      const saved = browser.storage.local.set.firstCall.args[0].debugLogs;
      expect(saved).to.have.lengthOf(3);
      expect(saved[0].ts).to.equal(4);
      expect(saved[2].ts).to.equal(2); // ts:1 dropped
    });

    it("handles empty initial logs", async () => {
      browser.storage.local.get.resolves({});

      await saveDebugLog({ ts: 1 });

      const saved = browser.storage.local.set.firstCall.args[0].debugLogs;
      expect(saved).to.have.lengthOf(1);
    });

    it("keeps the states only in the newest log, the changes in all", async () => {
      const log = (ts) => ({
        timestamp: ts,
        baseline: ["b"],
        local: ["l"],
        remote: ["r"],
        newState: ["n"],
        changes: { localIns: [`x${ts}`] },
      });
      browser.storage.local.get.resolves({ debugLogs: [log(2), { timestamp: 1, changes: {} }] });

      await saveDebugLog(log(3));

      const saved = browser.storage.local.set.firstCall.args[0].debugLogs;
      expect(saved).to.deep.equal([
        log(3),
        { timestamp: 2, changes: { localIns: ["x2"] } },
        { timestamp: 1, changes: {} },
      ]);
    });
  });

  describe("getDebugLogs()", () => {
    it("returns empty array when none stored", async () => {
      browser.storage.local.get.resolves({});
      const logs = await getDebugLogs();
      expect(logs).to.deep.equal([]);
    });

    it("returns stored logs", async () => {
      const stored = [{ ts: 1 }];
      browser.storage.local.get.resolves({ debugLogs: stored });
      const logs = await getDebugLogs();
      expect(logs).to.deep.equal(stored);
    });
  });
});
