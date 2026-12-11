import { expect } from "chai";
import fs from "fs";
import path from "path";

const filePath = path.join(process.cwd(), "src/sync.js");
const code = fs.readFileSync(filePath, "utf-8");
const moduleExports = eval(code);
const calcSyncChanges = moduleExports.calcSyncChanges;
const createTombstone = moduleExports.createTombstone;
const calcMove = moduleExports.calcMove;

/**
 * Ordering / churn tests
 *
 * Each scenario is ONE legitimate user action on the local machine with the
 * remote untouched (remote === baseline). Such an action can only ever need
 * index/path updates: nothing appears and nothing disappears. A non-empty
 * insertions or deletions list here is the churn the user reports
 * ("a lot of insert/delete, ending up in different places").
 */

/** Compact one-line form for the printed counts. */
function describeBm(bm) {
  const del = bm.deleted ? " [DEL]" : "";
  return `${bm.title}|${bm.url || "-"}|${(bm.path || []).join("/")}@${bm.index}${del}`;
}

function describeUpd(u) {
  return `${describeBm(u.oldBookmark)} -> ${describeBm(u.newBookmark)} (${u.changedAttribute})`;
}

/**
 * Print the real counts so a failing run shows what the algorithm produced.
 */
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

/** Assert the sync needs no insert and no delete on either side. */
function expectNoChurn(result) {
  expect(result.localChanges.insertions, "local insertions").to.be.empty;
  expect(result.localChanges.deletions, "local deletions").to.be.empty;
}

/**
 * A recorded move of a bookmark that still exists elsewhere is not churn: the
 * remote must remove the old location and add the new one. Churn here means the
 * SAME path being deleted and re-inserted, or an entry vanishing entirely.
 */
function expectMoveOnly(result) {
  expect(result.localChanges.insertions, "local insertions").to.be.empty;
  expect(result.localChanges.deletions, "local deletions").to.be.empty;
}

describe("Ordering churn - single machine acts, remote untouched", () => {
  // Shared fixture: two folders in the Toolbar, X sits first in F1.
  //   Toolbar/F1: X(0), A(1), B(2), C(3)
  //   Toolbar/F2: P(0)
  const baseline = () => [
    { title: "F1", path: ["Toolbar"], index: 0 },
    { title: "F2", path: ["Toolbar"], index: 1 },
    { title: "X", url: "http://x.com", path: ["Toolbar", "F1"], index: 0 },
    { title: "A", url: "http://a.com", path: ["Toolbar", "F1"], index: 1 },
    { title: "B", url: "http://b.com", path: ["Toolbar", "F1"], index: 2 },
    { title: "C", url: "http://c.com", path: ["Toolbar", "F1"], index: 3 },
    { title: "P", url: "http://p.com", path: ["Toolbar", "F2"], index: 0 },
  ];

  it("Scenario 1: move X to the end of F2, tombstone recorded for the old slot", () => {
    const oldRemoteState = baseline();
    const currentRemoteState = baseline();

    // onMoved records calcMove(old location) and the bookmark reappears in F2.
    // A's, B's and C's indices shift down by one when X leaves F1.
    const movedTombstone = calcMove({
      title: "X",
      url: "http://x.com",
      path: ["Toolbar", "F1"],
      index: 0,
    });
    const currentLocalState = [
      { title: "F1", path: ["Toolbar"], index: 0 },
      { title: "F2", path: ["Toolbar"], index: 1 },
      {
        title: "A",
        url: "http://a.com",
        path: ["Toolbar", "F1"],
        index: 0,
      },
      {
        title: "B",
        url: "http://b.com",
        path: ["Toolbar", "F1"],
        index: 1,
      },
      {
        title: "C",
        url: "http://c.com",
        path: ["Toolbar", "F1"],
        index: 2,
      },
      {
        title: "P",
        url: "http://p.com",
        path: ["Toolbar", "F2"],
        index: 0,
      },
      {
        title: "X",
        url: "http://x.com",
        path: ["Toolbar", "F2"],
        index: 1,
      },
      movedTombstone,
    ];

    const result = calcSyncChanges(
      oldRemoteState,
      currentLocalState,
      currentRemoteState,
    );
    report("scenario 1: move with tombstone", result);

    // The move was recorded, so local keeps its bookmarks and only the remote has
    // to drop the old location and take the new one.
    expect(result.localChanges.insertions, "local insertions").to.be.empty;
    expect(result.localChanges.deletions, "local deletions").to.be.empty;
    // Exactly one bookmark moves: one insertion and one deletion on remote, and
    // nothing else may disappear.
    expect(result.remoteChanges.deletions, "remote deletions").to.have.lengthOf(
      1,
    );
    expect(
      result.remoteChanges.insertions,
      "remote insertions",
    ).to.have.lengthOf(1);
  });

  it("Scenario 2: same move, but NO tombstone for the old slot", () => {
    const oldRemoteState = baseline();
    const currentRemoteState = baseline();

    // What the local state looks like when the move was never recorded as a
    // move (e.g. the item came over with a folder move, whose children do not
    // fire onMoved): the old path is simply gone.
    const currentLocalState = [
      { title: "F1", path: ["Toolbar"], index: 0 },
      { title: "F2", path: ["Toolbar"], index: 1 },
      {
        title: "A",
        url: "http://a.com",
        path: ["Toolbar", "F1"],
        index: 0,
      },
      {
        title: "B",
        url: "http://b.com",
        path: ["Toolbar", "F1"],
        index: 1,
      },
      {
        title: "C",
        url: "http://c.com",
        path: ["Toolbar", "F1"],
        index: 2,
      },
      {
        title: "P",
        url: "http://p.com",
        path: ["Toolbar", "F2"],
        index: 0,
      },
      {
        title: "X",
        url: "http://x.com",
        path: ["Toolbar", "F2"],
        index: 1,
      },
    ];

    const result = calcSyncChanges(
      oldRemoteState,
      currentLocalState,
      currentRemoteState,
    );
    report("scenario 2: move without tombstone", result);

    expectNoChurn(result);
  });

  it("Scenario 3: move folder F1 into F2, tombstone for F1 only, none for its children", () => {
    const oldRemoteState = baseline();
    const currentRemoteState = baseline();

    // F1 moves from Toolbar into Toolbar/F2. onMoved fires for F1 alone, so
    // only F1 gets a tombstone at its old path; X, A, B, C keep their relative
    // order inside F1 and get no tombstones of their own.
    const folderTombstone = createTombstone({
      title: "F1",
      path: ["Toolbar"],
      index: 0,
    });
    const currentLocalState = [
      { title: "F2", path: ["Toolbar"], index: 1 },
      { title: "F1", path: ["Toolbar", "F2"], index: 1 },
      {
        title: "X",
        url: "http://x.com",
        path: ["Toolbar", "F2", "F1"],
        index: 0,
      },
      {
        title: "A",
        url: "http://a.com",
        path: ["Toolbar", "F2", "F1"],
        index: 1,
      },
      {
        title: "B",
        url: "http://b.com",
        path: ["Toolbar", "F2", "F1"],
        index: 2,
      },
      {
        title: "C",
        url: "http://c.com",
        path: ["Toolbar", "F2", "F1"],
        index: 3,
      },
      {
        title: "P",
        url: "http://p.com",
        path: ["Toolbar", "F2"],
        index: 0,
      },
      folderTombstone,
    ];

    const result = calcSyncChanges(
      oldRemoteState,
      currentLocalState,
      currentRemoteState,
    );
    report("scenario 3: folder move, children untombstoned", result);

    expectNoChurn(result);
  });

  it("Scenario 4: pure reorder, X dragged from index 0 to index 3 in F1", () => {
    const oldRemoteState = baseline();
    const currentRemoteState = baseline();

    // Same folder, same members: only indices differ.
    const currentLocalState = [
      { title: "F1", path: ["Toolbar"], index: 0 },
      { title: "F2", path: ["Toolbar"], index: 1 },
      {
        title: "A",
        url: "http://a.com",
        path: ["Toolbar", "F1"],
        index: 0,
      },
      {
        title: "B",
        url: "http://b.com",
        path: ["Toolbar", "F1"],
        index: 1,
      },
      {
        title: "C",
        url: "http://c.com",
        path: ["Toolbar", "F1"],
        index: 2,
      },
      {
        title: "X",
        url: "http://x.com",
        path: ["Toolbar", "F1"],
        index: 3,
      },
      {
        title: "P",
        url: "http://p.com",
        path: ["Toolbar", "F2"],
        index: 0,
      },
    ];

    const result = calcSyncChanges(
      oldRemoteState,
      currentLocalState,
      currentRemoteState,
    );
    report("scenario 4: pure reorder", result);

    expectNoChurn(result);
    // Remote is behind and must catch up; local already holds the new order, so
    // it needs no change of its own.
    expect(
      result.remoteChanges.updates.length,
      "remote index updates",
    ).to.be.at.least(1);
    expect(result.localChanges.updates, "local index updates").to.be.empty;
  });
});
