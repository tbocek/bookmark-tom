import { expect } from "chai";
import fs from "fs";
import path from "path";

const filePath = path.join(process.cwd(), "src/sync.js");
const code = fs.readFileSync(filePath, "utf-8");
const moduleExports = eval(code);
const calcSyncChanges = moduleExports.calcSyncChanges;
const createTombstone = moduleExports.createTombstone;

/**
 * Edge cases around the move detection in mergeStates (findMovedCopy /
 * resolvePlacement / relocatePlaced).
 *
 * Move detection infers a move from "this side has the same title+url under a
 * different path and recorded no tombstone". Every scenario below checks that
 * this inference is not made where it should not be (a real delete, a genuine
 * duplicate) and that a real move converges instead of churning.
 */

function describeBm(bm) {
  const del = bm.deleted ? " [DEL]" : "";
  return `${bm.title}|${bm.url || "-"}|${(bm.path || []).join("/")}@${bm.index}${del}`;
}

function describeUpd(u) {
  return `${describeBm(u.oldBookmark)} -> ${describeBm(u.newBookmark)} (${u.changedAttribute})`;
}

function report(label, result) {
  const lc = result.localChanges;
  const rc = result.remoteChanges;
  console.log(
    `\n[${label}] local: ins=${lc.insertions.length} del=${lc.deletions.length} upd=${lc.updates.length}` +
      ` | remote: ins=${rc.insertions.length} del=${rc.deletions.length} upd=${rc.updates.length}`,
  );
  const dump = (name, arr) => {
    if (arr.length)
      console.log(`    ${name}: ${arr.map(describeBm).join("  ,  ")}`);
  };
  dump("local.ins", lc.insertions);
  dump("local.del", lc.deletions);
  if (lc.updates.length)
    console.log(`    local.upd: ${lc.updates.map(describeUpd).join("  ,  ")}`);
  dump("remote.ins", rc.insertions);
  dump("remote.del", rc.deletions);
  if (rc.updates.length)
    console.log(`    remote.upd: ${rc.updates.map(describeUpd).join("  ,  ")}`);
}

/** Active (non tombstone) entries of a state. */
function active(state) {
  return (state || []).filter((b) => !b.deleted);
}

/** The identity set (title+url+path) of the active entries of a state. */
function identities(state) {
  return new Set(
    active(state).map(
      (b) => `${b.title}|${b.url || ""}|${(b.path || []).join("/")}`,
    ),
  );
}

/**
 * Convergence helper. Feed newState back as the next sync's remote state with
 * local unchanged: a correct merge is a fixed point, so the second pass must
 * demand nothing at all. This is the property behind the reported symptom - if
 * it fails, the two sides keep trading changes every sync.
 */
function expectConverges(
  label,
  oldRemoteState,
  currentLocalState,
  currentRemoteState,
) {
  const first = calcSyncChanges(
    oldRemoteState,
    currentLocalState,
    currentRemoteState,
  );
  const second = calcSyncChanges(
    oldRemoteState,
    currentLocalState,
    first.newState,
  );
  report(`${label} -> second pass`, second);
  const lc = second.localChanges;
  const rc = second.remoteChanges;
  expect(lc.insertions, "second pass local insertions").to.be.empty;
  expect(lc.deletions, "second pass local deletions").to.be.empty;
  expect(lc.updates, "second pass local updates").to.be.empty;
  expect(rc.insertions, "second pass remote insertions").to.be.empty;
  expect(rc.deletions, "second pass remote deletions").to.be.empty;
  expect(rc.updates, "second pass remote updates").to.be.empty;
  return first;
}

describe("Move detection - edge cases", () => {
  // ============================================
  // DUPLICATES: same title+url more than once
  // ============================================

  describe("Duplicates", () => {
    it("Scenario 1: two identical bookmarks reordered - no insert/delete", () => {
      // The same page saved twice in one folder: identical title, url and path,
      // only the index differs. Local just swapped the two copies.
      const oldRemoteState = [
        { title: "F", path: ["Toolbar"], index: 0 },
        {
          title: "D",
          url: "http://d.com",
          path: ["Toolbar", "F"],
          index: 0,
        },
        {
          title: "D",
          url: "http://d.com",
          path: ["Toolbar", "F"],
          index: 1,
        },
      ];
      const currentLocalState = [
        { title: "F", path: ["Toolbar"], index: 0 },
        {
          title: "D",
          url: "http://d.com",
          path: ["Toolbar", "F"],
          index: 0,
        },
        {
          title: "D",
          url: "http://d.com",
          path: ["Toolbar", "F"],
          index: 1,
        },
      ];
      const currentRemoteState = [
        { title: "F", path: ["Toolbar"], index: 0 },
        {
          title: "D",
          url: "http://d.com",
          path: ["Toolbar", "F"],
          index: 1,
        },
        {
          title: "D",
          url: "http://d.com",
          path: ["Toolbar", "F"],
          index: 0,
        },
      ];

      const result = calcSyncChanges(
        oldRemoteState,
        currentLocalState,
        currentRemoteState,
      );
      report("scenario 1: duplicate reorder", result);

      expect(result.localChanges.insertions, "local insertions").to.be.empty;
      expect(result.localChanges.deletions, "local deletions").to.be.empty;
      expect(result.remoteChanges.insertions, "remote insertions").to.be.empty;
      expect(result.remoteChanges.deletions, "remote deletions").to.be.empty;
    });

    it("Scenario 2: real delete without tombstone, duplicate elsewhere - deletion must propagate", () => {
      // Baseline holds the same bookmark twice: at /F1 and at /F2 (a long-standing
      // duplicate). Local deleted the /F1 copy and recorded NO tombstone. The
      // surviving /F2 copy must not let move inference swallow the deletion: the
      // remote still has /F1 and has to drop it.
      const oldRemoteState = [
        { title: "F1", path: ["Toolbar"], index: 0 },
        { title: "F2", path: ["Toolbar"], index: 1 },
        {
          title: "D",
          url: "http://d.com",
          path: ["Toolbar", "F1"],
          index: 0,
        },
        {
          title: "D",
          url: "http://d.com",
          path: ["Toolbar", "F2"],
          index: 0,
        },
      ];
      const currentLocalState = [
        { title: "F1", path: ["Toolbar"], index: 0 },
        { title: "F2", path: ["Toolbar"], index: 1 },
        {
          title: "D",
          url: "http://d.com",
          path: ["Toolbar", "F2"],
          index: 0,
        },
      ];
      const currentRemoteState = [
        { title: "F1", path: ["Toolbar"], index: 0 },
        { title: "F2", path: ["Toolbar"], index: 1 },
        {
          title: "D",
          url: "http://d.com",
          path: ["Toolbar", "F1"],
          index: 0,
        },
        {
          title: "D",
          url: "http://d.com",
          path: ["Toolbar", "F2"],
          index: 0,
        },
      ];

      const result = calcSyncChanges(
        oldRemoteState,
        currentLocalState,
        currentRemoteState,
      );
      report("scenario 2: delete vs duplicate elsewhere", result);

      // The remote copy at /F1 must go away: either as a deletion or a tombstone.
      const f1Gone =
        result.remoteChanges.deletions.some(
          (d) => d.title === "D" && arraysInclude(d.path, "F1"),
        ) ||
        result.newState.some(
          (b) => b.deleted && b.title === "D" && arraysInclude(b.path, "F1"),
        );
      expect(f1Gone, "the deleted /F1 copy must not survive on remote").to.be
        .true;
      // And nothing may be re-inserted for it.
      expect(
        result.remoteChanges.insertions.filter(
          (i) => i.title === "D" && arraysInclude(i.path, "F1"),
        ),
        "the deleted /F1 copy must not be pushed back",
      ).to.be.empty;
    });

    it("Scenario 3: bookmark moved twice in one session, tombstone for the first slot only", () => {
      // X starts at /A, is dragged to /B and then to /C before any sync runs.
      // Only the /A tombstone exists, because the /B slot was never in the
      // baseline and so never produced one.
      const oldRemoteState = [
        { title: "A", path: ["Toolbar"], index: 0 },
        { title: "B", path: ["Toolbar"], index: 1 },
        { title: "C", path: ["Toolbar"], index: 2 },
        {
          title: "X",
          url: "http://x.com",
          path: ["Toolbar", "A"],
          index: 0,
        },
      ];
      const currentLocalState = [
        { title: "A", path: ["Toolbar"], index: 0 },
        { title: "B", path: ["Toolbar"], index: 1 },
        { title: "C", path: ["Toolbar"], index: 2 },
        {
          title: "X",
          url: "http://x.com",
          path: ["Toolbar", "C"],
          index: 0,
        },
        createTombstone({
          title: "X",
          url: "http://x.com",
          path: ["Toolbar", "A"],
          index: 0,
        }),
      ];
      const currentRemoteState = [
        { title: "A", path: ["Toolbar"], index: 0 },
        { title: "B", path: ["Toolbar"], index: 1 },
        { title: "C", path: ["Toolbar"], index: 2 },
        {
          title: "X",
          url: "http://x.com",
          path: ["Toolbar", "A"],
          index: 0,
        },
      ];

      const result = calcSyncChanges(
        oldRemoteState,
        currentLocalState,
        currentRemoteState,
      );
      report("scenario 3: moved twice", result);

      expect(result.localChanges.insertions, "local insertions").to.be.empty;
      expect(result.localChanges.deletions, "local deletions").to.be.empty;
      expect(
        result.remoteChanges.deletions,
        "remote deletions",
      ).to.have.lengthOf(1);
      expect(
        result.remoteChanges.insertions,
        "remote insertions",
      ).to.have.lengthOf(1);
      expect(
        result.remoteChanges.insertions[0].path,
        "X lands in C",
      ).to.include("C");
    });

    it("Scenario 4: both sides moved the same bookmark to different folders", () => {
      // Case 18 of sync.test.js: each side keeps its own destination, so both
      // copies exist afterwards. Move detection must not collapse them.
      const oldRemoteState = [
        { title: "F1", path: ["Toolbar"], index: 0 },
        { title: "F2", path: ["Toolbar"], index: 1 },
        { title: "F3", path: ["Toolbar"], index: 2 },
        {
          title: "X",
          url: "http://x.com",
          path: ["Toolbar", "F1"],
          index: 0,
        },
      ];
      const currentLocalState = [
        { title: "F1", path: ["Toolbar"], index: 0 },
        { title: "F2", path: ["Toolbar"], index: 1 },
        { title: "F3", path: ["Toolbar"], index: 2 },
        {
          title: "X",
          url: "http://x.com",
          path: ["Toolbar", "F3"],
          index: 0,
        },
        createTombstone({
          title: "X",
          url: "http://x.com",
          path: ["Toolbar", "F1"],
          index: 0,
        }),
      ];
      const currentRemoteState = [
        { title: "F1", path: ["Toolbar"], index: 0 },
        { title: "F2", path: ["Toolbar"], index: 1 },
        { title: "F3", path: ["Toolbar"], index: 2 },
        {
          title: "X",
          url: "http://x.com",
          path: ["Toolbar", "F2"],
          index: 0,
        },
        {
          title: "X",
          url: "http://x.com",
          path: ["Toolbar", "F1"],
          index: 0,
          deleted: true,
          deletedAt: Date.now(),
        },
      ];

      const result = calcSyncChanges(
        oldRemoteState,
        currentLocalState,
        currentRemoteState,
      );
      report("scenario 4: both sides moved differently", result);

      expect(
        result.localChanges.insertions.some(
          (i) => i.title === "X" && i.path.includes("F2"),
        ),
        "X at F2 inserted locally",
      ).to.be.true;
      expect(
        result.remoteChanges.insertions.some(
          (i) => i.title === "X" && i.path.includes("F3"),
        ),
        "X at F3 pushed to remote",
      ).to.be.true;
    });
  });

  // ============================================
  // FOLDERS AND ROOT LEVEL
  // ============================================

  describe("Folders and root level", () => {
    it("Scenario 5: child moved into a folder the other side deleted - nothing vanishes", () => {
      // Remote deleted folder F2 (tombstone for F2). Local moved X from F1 into
      // F2 before noticing. X must survive somewhere; it must not be dropped just
      // because its new home is gone on the other side.
      const oldRemoteState = [
        { title: "F1", path: ["Toolbar"], index: 0 },
        { title: "F2", path: ["Toolbar"], index: 1 },
        {
          title: "X",
          url: "http://x.com",
          path: ["Toolbar", "F1"],
          index: 0,
        },
      ];
      const currentLocalState = [
        { title: "F1", path: ["Toolbar"], index: 0 },
        { title: "F2", path: ["Toolbar"], index: 1 },
        {
          title: "X",
          url: "http://x.com",
          path: ["Toolbar", "F2"],
          index: 0,
        },
        createTombstone({
          title: "X",
          url: "http://x.com",
          path: ["Toolbar", "F1"],
          index: 0,
        }),
      ];
      const currentRemoteState = [
        { title: "F1", path: ["Toolbar"], index: 0 },
        {
          title: "F2",
          path: ["Toolbar"],
          index: 1,
          deleted: true,
          deletedAt: Date.now(),
        },
        {
          title: "X",
          url: "http://x.com",
          path: ["Toolbar", "F1"],
          index: 0,
          deleted: true,
          deletedAt: Date.now(),
        },
      ];

      const result = calcSyncChanges(
        oldRemoteState,
        currentLocalState,
        currentRemoteState,
      );
      report("scenario 5: moved into a deleted folder", result);

      // Local already holds X where it wants it: no local churn.
      expect(result.localChanges.insertions, "local insertions").to.be.empty;
      expect(result.localChanges.deletions, "local deletions").to.be.empty;
      // X survives in the merged state.
      expect(
        active(result.newState).some((b) => b.title === "X"),
        "X must survive the merge",
      ).to.be.true;
    });

    it("Scenario 6: item moved between the root and a folder", () => {
      // Root-level items carry an empty path array, which is the one place where
      // path comparison meets a falsy value.
      const oldRemoteState = [
        { title: "F", path: ["Toolbar"], index: 0 },
        { title: "R", url: "http://r.com", path: [], index: 0 },
      ];
      const currentLocalState = [
        { title: "F", path: ["Toolbar"], index: 0 },
        {
          title: "R",
          url: "http://r.com",
          path: ["Toolbar", "F"],
          index: 0,
        },
        createTombstone({
          title: "R",
          url: "http://r.com",
          path: [],
          index: 0,
        }),
      ];
      const currentRemoteState = [
        { title: "F", path: ["Toolbar"], index: 0 },
        { title: "R", url: "http://r.com", path: [], index: 0 },
      ];

      const result = calcSyncChanges(
        oldRemoteState,
        currentLocalState,
        currentRemoteState,
      );
      report("scenario 6: root to folder", result);

      expect(result.localChanges.insertions, "local insertions").to.be.empty;
      expect(result.localChanges.deletions, "local deletions").to.be.empty;
      expect(
        result.remoteChanges.deletions,
        "remote deletions",
      ).to.have.lengthOf(1);
      expect(
        result.remoteChanges.insertions,
        "remote insertions",
      ).to.have.lengthOf(1);
      expect(
        result.remoteChanges.insertions[0].path,
        "R lands in F",
      ).to.include("F");

      // And the other direction: root to folder with NO tombstone recorded, while
      // the remote explicitly deleted the bookmark at its old location. The silent
      // local move is the intentional change; the deleted baseline location must
      // not come back.
      const reverse = calcSyncChanges(
        oldRemoteState,
        [
          { title: "F", path: ["Toolbar"], index: 0 },
          {
            title: "R",
            url: "http://r.com",
            path: ["Toolbar"],
            index: 1,
          },
        ],
        [
          { title: "F", path: ["Toolbar"], index: 0 },
          createTombstone({
            title: "R",
            url: "http://r.com",
            path: [],
            index: 0,
          }),
        ],
      );
      report("scenario 6b: silent move vs remote delete", reverse);
      expect(reverse.localChanges.insertions, "reverse local insertions").to.be
        .empty;
      expect(reverse.localChanges.deletions, "reverse local deletions").to.be
        .empty;
      // R survives at the location local moved it to, and only there.
      expect(
        active(reverse.newState).filter((b) => b.title === "R"),
        "R appears exactly once, in Toolbar",
      ).to.have.lengthOf(1);
      expect(
        active(reverse.newState).find((b) => b.title === "R").path,
        "R sits in Toolbar",
      ).to.deep.equal(["Toolbar"]);
    });
  });

  // ============================================
  // DEGENERATE INPUTS
  // ============================================

  describe("Degenerate inputs", () => {
    it("Scenario 7: empty and null states do not throw and change nothing", () => {
      const emptyResult = calcSyncChanges([], [], []);
      report("scenario 7: all three states empty", emptyResult);
      expect(emptyResult.newState, "newState").to.be.empty;
      expect(emptyResult.localChanges.insertions).to.be.empty;
      expect(emptyResult.localChanges.deletions).to.be.empty;
      expect(emptyResult.remoteChanges.insertions).to.be.empty;
      expect(emptyResult.remoteChanges.deletions).to.be.empty;

      const nullResult = calcSyncChanges(null, null, null);
      report("scenario 7b: all three states null", nullResult);
      expect(nullResult.newState, "newState").to.be.empty;
      expect(nullResult.localChanges.insertions).to.be.empty;
      expect(nullResult.remoteChanges.deletions).to.be.empty;

      // A state holding only tombstones must stay inert: nothing gets inserted
      // from it and nothing of it is treated as an active bookmark.
      const onlyTombstones = [
        createTombstone({
          title: "G",
          url: "http://g.com",
          path: ["Toolbar"],
          index: 0,
        }),
      ];
      const tombResult = calcSyncChanges([], onlyTombstones, []);
      report("scenario 7c: local holds only tombstones", tombResult);
      expect(tombResult.remoteChanges.insertions, "remote insertions").to.be
        .empty;
      expect(tombResult.localChanges.deletions, "local deletions").to.be.empty;
    });
  });

  // ============================================
  // CONVERGENCE
  // ============================================

  describe("Convergence - a move settles in one sync", () => {
    it("Scenario 8: each move scenario reaches a fixed point after one sync", () => {
      const folders = () => [
        { title: "F1", path: ["Toolbar"], index: 0 },
        { title: "F2", path: ["Toolbar"], index: 1 },
      ];

      // 8a: plain move with a recorded tombstone.
      expectConverges(
        "8a move with tombstone",
        [
          ...folders(),
          {
            title: "X",
            url: "http://x.com",
            path: ["Toolbar", "F1"],
            index: 0,
          },
        ],
        [
          ...folders(),
          {
            title: "X",
            url: "http://x.com",
            path: ["Toolbar", "F2"],
            index: 0,
          },
          createTombstone({
            title: "X",
            url: "http://x.com",
            path: ["Toolbar", "F1"],
            index: 0,
          }),
        ],
        [
          ...folders(),
          {
            title: "X",
            url: "http://x.com",
            path: ["Toolbar", "F1"],
            index: 0,
          },
        ],
      );

      // 8b: the same move with no tombstone at all.
      expectConverges(
        "8b move without tombstone",
        [
          ...folders(),
          {
            title: "X",
            url: "http://x.com",
            path: ["Toolbar", "F1"],
            index: 0,
          },
        ],
        [
          ...folders(),
          {
            title: "X",
            url: "http://x.com",
            path: ["Toolbar", "F2"],
            index: 0,
          },
        ],
        [
          ...folders(),
          {
            title: "X",
            url: "http://x.com",
            path: ["Toolbar", "F1"],
            index: 0,
          },
        ],
      );

      // 8c: a whole folder moved, children untombstoned.
      expectConverges(
        "8c folder move",
        [
          ...folders(),
          {
            title: "X",
            url: "http://x.com",
            path: ["Toolbar", "F1"],
            index: 0,
          },
        ],
        [
          // F2 is alone in the toolbar now: position 0, as the sync reads it
          { title: "F2", path: ["Toolbar"], index: 0 },
          { title: "F1", path: ["Toolbar", "F2"], index: 0 },
          {
            title: "X",
            url: "http://x.com",
            path: ["Toolbar", "F2", "F1"],
            index: 0,
          },
          createTombstone({
            title: "F1",
            path: ["Toolbar"],
            index: 0,
          }),
        ],
        [
          ...folders(),
          {
            title: "X",
            url: "http://x.com",
            path: ["Toolbar", "F1"],
            index: 0,
          },
        ],
      );

      // 8d: a pure reorder.
      expectConverges(
        "8d pure reorder",
        [
          {
            title: "X",
            url: "http://x.com",
            path: ["Toolbar"],
            index: 0,
          },
          {
            title: "Y",
            url: "http://y.com",
            path: ["Toolbar"],
            index: 1,
          },
          {
            title: "Z",
            url: "http://z.com",
            path: ["Toolbar"],
            index: 2,
          },
        ],
        [
          {
            title: "Y",
            url: "http://y.com",
            path: ["Toolbar"],
            index: 0,
          },
          {
            title: "Z",
            url: "http://z.com",
            path: ["Toolbar"],
            index: 1,
          },
          {
            title: "X",
            url: "http://x.com",
            path: ["Toolbar"],
            index: 2,
          },
        ],
        [
          {
            title: "X",
            url: "http://x.com",
            path: ["Toolbar"],
            index: 0,
          },
          {
            title: "Y",
            url: "http://y.com",
            path: ["Toolbar"],
            index: 1,
          },
          {
            title: "Z",
            url: "http://z.com",
            path: ["Toolbar"],
            index: 2,
          },
        ],
      );
    });
  });

  // ============================================
  // REMOTE MOVED WITHOUT TOMBSTONE (stale machine)
  // ============================================

  describe("Remote moved without a tombstone - stale machine syncs", () => {
    // A machine that has not synced for a while still has X at its old place.
    // Meanwhile another machine moved X, and the tombstone for the old place is
    // gone (cleared via "Clear Tombstones", or the move was never recorded).
    // This is the mirror of sync-order Scenario 2 (local moved, no tombstone).
    const folders = () => [
      { title: "P", path: ["Toolbar"], index: 0 },
      { title: "Q", path: ["Toolbar"], index: 1 },
    ];
    const x = (folder) => ({
      title: "X",
      url: "http://x.com",
      path: ["Toolbar", folder],
      index: 0,
    });

    it("Scenario 9: stale machine follows the move instead of pushing a duplicate", () => {
      const oldRemoteState = [...folders(), x("P")];
      const currentLocalState = [...folders(), x("P")];
      const currentRemoteState = [...folders(), x("Q")];

      const result = calcSyncChanges(
        oldRemoteState,
        currentLocalState,
        currentRemoteState,
      );
      report("scenario 9: remote moved, no tombstone", result);

      expect(
        result.remoteChanges.insertions,
        "nothing pushed back to remote",
      ).to.be.empty;
      expect(result.remoteChanges.deletions, "remote deletions").to.be.empty;
      expect(
        result.localChanges.insertions.map((b) => b.path),
        "X inserted locally at Q",
      ).to.deep.equal([["Toolbar", "Q"]]);
      expect(
        result.localChanges.deletions.map((b) => b.path),
        "X removed locally from P",
      ).to.deep.equal([["Toolbar", "P"]]);
      expect(
        active(result.newState).filter((b) => b.title === "X"),
        "exactly one X",
      ).to.have.lengthOf(1);
    });

    it("Scenario 10: remote deleted one of two copies without tombstone - deletion propagates", () => {
      // Mirror of Scenario 2: the long-standing duplicate lives at P and Q,
      // remote dropped the P copy without a tombstone. Local must drop it too
      // rather than push it back.
      const oldRemoteState = [...folders(), x("P"), x("Q")];
      const currentLocalState = [...folders(), x("P"), x("Q")];
      const currentRemoteState = [...folders(), x("Q")];

      const result = calcSyncChanges(
        oldRemoteState,
        currentLocalState,
        currentRemoteState,
      );
      report("scenario 10: remote dropped duplicate, no tombstone", result);

      expect(
        result.remoteChanges.insertions,
        "the P copy is not pushed back",
      ).to.be.empty;
      expect(
        result.localChanges.deletions.map((b) => b.path),
        "local drops the P copy",
      ).to.deep.equal([["Toolbar", "P"]]);
    });

    it("Scenario 11: remote lost the entry entirely (no copy elsewhere) - local keeps it", () => {
      // Without a copy under another path there is no move to follow: local
      // stays authoritative and re-pushes the entry (unchanged behavior).
      const oldRemoteState = [...folders(), x("P")];
      const currentLocalState = [...folders(), x("P")];
      const currentRemoteState = [...folders()];

      const result = calcSyncChanges(
        oldRemoteState,
        currentLocalState,
        currentRemoteState,
      );
      report("scenario 11: remote lost entry", result);

      expect(result.localChanges.deletions, "local deletions").to.be.empty;
      expect(
        result.remoteChanges.insertions.map((b) => b.path),
        "X re-pushed at P",
      ).to.deep.equal([["Toolbar", "P"]]);
    });
  });

  // Local helper: does `path` contain every segment of `needle`?
  function arraysInclude(target, needle) {
    return (target || []).includes(needle);
  }
});
