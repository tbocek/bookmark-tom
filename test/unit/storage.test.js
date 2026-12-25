import { expect } from "chai";
import sinon from "sinon";
import { loadModule } from "../setup.js";

const mod = loadModule("src/storage.js");
const {
  getLocalTombstones,
  saveLocalTombstones,
  addLocalTombstones,
  addLocalTombstoneDirectly,
  removeLocalTombstonesForPath,
  getLastSyncedState,
  saveLastSyncedState,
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
    const tomb = (title) => ({ title, url: `http://${title}.com`, path: ["Toolbar"], deleted: true });
    const sameTitle = (a, b) => a.title === b.title;

    it("adds the new tombstones in one write, skipping those already there", async () => {
      browser.storage.local.get.resolves({ tombstones: [tomb("a")] });

      await addLocalTombstones([tomb("a"), tomb("b"), tomb("c")], sameTitle);

      expect(browser.storage.local.set.calledOnce).to.be.true;
      const saved = browser.storage.local.set.firstCall.args[0].tombstones;
      expect(saved.map((t) => t.title)).to.deep.equal(["a", "b", "c"]);
    });

    it("writes nothing when all are there or there are none", async () => {
      browser.storage.local.get.resolves({ tombstones: [tomb("a")] });

      await addLocalTombstones([tomb("a")], sameTitle);
      await addLocalTombstones([], sameTitle);

      expect(browser.storage.local.set.called).to.be.false;
    });
  });

  describe("addLocalTombstoneDirectly()", () => {
    it("adds tombstone when not duplicate", async () => {
      browser.storage.local.get.resolves({ tombstones: [] });
      const mockMatch = () => false;

      await addLocalTombstoneDirectly(
        {
          title: "X",
          url: "http://x.com",
          path: ["Toolbar"],
          deleted: true,
          deletedAt: 123,
        },
        mockMatch,
      );

      const saved = browser.storage.local.set.firstCall.args[0].tombstones;
      expect(saved).to.have.lengthOf(1);
    });

    it("skips existing tombstone", async () => {
      browser.storage.local.get.resolves({
        tombstones: [{ title: "X", deleted: true }],
      });
      const mockMatch = () => true;

      await addLocalTombstoneDirectly({ title: "X", deleted: true }, mockMatch);

      expect(browser.storage.local.set.called).to.be.false;
    });
  });

  // ============================================
  // removeLocalTombstonesForPath
  // ============================================

  describe("removeLocalTombstonesForPath()", () => {
    const arrEqual = (a, b) => {
      if (!a && !b) return true;
      if (!a || !b) return false;
      if (a.length !== b.length) return false;
      return a.every((v, i) => v === b[i]);
    };

    it("removes tombstones with exact path match", async () => {
      browser.storage.local.get.resolves({
        tombstones: [
          { title: "X", path: ["Toolbar", "F"], deleted: true },
          { title: "Y", path: ["Toolbar"], deleted: true },
        ],
      });

      await removeLocalTombstonesForPath(["Toolbar", "F"], arrEqual);

      const saved = browser.storage.local.set.firstCall.args[0].tombstones;
      expect(saved).to.have.lengthOf(1);
      expect(saved[0].title).to.equal("Y");
    });

    it("removes tombstones inside the path (children)", async () => {
      browser.storage.local.get.resolves({
        tombstones: [
          { title: "X", path: ["Toolbar", "F", "Sub"], deleted: true },
          { title: "Y", path: ["Toolbar", "F"], deleted: true },
          { title: "Z", path: ["Other"], deleted: true },
        ],
      });

      await removeLocalTombstonesForPath(["Toolbar", "F"], arrEqual);

      const saved = browser.storage.local.set.firstCall.args[0].tombstones;
      expect(saved).to.have.lengthOf(1);
      expect(saved[0].title).to.equal("Z");
    });

    it("does nothing when no tombstones match", async () => {
      browser.storage.local.get.resolves({
        tombstones: [{ title: "X", path: ["Other"], deleted: true }],
      });

      await removeLocalTombstonesForPath(["Toolbar", "F"], arrEqual);

      // No save because nothing changed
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
    it("saves state with timestamp", async () => {
      const before = Date.now();
      await saveLastSyncedState([{ title: "X" }]);

      expect(browser.storage.local.set.calledOnce).to.be.true;
      const args = browser.storage.local.set.firstCall.args[0];
      expect(args.lastSyncedState).to.deep.equal([{ title: "X" }]);
      expect(args.lastSyncTimestamp).to.be.at.least(before);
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
