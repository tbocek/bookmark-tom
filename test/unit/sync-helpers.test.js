import { expect } from "chai";
import { loadModule } from "../setup.js";

const mod = loadModule("src/sync.js");
const {
  arraysEqual,
  bookmarkKey,
  isTombstone,
  isFolder,
  getActive,
  getTombstones,
  createTombstone,
  folderKey,
  foldersHolding,
  protectFoldersWithContent,
  diffStates,
  movedKeys,
  baselineAfterApply,
  baselineKnownTo,
} = mod;

describe("Sync Helper Functions", () => {
  describe("baselineKnownTo()", () => {
    const b = (title, path = ["Toolbar"]) => ({ title, url: `http://${title}.com`, path, index: 0 });

    it("keeps what WebDAV has or has a tombstone for, not what only this browser has", () => {
      const here = [b("Kept"), b("Deleted"), b("Moved"), b("Mine"), { title: "Toolbar", path: [], index: 1 }];
      const remote = [
        b("Kept"),
        { ...b("Deleted"), deleted: true, deletedAt: 1 },
        b("Moved", ["Menu"]),
        { title: "Toolbar", path: [], index: 1 },
      ];

      const known = baselineKnownTo(here, remote);

      expect(known.map((e) => e.title)).to.deep.equal(["Kept", "Deleted", "Toolbar"]);
    });
  });

  // ============================================
  // baselineAfterApply
  // ============================================
  describe("baselineAfterApply()", () => {
    const b = (title, index = 0, path = ["Toolbar"]) => ({ title, url: `http://${title}.com`, path, index });
    const titles = (state) => state.map((e) => `${e.path.join("/")}/${e.title}@${e.index}`);

    it("records what was added and removed here", () => {
      const result = baselineAfterApply(
        [b("X"), b("D", 1)],
        { insertions: [b("Y", 2)], deletions: [b("D", 1)] },
        [b("X", 0), b("Y", 1)],
      );

      expect(titles(result)).to.deep.equal(["Toolbar/X@0", "Toolbar/Y@1"]);
    });

    it("records a move as the bookmark in its new folder", () => {
      const result = baselineAfterApply(
        [b("X"), b("Y", 1)],
        { insertions: [b("X", 0, ["Toolbar", "F"])], deletions: [b("X")] },
        [b("Y", 0), b("X", 0, ["Toolbar", "F"])],
      );

      expect(titles(result)).to.deep.equal(["Toolbar/Y@1", "Toolbar/F/X@0"]);
    });

    it("keeps the order of what was there: the folders may not be in the new order yet", () => {
      const result = baselineAfterApply(
        [b("X", 0), b("Y", 1)],
        { insertions: [b("X", 1), b("Y", 0)], deletions: [] },
        [b("Y", 0), b("X", 1)],
      );

      expect(titles(result)).to.deep.equal(["Toolbar/X@0", "Toolbar/Y@1"]);
    });

    it("puts what was added where it is here, right after the entry before it that was there", () => {
      // Here: n is new and not synced yet, c moved up, x was just added
      const result = baselineAfterApply(
        [b("a", 0), b("b", 1), b("c", 2)],
        { insertions: [b("x", 1), b("y", 0, ["Toolbar", "F"])], deletions: [] },
        [b("c", 0), b("y", 0, ["Toolbar", "F"]), b("a", 1), b("n", 2), b("x", 3), b("b", 4)],
      );

      expect(titles(result)).to.deep.equal([
        "Toolbar/a@0",
        "Toolbar/b@2",
        "Toolbar/c@3",
        "Toolbar/x@1",
        "Toolbar/F/y@0",
      ]);
    });

    it("puts what was added first here at the start, and what is gone again at the end", () => {
      const result = baselineAfterApply(
        [b("a", 0), b("b", 1)],
        { insertions: [b("x", 0), b("gone", 1)], deletions: [] },
        [b("x", 0), b("a", 1), b("b", 2)],
      );

      expect(titles(result)).to.deep.equal(["Toolbar/a@1", "Toolbar/b@2", "Toolbar/x@0", "Toolbar/gone@3"]);
    });

    it("leaves the baseline as it is when nothing was made", () => {
      const baseline = [b("X"), b("Y", 1)];

      expect(baselineAfterApply(baseline, { insertions: [], deletions: [] }, [b("Y"), b("X", 1)])).to.deep.equal(baseline);
    });
  });

  // ============================================
  // arraysEqual
  // ============================================
  describe("arraysEqual()", () => {
    it("returns true for both null", () => {
      expect(arraysEqual(null, null)).to.be.true;
    });

    it("returns false for null vs array", () => {
      expect(arraysEqual(null, [1])).to.be.false;
    });

    it("returns false for array vs null", () => {
      expect(arraysEqual([1], null)).to.be.false;
    });

    it("returns false for different lengths", () => {
      expect(arraysEqual([1, 2], [1])).to.be.false;
    });

    it("returns true for same arrays", () => {
      expect(arraysEqual(["a", "b"], ["a", "b"])).to.be.true;
    });

    it("returns true for empty arrays", () => {
      expect(arraysEqual([], [])).to.be.true;
    });

    it("returns false for different content", () => {
      expect(arraysEqual(["a"], ["b"])).to.be.false;
    });
  });

  // ============================================
  // bookmarkKey
  // ============================================
  describe("bookmarkKey()", () => {
    it("is the same for the same title, path and url, whatever the position", () => {
      const a = { title: "X", url: "http://x.com", path: ["Toolbar", "Sub"], index: 0 };
      expect(bookmarkKey(a)).to.equal(bookmarkKey({ ...a, index: 7 }));
    });

    it("treats a missing url like an empty one (folders)", () => {
      expect(bookmarkKey({ title: "F", path: ["Toolbar"] })).to.equal(
        bookmarkKey({ title: "F", url: "", path: ["Toolbar"] }),
      );
    });

    it("tells apart what only looks alike when joined: a folder named a/b and b inside a", () => {
      const named = bookmarkKey({ title: "X", url: "http://x.com", path: ["a/b"] });
      const nested = bookmarkKey({ title: "X", url: "http://x.com", path: ["a", "b"] });
      expect(named).to.not.equal(nested);
    });

    it("tells apart a | in a title from the next field", () => {
      const piped = bookmarkKey({ title: "a|b", url: "", path: [] });
      const split = bookmarkKey({ title: "a", url: "", path: ["b"] });
      expect(piped).to.not.equal(split);
    });
  });

  // ============================================
  // isTombstone / isFolder
  // ============================================
  describe("isTombstone()", () => {
    it("returns true for deleted bookmark", () => {
      expect(isTombstone({ deleted: true })).to.be.true;
    });

    it("returns false for active bookmark", () => {
      expect(isTombstone({ title: "X" })).to.be.false;
    });

    it("returns false for deleted=false", () => {
      expect(isTombstone({ deleted: false })).to.be.false;
    });
  });

  describe("isFolder()", () => {
    it("returns true when no url", () => {
      expect(isFolder({ title: "F", path: ["Toolbar"] })).to.be.true;
    });

    it("returns false when url present", () => {
      expect(isFolder({ title: "X", url: "http://x.com" })).to.be.false;
    });

    it("returns true when url is empty string", () => {
      // Empty string is falsy, so isFolder returns true
      expect(isFolder({ title: "F", url: "" })).to.be.true;
    });
  });

  // ============================================
  // getActive / getTombstones
  // ============================================
  describe("getActive()", () => {
    it("filters out tombstones", () => {
      const list = [
        { title: "A", url: "http://a.com", path: ["Toolbar"] },
        { title: "B", deleted: true },
        { title: "C", url: "http://c.com", path: ["Toolbar"] },
      ];
      const active = getActive(list);
      expect(active).to.have.lengthOf(2);
      expect(active.map((b) => b.title)).to.deep.equal(["A", "C"]);
    });

    it("returns empty array for null input", () => {
      expect(getActive(null)).to.deep.equal([]);
    });

    it("returns empty array for empty list", () => {
      expect(getActive([])).to.deep.equal([]);
    });
  });

  describe("getTombstones()", () => {
    it("returns only tombstones", () => {
      const list = [
        { title: "A" },
        { title: "B", deleted: true },
        { title: "C", deleted: true },
      ];
      const tombs = getTombstones(list);
      expect(tombs).to.have.lengthOf(2);
    });

    it("returns empty array for null input", () => {
      expect(getTombstones(null)).to.deep.equal([]);
    });
  });

  // ============================================
  // foldersHolding
  // ============================================
  describe("foldersHolding()", () => {
    const holds = (folder, state) => foldersHolding(state).has(folderKey(folder));
    const f = { title: "F", path: ["Toolbar"] };

    it("names the folders an entry is in, at any depth", () => {
      const state = [{ title: "X", url: "http://x.com", path: ["Toolbar", "F", "Sub"] }];

      expect(holds(f, state)).to.be.true;
      expect(holds({ title: "Sub", path: ["Toolbar", "F"] }, state)).to.be.true;
      expect(holds({ title: "G", path: ["Toolbar"] }, state)).to.be.false;
    });

    it("an empty folder holds something too: the folder above keeps it", () => {
      expect(holds(f, [{ title: "Empty", path: ["Toolbar", "F"] }])).to.be.true;
    });

    it("tombstones hold nothing", () => {
      expect(holds(f, [{ title: "X", url: "http://x.com", path: ["Toolbar", "F"], deleted: true }])).to.be.false;
      expect(holds(f, [])).to.be.false;
    });

    it("tells a folder named a/b from b inside a", () => {
      const state = [{ title: "X", url: "http://x.com", path: ["Toolbar", "a/b"] }];

      expect(holds({ title: "b", path: ["Toolbar", "a"] }, state)).to.be.false;
    });
  });

  // ============================================
  // protectFoldersWithContent
  // ============================================
  describe("protectFoldersWithContent()", () => {
    it("converts folder tombstone back to active when it has content", () => {
      const newState = [
        {
          title: "F",
          path: ["Toolbar"],
          index: 0,
          deleted: true,
          deletedAt: 123,
        },
        { title: "X", url: "http://x.com", path: ["Toolbar", "F"], index: 0 },
      ];
      const result = protectFoldersWithContent(newState);
      const folder = result.find((b) => b.title === "F");
      expect(folder.deleted).to.be.undefined;
    });

    it("keeps folder tombstone when no content", () => {
      const newState = [
        {
          title: "F",
          path: ["Toolbar"],
          index: 0,
          deleted: true,
          deletedAt: 123,
        },
      ];
      const result = protectFoldersWithContent(newState);
      expect(result[0].deleted).to.be.true;
    });

    it("does not affect non-folder tombstones", () => {
      const newState = [
        {
          title: "X",
          url: "http://x.com",
          path: ["Toolbar"],
          index: 0,
          deleted: true,
          deletedAt: 123,
        },
      ];
      const result = protectFoldersWithContent(newState);
      expect(result[0].deleted).to.be.true;
    });

    it("does not affect active bookmarks", () => {
      const newState = [
        { title: "X", url: "http://x.com", path: ["Toolbar"], index: 0 },
      ];
      const result = protectFoldersWithContent(newState);
      expect(result).to.deep.equal(newState);
    });
  });

  // ============================================
  // diffStates
  // ============================================
  describe("diffStates()", () => {
    it("detects insertions", () => {
      const current = [];
      const target = [
        { title: "X", url: "http://x.com", path: ["Toolbar"], index: 0 },
      ];
      const result = diffStates(current, target);
      expect(result.insertions).to.have.lengthOf(1);
      expect(result.deletions).to.be.empty;
    });

    it("detects deletions", () => {
      const current = [
        { title: "X", url: "http://x.com", path: ["Toolbar"], index: 0 },
      ];
      const target = [];
      const result = diffStates(current, target);
      expect(result.deletions).to.have.lengthOf(1);
      expect(result.insertions).to.be.empty;
    });

    it("detects index updates", () => {
      const current = [
        { title: "X", url: "http://x.com", path: ["Toolbar"], index: 0 },
      ];
      const target = [
        { title: "X", url: "http://x.com", path: ["Toolbar"], index: 5 },
      ];
      const result = diffStates(current, target);
      expect(result.updates).to.have.lengthOf(1);
      expect(result.updates[0].changedAttribute).to.equal("index");
    });

    it("returns empty for identical states", () => {
      const state = [
        { title: "X", url: "http://x.com", path: ["Toolbar"], index: 0 },
      ];
      const result = diffStates(state, state);
      expect(result.insertions).to.be.empty;
      expect(result.deletions).to.be.empty;
      expect(result.updates).to.be.empty;
    });

    it("handles mixed changes", () => {
      const current = [
        { title: "A", url: "http://a.com", path: ["Toolbar"], index: 0 },
        { title: "B", url: "http://b.com", path: ["Toolbar"], index: 1 },
      ];
      const target = [
        { title: "B", url: "http://b.com", path: ["Toolbar"], index: 0 },
        { title: "C", url: "http://c.com", path: ["Toolbar"], index: 1 },
      ];
      const result = diffStates(current, target);
      expect(result.insertions).to.have.lengthOf(1); // C
      expect(result.deletions).to.have.lengthOf(1); // A
      expect(result.updates).to.have.lengthOf(1); // B index change
    });

    it("ignores tombstones in both states", () => {
      const current = [
        {
          title: "X",
          url: "http://x.com",
          path: ["Toolbar"],
          index: 0,
          deleted: true,
        },
      ];
      const target = [];
      const result = diffStates(current, target);
      expect(result.deletions).to.be.empty;
      expect(result.insertions).to.be.empty;
    });
  });

  // ============================================
  // movedKeys
  // ============================================
  describe("movedKeys()", () => {
    const keys = (letters) => letters.split("");
    const moved = (before, after) => [...movedKeys(keys(before), keys(after))].sort().join("");

    it("an addition or a removal above shifts positions but moves nothing", () => {
      expect(moved("abcd", "xabcd")).to.equal("");
      expect(moved("abcd", "abxcd")).to.equal("");
      expect(moved("abcd", "bcd")).to.equal("");
    });

    it("names the bookmark that moved, not the ones it passed", () => {
      expect(moved("abcde", "eabcd")).to.equal("e");
      expect(moved("abcde", "bcdea")).to.equal("a");
      expect(moved("abcde", "adbce")).to.equal("d");
    });

    it("keeps the longest run that stayed in order", () => {
      expect(moved("abcdef", "fedcba")).to.have.lengthOf(5);
      expect(moved("abcdef", "badcfe")).to.have.lengthOf(3);
    });
  });

  // ============================================
  // createTombstone
  // ============================================
  describe("createTombstone()", () => {
    it("creates a tombstone with deleted flag and timestamp", () => {
      const before = Date.now();
      const tomb = createTombstone({
        title: "X",
        url: "http://x.com",
        path: ["Toolbar"],
        index: 3,
      });
      expect(tomb.deleted).to.be.true;
      expect(tomb.deletedAt).to.be.at.least(before);
      expect(tomb.title).to.equal("X");
      expect(tomb.url).to.equal("http://x.com");
      expect(tomb.path).to.deep.equal(["Toolbar"]);
      expect(tomb.index).to.equal(3);
    });

    it("normalizes undefined url to empty string", () => {
      const tomb = createTombstone({ title: "F", path: ["Toolbar"], index: 0 });
      expect(tomb.url).to.equal("");
    });
  });
});
