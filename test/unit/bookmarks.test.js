import { expect } from "chai";
import sinon from "sinon";
import { loadModule } from "../setup.js";
import { fakeBookmarks, separator } from "../fake-bookmarks.js";

// Load sync.js first to provide arraysEqual as a global
const syncMod = loadModule("src/sync.js");
global.arraysEqual = syncMod.arraysEqual;
global.ROOT_FOLDER_NAMES = syncMod.ROOT_FOLDER_NAMES;
global.syncTitle = syncMod.syncTitle;
global.rootFolderId = syncMod.rootFolderId;
global.rootFolderIndex = syncMod.rootFolderIndex;
global.bookmarkKey = syncMod.bookmarkKey;
global.byKey = syncMod.byKey;
global.folderKey = syncMod.folderKey;
global.isFolder = syncMod.isFolder;
global.movedKeys = syncMod.movedKeys;
global.placeFreeKey = syncMod.placeFreeKey;

const mod = loadModule("src/bookmarks.js");
const {
  rootNameMap,
  retrieveLocalBookmarks,
  getLocalBookmarksSnapshot,
  loadIdMap,
  recordBookmarkEvent,
  folderIdAt,
  bookmarkIdsAt,
  ensureFolder,
  takeOwnEvent,
  ownBookmarks,
  buildIdMap,
  entriesRemovedBy,
  updateIdMap,
  pairMoves,
  modifyLocalBookmarks,
  arrangeFolders,
} = mod;

describe("Bookmarks Module", () => {
  beforeEach(() => {
    sinon.resetBehavior();
    browser.bookmarks.get.reset();
    browser.bookmarks.getTree.reset();
    browser.bookmarks.getChildren.reset();
    browser.bookmarks.create.reset();
    browser.bookmarks.remove.reset();
    browser.bookmarks.move.reset();

    // Default resolves
    browser.bookmarks.create.resolves({ id: "new1" });
    browser.bookmarks.remove.resolves();
    browser.bookmarks.move.resolves();
    // A node, with its parent, in whatever tree the test serves
    const find = (nodes, id, parentId) => {
      for (const n of nodes || []) {
        if (n.id === id) return { ...n, parentId };
        const inside = find(n.children, id, n.id);
        if (inside) return inside;
      }
      return null;
    };
    browser.bookmarks.getChildren.callsFake(async (id) => {
      const folder = find(await browser.bookmarks.getTree(), id);
      return ((folder && folder.children) || []).map((c) => ({ ...c, parentId: id }));
    });
    browser.bookmarks.get.callsFake(async (id) => {
      const node = find(await browser.bookmarks.getTree(), id);
      if (!node) throw new Error("Bookmark not found");
      return [node];
    });
  });

  afterEach(() => {
    sinon.restore();
  });

  // ============================================
  // retrieveLocalBookmarks
  // ============================================

  describe("retrieveLocalBookmarks()", () => {
    it("flattens bookmark tree with paths", async () => {
      const tree = [
        {
          title: "Bookmarks Toolbar",
          index: 0,
          children: [
            { title: "Google", url: "http://google.com", index: 0 },
            {
              title: "News",
              index: 1,
              children: [{ title: "BBC", url: "http://bbc.com", index: 0 }],
            },
          ],
        },
      ];

      const result = retrieveLocalBookmarks(tree);

      expect(result).to.have.lengthOf(4); // Toolbar, Google, News, BBC
      const bbc = result.find((b) => b.title === "BBC");
      expect(bbc.path).to.deep.equal(["Bookmarks Toolbar", "News"]);
      expect(bbc.url).to.equal("http://bbc.com");
    });

    it("handles root node with empty title", async () => {
      const tree = [
        {
          title: "",
          index: 0,
          children: [{ title: "X", url: "http://x.com", index: 0 }],
        },
      ];

      const result = retrieveLocalBookmarks(tree);
      const x = result.find((b) => b.title === "X");
      expect(x.path).to.deep.equal([]); // root empty title = path stays empty
    });

    it("leaves out separators, folders without a name and second copies, and counts positions without them", async () => {
      const separator = (index) => ({ title: "", url: "data:", type: "separator", index });
      const tree = [
        {
          title: "Bookmarks Toolbar",
          index: 0,
          children: [
            separator(0),
            { title: "A", url: "http://a.com", index: 1 },
            { title: "", index: 2, children: [{ title: "Hidden", url: "http://h.com", index: 0 }] },
            separator(3),
            { title: "A", url: "http://a.com", index: 4 },
            { title: "B", url: "http://b.com", index: 5 },
          ],
        },
      ];

      const result = retrieveLocalBookmarks(tree);

      expect(result.slice(1).map((b) => [b.title, b.index])).to.deep.equal([
        ["A", 0],
        ["B", 1],
      ]);
    });

    it("reads what is inside a second folder of the same name as if it were in the first", async () => {
      const tree = [
        {
          title: "Bookmarks Toolbar",
          index: 0,
          children: [
            { title: "F", index: 0, children: [{ title: "A", url: "http://a.com", index: 0 }] },
            {
              title: "F",
              index: 1,
              children: [
                { title: "A", url: "http://a.com", index: 0 },
                { title: "B", url: "http://b.com", index: 1 },
              ],
            },
          ],
        },
      ];

      const result = retrieveLocalBookmarks(tree);

      expect(result.slice(1).map((b) => `${b.path.join("/")}/${b.title}@${b.index}`)).to.deep.equal([
        "Bookmarks Toolbar/F@0",
        "Bookmarks Toolbar/F/A@0",
        "Bookmarks Toolbar/F/B@1",
      ]);
    });
  });

  // ============================================
  // Lookups in the id map
  // ============================================

  describe("id map lookups", () => {
    const TB = "Bookmarks Toolbar";
    // Toolbar (in German) > [News > [X], Sport (a bookmark), X, X, (no name) > [Inner > [X]]]
    const tree = () => [
      {
        id: "root",
        title: "",
        children: [
          {
            id: "toolbar_____",
            title: "Lesezeichen-Symbolleiste",
            parentId: "root",
            children: [
              { id: "news", title: "News", children: [{ id: "x1", title: "X", url: "http://x.com" }] },
              { id: "sport", title: "Sport", url: "http://sport.example" },
              { id: "x2", title: "X", url: "http://x.com" },
              { id: "x3", title: "X", url: "http://x.com" },
              {
                id: "untitled",
                title: "",
                children: [{ id: "inner", title: "Inner", children: [{ id: "x4", title: "X", url: "http://x.com" }] }],
              },
            ],
          },
        ],
      },
    ];

    beforeEach(async () => {
      browser.bookmarks.getTree.resolves(tree());
      let n = 0;
      browser.bookmarks.create.callsFake(async (props) => ({ id: `new${++n}`, ...props }));
      await loadIdMap();
    });

    it("finds the tree root, folders by path, and nothing else", () => {
      expect(folderIdAt([])).to.equal("root");
      expect(folderIdAt([TB]), "root folders by their English name").to.equal("toolbar_____");
      expect(folderIdAt([TB, "News"])).to.equal("news");
      expect(folderIdAt(["Nonexistent"])).to.be.null;
      expect(folderIdAt([TB, "Sport"]), "a bookmark").to.be.null;
      expect(folderIdAt([TB, "", "Inner"]), "in a folder without a name").to.be.null;
    });

    it("of two folders with the same name, takes the first", async () => {
      browser.bookmarks.getTree.resolves([
        {
          id: "root",
          title: "",
          children: [
            {
              id: "toolbar_____",
              title: TB,
              children: [
                { id: "f1", title: "F", children: [] },
                { id: "f2", title: "F", children: [] },
              ],
            },
          ],
        },
      ]);
      await loadIdMap();
      expect(folderIdAt([TB, "F"])).to.equal("f1");
    });

    it("finds every copy of a bookmark at its path, and only there", () => {
      expect(bookmarkIdsAt("http://x.com", "X", [TB])).to.deep.equal(["x2", "x3"]);
      expect(bookmarkIdsAt("http://x.com", "X", [TB, "News"])).to.deep.equal(["x1"]);
      expect(bookmarkIdsAt("http://x.com", "Y", [TB]), "another title").to.be.empty;
      expect(bookmarkIdsAt("", "News", [TB]), "folders are not bookmarks").to.be.empty;
      expect(bookmarkIdsAt("http://x.com", "X", [TB, "Inner"]), "in a folder without a name").to.be.empty;
    });

    it("creates missing folders once and finds them afterwards, without waiting for events", async () => {
      const b = await ensureFolder([TB, "A", "B"]);
      const again = await ensureFolder([TB, "A", "B"]);
      await ensureFolder([TB, "A", "C"]);

      expect(again).to.equal(b);
      const created = browser.bookmarks.create.getCalls().map((c) => c.args[0]);
      expect(created).to.deep.equal([
        { parentId: "toolbar_____", title: "A" },
        { parentId: "new1", title: "B" },
        { parentId: "new1", title: "C" },
      ]);
    });

    it("uses an existing folder, and refuses one outside the root folders", async () => {
      expect(await ensureFolder([TB, "News"])).to.equal("news");
      let error = null;
      await ensureFolder(["Elsewhere", "F"]).catch((e) => (error = e));

      expect(error && error.message).to.include("not a top-level bookmark folder");
      expect(browser.bookmarks.create.called).to.be.false;
    });

    it("follows the sync's own changes: a removed folder is gone with its contents, a moved bookmark is at its new place", async () => {
      // Looked up once before, so that the changes below update what was built
      expect(bookmarkIdsAt("http://x.com", "X", [TB])).to.deep.equal(["x2", "x3"]);

      await ownBookmarks.move("x2", { parentId: "news" });
      await ownBookmarks.remove("x1");

      expect(bookmarkIdsAt("http://x.com", "X", [TB, "News"])).to.deep.equal(["x2"]);
      expect(bookmarkIdsAt("http://x.com", "X", [TB])).to.deep.equal(["x3"]);

      await ownBookmarks.remove("news");

      expect(folderIdAt([TB, "News"])).to.be.null;
      expect(bookmarkIdsAt("http://x.com", "X", [TB, "News"])).to.be.empty;
    });

    it("keeps what the user changed before Firefox answered the sync's change", async () => {
      const inBetween = (call, ...events) =>
        browser.bookmarks[call].callsFake(async () => {
          for (const [type, id, info] of events) recordBookmarkEvent(type, id, info);
        });
      inBetween(
        "move",
        ["moved", "x2", { parentId: "news", oldParentId: "toolbar_____", index: 0 }],
        ["moved", "x2", { parentId: "toolbar_____", oldParentId: "news", index: 0 }],
      );
      inBetween("update", ["changed", "x3", { title: "Theirs" }], ["changed", "x3", { title: "Mine" }]);

      await ownBookmarks.move("x2", { parentId: "news" });
      await ownBookmarks.rename("x3", "Theirs");

      expect(bookmarkIdsAt("http://x.com", "X", [TB])).to.deep.equal(["x2"]);
      expect(bookmarkIdsAt("http://x.com", "Mine", [TB])).to.deep.equal(["x3"]);
    });

    it("follows the user's changes: renamed, new and removed bookmarks and folders", () => {
      // Looked up once before, so that the changes below update what was built
      expect(folderIdAt([TB, "News"])).to.equal("news");

      recordBookmarkEvent("changed", "x2", { title: "Y" });
      recordBookmarkEvent("changed", "news", { title: "Press" });
      recordBookmarkEvent("created", "n1", { parentId: "news", index: 1, title: "N", url: "http://n.com" });

      expect(bookmarkIdsAt("http://x.com", "Y", [TB])).to.deep.equal(["x2"]);
      expect(bookmarkIdsAt("http://x.com", "X", [TB])).to.deep.equal(["x3"]);
      expect(folderIdAt([TB, "News"])).to.be.null;
      expect(folderIdAt([TB, "Press"])).to.equal("news");
      expect(bookmarkIdsAt("http://x.com", "X", [TB, "Press"]), "the path of what is inside").to.deep.equal(["x1"]);
      expect(bookmarkIdsAt("http://n.com", "N", [TB, "Press"])).to.deep.equal(["n1"]);

      recordBookmarkEvent("removed", "news", { parentId: "toolbar_____", index: 0, node: { id: "news", title: "Press" } });

      expect(folderIdAt([TB, "Press"])).to.be.null;
      expect(bookmarkIdsAt("http://x.com", "X", [TB, "Press"])).to.be.empty;
      expect(bookmarkIdsAt("http://n.com", "N", [TB, "Press"])).to.be.empty;
    });

    it("a batch of insertions reads the bookmarks once and creates each folder once", async () => {
      browser.bookmarks.getTree.resetHistory();
      // The stand-ins for these two read the tree themselves
      browser.bookmarks.getChildren.resolves([]);
      browser.bookmarks.get.resolves([{ id: "root" }]);
      const insertions = [];
      for (let i = 0; i < 10; i++) {
        const folder = i % 2 ? "Odd" : "Even";
        insertions.push({ title: `B${i}`, url: `http://b${i}.com`, path: [TB, "New", folder], index: i });
      }

      const failures = await modifyLocalBookmarks([], insertions);

      expect(failures).to.be.empty;
      expect(browser.bookmarks.getTree.calledOnce).to.be.true;
      const folders = browser.bookmarks.create.getCalls().filter((c) => !c.args[0].url);
      expect(folders.map((c) => c.args[0].title)).to.deep.equal(["New", "Even", "Odd"]);
      expect(browser.bookmarks.create.callCount).to.equal(13);
    });
  });

  // ============================================
  // modifyLocalBookmarks
  // ============================================

  describe("modifyLocalBookmarks()", () => {
    /** Serve root > Toolbar > `children`. */
    const toolbar = (...children) =>
      browser.bookmarks.getTree.resolves([
        { id: "root", title: "", children: [{ id: "toolbar", title: "Toolbar", children }] },
      ]);

    beforeEach(() => {
      toolbar();
      browser.bookmarks.getChildren.resolves([]);
    });

    it("deletes bookmarks before folders (content first)", async () => {
      const deleteOrder = [];
      toolbar({ id: "f1", title: "F", children: [{ id: "bm1", title: "X", url: "http://x.com" }] });
      browser.bookmarks.remove.callsFake(async (id) => {
        deleteOrder.push(id === "f1" ? "folder" : "bookmark");
      });

      const deletions = [
        { title: "F", path: ["Toolbar"], index: 0 }, // folder
        { title: "X", url: "http://x.com", path: ["Toolbar", "F"], index: 0 }, // bookmark
      ];

      await modifyLocalBookmarks(deletions, []);

      expect(deleteOrder).to.deep.equal(["bookmark", "folder"]);
    });

    it("does not delete a bookmark the user just moved elsewhere: its event has not arrived yet", async () => {
      toolbar(
        { id: "f1", title: "F1", children: [{ id: "x", title: "X", url: "http://x.com" }] },
        { id: "f2", title: "F2", children: [] },
      );
      // Firefox has it in F2 already; the id map still has it in F1
      browser.bookmarks.get.withArgs("x").resolves([{ id: "x", title: "X", url: "http://x.com", parentId: "f2" }]);
      const done = { deletions: [], insertions: [] };

      const failures = await modifyLocalBookmarks(
        [{ title: "X", url: "http://x.com", path: ["Toolbar", "F1"], index: 0 }],
        [],
        { done },
      );

      expect(browser.bookmarks.remove.called, "left where the user put it").to.be.false;
      expect(failures).to.be.empty;
      expect(done.deletions, "not recorded as made").to.be.empty;
    });

    it("does not delete a bookmark the user just renamed or gave another url: its event has not arrived yet", async () => {
      for (const now of [{ title: "X now" }, { url: "http://x.com/now" }]) {
        browser.bookmarks.remove.resetHistory();
        toolbar({ id: "bm1", title: "X", url: "http://x.com" });
        // Firefox already has it changed; the id map does not
        browser.bookmarks.get.resolves([
          { id: "bm1", parentId: "toolbar", title: "X", url: "http://x.com", ...now },
        ]);

        const done = { deletions: [], insertions: [] };
        const failures = await modifyLocalBookmarks(
          [{ title: "X", url: "http://x.com", path: ["Toolbar"], index: 0 }],
          [],
          { done },
        );

        expect(browser.bookmarks.remove.called, JSON.stringify(now)).to.be.false;
        expect(failures).to.be.empty;
        expect(done.deletions, "not made").to.be.empty;
      }
    });

    it("moving a bookmark leaves a copy the user just moved elsewhere", async () => {
      toolbar(
        {
          id: "f1",
          title: "F1",
          children: [
            { id: "x1", title: "X", url: "http://x.com" },
            { id: "x2", title: "X", url: "http://x.com" },
          ],
        },
        { id: "f2", title: "F2", children: [] },
        { id: "f3", title: "F3", children: [] },
      );
      browser.bookmarks.get.withArgs("x2").resolves([{ id: "x2", title: "X", url: "http://x.com", parentId: "f3" }]);

      const failures = await modifyLocalBookmarks(
        [{ title: "X", url: "http://x.com", path: ["Toolbar", "F1"], index: 0 }],
        [{ title: "X", url: "http://x.com", path: ["Toolbar", "F2"], index: 0 }],
      );

      expect(failures).to.be.empty;
      expect(browser.bookmarks.move.calledWithMatch("x1", { parentId: "f2" })).to.be.true;
      expect(browser.bookmarks.remove.called, "left where the user put it").to.be.false;
    });

    it("removing copies leaves one the user moves meanwhile where the user put it", async () => {
      const X = { title: "X", url: "http://x.com" };
      for (const insertions of [[], [{ ...X, path: ["Toolbar", "F2"], index: 0 }]]) {
        browser.bookmarks.remove.resetHistory();
        toolbar(
          { id: "f1", title: "F1", children: ["x1", "x2", "x3"].map((id) => ({ id, ...X })) },
          { id: "f2", title: "F2", children: [] },
          { id: "f3", title: "F3", children: [] },
        );
        // While the sync removes a copy, the user moves x3 to F3; its event
        // arrives before the sync gets to x3
        browser.bookmarks.get.withArgs("x3").resolves([{ id: "x3", ...X, parentId: "f3" }]);
        browser.bookmarks.remove.callsFake(async () => {
          recordBookmarkEvent("moved", "x3", { parentId: "f3", oldParentId: "f1", index: 0, oldIndex: 2 });
        });

        await modifyLocalBookmarks([{ ...X, path: ["Toolbar", "F1"], index: 0 }], insertions);

        const removed = browser.bookmarks.remove.args.map(([id]) => id);
        expect(removed, insertions.length ? "move" : "deletion").to.not.include("x3");
      }
    });

    it("a bookmark the user just removed is no failure", async () => {
      toolbar({ id: "x", title: "X", url: "http://x.com" });
      browser.bookmarks.get.withArgs("x").rejects(new Error("Bookmark not found"));

      const failures = await modifyLocalBookmarks([{ title: "X", url: "http://x.com", path: ["Toolbar"], index: 0 }], []);

      expect(failures).to.be.empty;
      expect(browser.bookmarks.remove.called).to.be.false;
    });

    it("inserts bookmarks at correct parent", async () => {
      browser.bookmarks.create.resolves({ id: "new1" });

      await modifyLocalBookmarks([], [{ title: "X", url: "http://x.com", path: ["Toolbar"], index: 0 }]);

      expect(browser.bookmarks.create.calledOnce).to.be.true;
      expect(browser.bookmarks.create.firstCall.args[0]).to.include({
        parentId: "toolbar",
        title: "X",
        url: "http://x.com",
      });
    });

    it("skips insert when bookmark already exists", async () => {
      toolbar({ id: "existing", title: "X", url: "http://x.com" });

      await modifyLocalBookmarks([], [{ title: "X", url: "http://x.com", path: ["Toolbar"], index: 0 }]);

      expect(browser.bookmarks.create.called).to.be.false;
    });

    it("inserts multiple bookmarks in correct index order", async () => {
      browser.bookmarks.getTree.resolves([
        {
          id: "root",
          title: "",
          children: [{ id: "toolbar", title: "Toolbar", children: [] }],
        },
      ]);
      browser.bookmarks.getChildren.resolves([]);
      browser.bookmarks.create.resolves({ id: "new1" });

      // Insertions are intentionally out of order by index
      const insertions = [
        { title: "C", url: "http://c.com", path: ["Toolbar"], index: 2 },
        { title: "A", url: "http://a.com", path: ["Toolbar"], index: 0 },
        { title: "B", url: "http://b.com", path: ["Toolbar"], index: 1 },
      ];

      await modifyLocalBookmarks([], insertions);

      // Ascending index order: A, B, C, each after the ones before it (the
      // folder holds nothing else, so each goes at the end)
      const calls = browser.bookmarks.create.getCalls();
      expect(calls.map((c) => c.args[0].title)).to.deep.equal(["A", "B", "C"]);
      expect(calls.every((c) => !("index" in c.args[0]))).to.be.true;
    });
  });

  // ============================================
  // arrangeFolders (on a tree that moves like Firefox)
  // ============================================

  describe("arrangeFolders()", () => {
    const TB = "Bookmarks Toolbar";
    const site = (title, index, path = [TB]) => ({ title, url: `https://${title}.ex/`, path, index });
    const sites = (...titles) => titles.map((title) => ({ title, url: `https://${title}.ex/` }));
    const target = (...titles) => titles.map((title, index) => site(title, index));
    const synced = (fake, ...path) => fake.titles(...path).filter((t) => t !== "—");
    // A small seeded random generator, so failures can be replayed
    const random = (seed) => () => ((seed = (seed * 16807) % 2147483647) / 2147483647);

    it("puts a folder into the merged order, also where single moves shift the others", async () => {
      const fake = fakeBookmarks({ toolbar_____: sites("A", "B", "C", "D") }).install(browser.bookmarks);

      const failures = await arrangeFolders(target("C", "B", "D", "A"));

      expect(failures).to.be.empty;
      expect(fake.titles(TB)).to.deep.equal(["C", "B", "D", "A"]);
    });

    it("sorted by name on one machine is sorted here too", async () => {
      const fake = fakeBookmarks({ toolbar_____: sites("dog", "bee", "ant", "cat") }).install(browser.bookmarks);

      await arrangeFolders(target("ant", "bee", "cat", "dog"));

      expect(fake.titles(TB)).to.deep.equal(["ant", "bee", "cat", "dog"]);
    });

    it("gets every order of six bookmarks right", async () => {
      const next = random(42);
      for (let run = 0; run < 60; run++) {
        const titles = ["a", "b", "c", "d", "e", "f"];
        const wanted = [...titles].sort(() => next() - 0.5);
        const fake = fakeBookmarks({ toolbar_____: sites(...titles) }).install(browser.bookmarks);

        await arrangeFolders(target(...wanted));

        expect(fake.titles(TB), `run ${run}`).to.deep.equal(wanted);
      }
    });

    it("leaves separators where they are and counts positions without them", async () => {
      const fake = fakeBookmarks({
        toolbar_____: [separator(), ...sites("A", "B"), separator(), ...sites("C")],
      }).install(browser.bookmarks);

      await arrangeFolders(target("C", "A", "B"));

      expect(synced(fake, TB)).to.deep.equal(["C", "A", "B"]);
      expect(fake.titles(TB).filter((t) => t === "—")).to.have.lengthOf(2);
    });

    it("does not touch a folder that is in order, or the root folders", async () => {
      fakeBookmarks({ toolbar_____: sites("A", "B") }).install(browser.bookmarks);
      browser.bookmarks.move.resetHistory();
      browser.bookmarks.getChildren.resetHistory();

      await arrangeFolders(
        [{ title: "Other Bookmarks", path: [], index: 0 }, ...target("A", "B")]
      );

      expect(browser.bookmarks.move.called).to.be.false;
      expect(browser.bookmarks.getChildren.called, "not even read one by one").to.be.false;
    });

    it("skips what is missing here and leaves what only this browser has where it is", async () => {
      const fake = fakeBookmarks({ toolbar_____: sites("X", "B", "C", "A") }).install(browser.bookmarks);

      await arrangeFolders(target("A", "Missing", "B", "C"));

      expect(fake.titles(TB)).to.deep.equal(["X", "A", "B", "C"]);
    });

    it("moves only what is out of order: one bookmark from the top to the end is one move", async () => {
      const titles = Array.from({ length: 21 }, (_, i) => `s${i}`);
      const fake = fakeBookmarks({ toolbar_____: sites(...titles) }).install(browser.bookmarks);
      browser.bookmarks.move.resetHistory();
      browser.bookmarks.getChildren.resetHistory();
      const wanted = [...titles.slice(1), titles[0]];

      await arrangeFolders(target(...wanted));

      expect(fake.titles(TB)).to.deep.equal(wanted);
      expect(browser.bookmarks.move.callCount).to.equal(1);
      expect(browser.bookmarks.getChildren.callCount, "the folder read once").to.equal(1);
    });

    it("stops once the user changed something, so that nothing undoes it", async () => {
      const fake = fakeBookmarks({ toolbar_____: sites("A", "B", "C", "D") }).install(browser.bookmarks);
      browser.bookmarks.move.resetHistory();
      let checks = 0;

      await arrangeFolders(target("D", "C", "B", "A"), () => ++checks > 1);

      expect(browser.bookmarks.move.callCount, "only the move before the change").to.equal(1);
      expect(fake.titles(TB)).to.deep.equal(["B", "C", "D", "A"]);
    });

    it("reports a refused move and still places the others", async () => {
      const fake = fakeBookmarks({ toolbar_____: sites("A", "B", "C") })
        .install(browser.bookmarks)
        .refuse("move", (id) => id === fake.idAt(TB, "B"));

      const failures = await arrangeFolders(target("C", "B", "A"));

      expect(failures).to.have.lengthOf(1);
      expect(failures[0]).to.include({ action: "reorder", title: "B", error: "refused" });
      expect(fake.titles(TB), "B stays, A goes after C").to.deep.equal(["B", "C", "A"]);
    });
  });

  describe("modifyLocalBookmarks() and arrangeFolders() together", () => {
    const TB = "Bookmarks Toolbar";
    const site = (title, index, path = [TB]) => ({ title, url: `https://${title}.ex/`, path, index });
    const folder = (title, index, path = [TB]) => ({ title, path, index });
    const apply = async (deletions, insertions, merged) => {
      const failures = await modifyLocalBookmarks(deletions, insertions);
      return [...failures, ...(await arrangeFolders(merged))];
    };

    it("a renamed folder stays at its place, with its contents in order", async () => {
      const fake = fakeBookmarks({
        toolbar_____: [
          { title: "a", url: "https://a.ex/" },
          { title: "F", children: [{ title: "x", url: "https://x.ex/" }, { title: "y", url: "https://y.ex/" }] },
          { title: "b", url: "https://b.ex/" },
        ],
      }).install(browser.bookmarks);
      const G = [TB, "G"];

      const failures = await apply(
        [folder("F", 1), site("x", 0, [TB, "F"]), site("y", 1, [TB, "F"])],
        [folder("G", 1), site("x", 0, G), site("y", 1, G)],
        [site("a", 0), folder("G", 1), site("x", 0, G), site("y", 1, G), site("b", 2)],
      );

      expect(failures).to.be.empty;
      expect(fake.titles(TB)).to.deep.equal(["a", "G", "b"]);
      expect(fake.titles(TB, "G")).to.deep.equal(["x", "y"]);
    });

    it("a renamed bookmark is renamed, not deleted and added: it keeps its tags", async () => {
      const fake = fakeBookmarks({
        toolbar_____: [
          { title: "a", url: "https://a.ex/" },
          { title: "x", url: "https://x.ex/" },
          { title: "x2", url: "https://x.ex/" },
          { title: "F", children: [] },
        ],
      }).install(browser.bookmarks);
      const ids = [fake.idAt(TB, "x"), fake.idAt(TB, "x2")];
      const named = (title, index, path) => ({ ...site("x", index, path), title });
      browser.bookmarks.create.resetHistory();
      browser.bookmarks.remove.resetHistory();

      const failures = await apply(
        [named("x", 1), named("x2", 2)],
        [named("y", 1), named("", 0, [TB, "F"])],
        [site("a", 0), named("y", 1), folder("F", 2), named("", 0, [TB, "F"])],
      );

      expect(failures).to.be.empty;
      expect(fake.titles(TB)).to.deep.equal(["a", "y", "F"]);
      expect([fake.idAt(TB, "y"), fake.idAt(TB, "F", "")], "the same bookmarks").to.deep.equal(ids);
      expect(browser.bookmarks.create.called).to.be.false;
      expect(browser.bookmarks.remove.called).to.be.false;
      expect(bookmarkIdsAt("https://x.ex/", "y", [TB]), "in the id map").to.deep.equal([ids[0]]);
      expect(takeOwnEvent("changed", ids[0], { title: "mine" }), "the user's").to.be.false;
      expect(takeOwnEvent("changed", ids[0], { title: "y" })).to.be.true;
    });

    describe("a folder renamed or moved on another machine", () => {
      const bm = (title) => ({ title, url: `https://${title}.ex/` });
      let fake;
      let ids;
      let done;
      // F holds x, a separator, the folder S with y, a folder without a name with u, and z
      beforeEach(() => {
        fake = fakeBookmarks({
          toolbar_____: [
            bm("a"),
            {
              title: "F",
              children: [
                bm("x"),
                separator(),
                { title: "S", children: [bm("y"), separator()] },
                { title: "", children: [bm("u")] },
                bm("z"),
              ],
            },
            { title: "Other", children: [bm("o")] },
          ],
        }).install(browser.bookmarks);
        ids = { F: fake.idAt(TB, "F"), S: fake.idAt(TB, "F", "S"), y: fake.idAt(TB, "F", "S", "y") };
        done = { deletions: [], insertions: [] };
        for (const op of ["create", "remove", "move", "update"]) browser.bookmarks[op].resetHistory();
      });
      /** What was here, or what is wanted: F as `path` with what it holds. */
      const contents = (path, index, { without = [], s = "S" } = {}) =>
        [
          folder(path.at(-1), index, path.slice(0, -1)),
          site("x", 0, path),
          folder(s, 1, path),
          site("y", 0, [...path, s]),
          site("z", 2, path),
        ].filter((entry) => !without.includes(entry.title));
      const others = [site("a", 0), folder("Other", 2), site("o", 0, [TB, "Other"])];
      const applyDone = async (deletions, insertions, merged) => [
        ...(await modifyLocalBookmarks(deletions, insertions, { done })),
        ...(await arrangeFolders(merged)),
      ];
      const calls = () =>
        ["create", "remove", "move", "update"].map((op) => browser.bookmarks[op].callCount);

      it("renamed: one change, with its separators and what is not synced", async () => {
        const before = contents([TB, "F"], 1);
        const after = contents([TB, "G"], 1);

        expect(await applyDone(before, after, [...others, ...after])).to.be.empty;

        expect(fake.titles(TB)).to.deep.equal(["a", "G", "Other"]);
        expect(fake.titles(TB, "G")).to.deep.equal(["x", "—", "S", "", "z"]);
        expect(fake.idAt(TB, "G")).to.equal(ids.F);
        expect(calls(), "create, remove, move, update").to.deep.equal([0, 0, 0, 1]);
        expect(done.deletions).to.have.deep.members(before);
        expect(done.insertions).to.have.deep.members(after);
      });

      it("moved into a new folder and renamed, with a folder in it renamed too", async () => {
        const N = [TB, "N"];
        const before = contents([TB, "F"], 1);
        const after = contents([...N, "G"], 0, { s: "T" });
        const wanted = [folder("N", 1), ...after];

        expect(await applyDone(before, wanted, [...others, ...wanted])).to.be.empty;

        // F itself differs (S in it has another name), so what is in it moves
        // on its own; S moves as a whole
        expect(fake.titles(...N, "G")).to.deep.equal(["x", "T", "z"]);
        expect(fake.titles(...N, "G", "T")).to.deep.equal(["y", "—"]);
        expect(fake.idAt(...N, "G", "T")).to.equal(ids.S);
        expect(fake.titles(TB, "F"), "kept: it holds what is not synced").to.deep.equal(["—", ""]);
      });

      it("moved to another folder with everything in it", async () => {
        const after = contents([TB, "Other", "F"], 1);

        expect(await applyDone(contents([TB, "F"], 1), after, [...others, ...after])).to.be.empty;

        expect(fake.titles(TB, "Other")).to.deep.equal(["o", "F"]);
        expect(fake.idAt(TB, "Other", "F")).to.equal(ids.F);
        expect(fake.idAt(TB, "Other", "F", "S", "y")).to.equal(ids.y);
        expect(calls(), "create, remove, move, update").to.deep.equal([0, 0, 1, 0]);
      });

      it("renamed after one was deleted in it, one moved out and one added", async () => {
        const G = [TB, "G"];
        const after = [
          ...contents(G, 1, { without: ["x", "z"] }),
          site("z", 1, [TB, "Other"]),
          site("new", 5, G),
        ];

        expect(await applyDone(contents([TB, "F"], 1), after, [...others, ...after])).to.be.empty;

        expect(fake.titles(...G)).to.deep.equal(["—", "S", "", "new"]);
        expect(fake.titles(TB, "Other")).to.deep.equal(["o", "z"]);
        expect(fake.idAt(...G)).to.equal(ids.F);
        expect(done.deletions).to.have.deep.members(contents([TB, "F"], 1));
        expect(done.insertions).to.have.deep.members(after);
      });

      it("renamed, after another folder that moved into it", async () => {
        const G = [TB, "G"];
        const other = [folder("Other", 2), site("o", 0, [TB, "Other"])];
        const after = [...contents(G, 1), folder("Other", 3, G), site("o", 0, [...G, "Other"])];
        const before = [...other, ...contents([TB, "F"], 1)];
        const otherId = fake.idAt(TB, "Other");

        expect(await applyDone(before, after, [site("a", 0), ...after])).to.be.empty;

        expect(fake.titles(...G)).to.deep.equal(["x", "—", "S", "", "z", "Other"]);
        expect(fake.idAt(...G)).to.equal(ids.F);
        expect(fake.idAt(...G, "Other")).to.equal(otherId);
        expect(calls(), "create, remove, move, update").to.deep.equal([0, 0, 1, 1]);
        expect(done.deletions).to.have.deep.members(before);
        expect(done.insertions).to.have.deep.members(after);
      });

      it("does not take a folder for another that lacks something in it", async () => {
        // z went into a new folder, the rest into another one
        const after = [...contents([TB, "G"], 1, { without: ["z"] }), folder("H", 3), site("z", 0, [TB, "H"])];

        await applyDone(contents([TB, "F"], 1), after, [...others, ...after]);

        expect(fake.titles(TB, "G")).to.deep.equal(["x", "S"]);
        expect(fake.titles(TB, "H")).to.deep.equal(["z"]);
        expect(fake.idAt(TB, "G")).to.not.equal(ids.F);
      });

      it("with a folder in it, whatever the order the changes come in", async () => {
        const after = contents([TB, "G"], 1);

        await applyDone(contents([TB, "F"], 1).reverse(), after.reverse(), [...others, ...after]);

        expect(fake.titles(TB)).to.deep.equal(["a", "G", "Other"]);
        expect(fake.idAt(TB, "G")).to.equal(ids.F);
      });

      it("two folders merged into a new one: one becomes it, the other's contents follow", async () => {
        const after = [...contents([TB, "G"], 1), site("o", 3, [TB, "G"])];
        const before = [...contents([TB, "F"], 1), folder("Other", 2), site("o", 0, [TB, "Other"])];

        expect(await applyDone(before, after, [site("a", 0), ...after])).to.be.empty;

        expect(fake.titles(TB)).to.deep.equal(["a", "G"]);
        expect(fake.titles(TB, "G")).to.deep.equal(["x", "—", "S", "", "z", "o"]);
        expect(done.deletions).to.have.deep.members(before);
      });

      it("of two folders with the same name neither keeps a bookmark both have", async () => {
        const second = fake.add("toolbar_____", { title: "F", children: [bm("x")] });
        const after = contents([TB, "G"], 1);

        await applyDone(contents([TB, "F"], 1), after, [...others, ...after]);

        expect(fake.titles(TB, "G")).to.include.members(["x", "S", "z"]);
        expect(await browser.bookmarks.getChildren(second), "x is not left behind").to.be.empty;
      });

      it("does not take an empty folder for a new one: nothing tells they are the same", async () => {
        const id = fake.add("toolbar_____", { title: "Empty", children: [separator()] });

        await applyDone([folder("Empty", 3)], [folder("New", 3)], [...others, folder("New", 3)]);

        expect(fake.idAt(TB, "New")).to.not.equal(id);
        expect(fake.idAt(TB, "Empty")).to.equal(null);
      });

      it("moves what is in it when Firefox refuses to change the folder", async () => {
        fake.refuse("update", () => true);
        const after = contents([TB, "G"], 1);

        expect(await applyDone(contents([TB, "F"], 1), after, [...others, ...after])).to.be.empty;

        expect(fake.titles(TB, "G")).to.deep.equal(["x", "S", "z"]);
        expect(fake.titles(TB, "G", "S")).to.deep.equal(["y", "—"]);
      });

      it("is not left half changed when Firefox refuses to move it", async () => {
        fake.refuse("move", (id) => id === ids.F);
        const after = contents([TB, "Other", "G"], 1);

        expect(await applyDone(contents([TB, "F"], 1), after, [...others, ...after])).to.be.empty;

        expect(fake.titles(TB), "no G next to Other").to.not.include("G");
        expect(fake.titles(TB, "Other", "G")).to.include.members(["x", "S", "z"]);
      });

      it("a bookmark Firefox refuses to move out of it is tried and reported once", async () => {
        fake.refuse("move", (id) => id === fake.idAt(TB, "F", "z"));
        const after = [...contents([TB, "G"], 1, { without: ["z"] }), site("z", 1, [TB, "Other"])];

        const failures = await modifyLocalBookmarks(contents([TB, "F"], 1), after, { done });

        expect(failures.map((failure) => failure.title)).to.deep.equal(["z"]);
        expect(fake.titles(TB, "F")).to.include("z");
      });

      it("the new folders it went into count as made when the sync stops there", async () => {
        const after = [folder("N", 1), folder("M", 0, [TB, "N"]), ...contents([TB, "N", "M", "G"], 0)];
        const stopped = () => fake.idAt(TB, "N") && fake.idAt(TB, "N", "M", "G") !== null;

        await modifyLocalBookmarks(contents([TB, "F"], 1), after, { done, interrupted: () => Boolean(stopped()) });

        expect(fake.titles(TB), "at its place").to.deep.equal(["a", "N", "Other"]);
        expect(fake.idAt(TB, "N", "M", "G")).to.equal(ids.F);
        expect(done.insertions).to.have.deep.members(after);
      });

      it("stops before the folder once the user changed something", async () => {
        const after = contents([TB, "G"], 1);

        await modifyLocalBookmarks(contents([TB, "F"], 1), after, { done, interrupted: () => true });

        expect(calls()).to.deep.equal([0, 0, 0, 0]);
        expect(done).to.deep.equal({ deletions: [], insertions: [] });
      });
    });

    it("a rename Firefox refuses is reported and not taken as made", async () => {
      const fake = fakeBookmarks({ toolbar_____: [{ title: "x", url: "https://x.ex/" }] })
        .refuse("update", () => true)
        .install(browser.bookmarks);
      const done = { deletions: [], insertions: [] };

      const failures = await modifyLocalBookmarks([site("x", 0)], [{ ...site("x", 0), title: "y" }], { done });

      expect(failures).to.have.lengthOf(1);
      expect(done).to.deep.equal({ deletions: [], insertions: [] });
      expect(fake.titles(TB)).to.deep.equal(["x"]);
    });

    it("reports the folders it removed or found gone as made, not one it kept", async () => {
      fakeBookmarks({
        toolbar_____: [
          { title: "Old", children: [{ title: "o", url: "https://o.ex/" }] },
          { title: "Busy", children: [{ title: "", children: [{ title: "n", url: "https://n.ex/" }] }] },
        ],
      }).install(browser.bookmarks);
      const done = { deletions: [], insertions: [] };

      await modifyLocalBookmarks([folder("Old", 0), site("o", 0, [TB, "Old"]), folder("Gone", 1), folder("Busy", 2)], [], {
        done,
      });

      expect(done.deletions.map((d) => d.title).sort()).to.deep.equal(["Gone", "Old", "o"]);
    });

    it("a new folder with contents lands at its place", async () => {
      const fake = fakeBookmarks({
        toolbar_____: [{ title: "a", url: "https://a.ex/" }, { title: "b", url: "https://b.ex/" }],
      }).install(browser.bookmarks);
      const F = [TB, "F"];

      await apply(
        [],
        [site("x", 0, F), folder("F", 1)],
        [site("a", 0), folder("F", 1), site("x", 0, F), site("b", 2)],
      );

      expect(fake.titles(TB)).to.deep.equal(["a", "F", "b"]);
    });

    it("moves out, a move in and an insertion in one folder end in the merged order", async () => {
      const fake = fakeBookmarks({
        toolbar_____: [
          ...["A", "B", "C", "D", "E"].map((t) => ({ title: t, url: `https://${t}.ex/` })),
          { title: "Other", children: [{ title: "P", url: "https://P.ex/" }] },
        ],
      }).install(browser.bookmarks);
      const other = [TB, "Other"];

      await apply(
        [site("A", 0), site("P", 0, other)],
        [site("A", 0, other), site("P", 0), site("X", 2)],
        [site("P", 0), site("B", 1), site("X", 2), site("C", 3), site("D", 4), site("E", 5), folder("Other", 6), site("A", 0, other)],
      );

      expect(fake.titles(TB)).to.deep.equal(["P", "B", "X", "C", "D", "E", "Other"]);
      expect(fake.titles(TB, "Other")).to.deep.equal(["A"]);
    });

    it("a bookmark Firefox does not let move out keeps its deleted folder, and the move is reported", async () => {
      const fake = fakeBookmarks({
        toolbar_____: [{ title: "Old", children: [{ title: "o", url: "https://o.ex/" }] }, { title: "New", children: [] }],
      }).install(browser.bookmarks);
      // Refused once: a second try would get through
      let refused = false;
      fake.refuse("move", (id) => !refused && id === fake.idAt(TB, "Old", "o") && (refused = true));
      const done = { deletions: [], insertions: [] };

      const failures = await modifyLocalBookmarks(
        [folder("Old", 0), site("o", 0, [TB, "Old"])],
        [site("o", 0, [TB, "New"])],
        { done },
      );

      expect(failures.map((f) => [f.action, f.title])).to.deep.equal([["move", "o"]]);
      expect(fake.titles(TB, "Old")).to.deep.equal(["o"]);
      expect(done.deletions, "neither the folder nor the move made").to.be.empty;
    });

    it("keeps a deleted folder that still holds bookmarks the sync does not see", async () => {
      const fake = fakeBookmarks({
        toolbar_____: [
          {
            title: "Work",
            children: [
              { title: "w", url: "https://w.ex/" },
              { title: "", children: [{ title: "private", url: "https://p.ex/" }] },
            ],
          },
        ],
      }).install(browser.bookmarks);

      const failures = await apply([folder("Work", 0), site("w", 0, [TB, "Work"])], [], []);

      expect(failures).to.be.empty;
      expect(fake.titles(TB)).to.deep.equal(["Work"]);
      expect(fake.titles(TB, "Work"), "w deleted, the folder without a name kept").to.deep.equal([""]);
      expect(fake.titles(TB, "Work", "")).to.deep.equal(["private"]);
    });

    it("keeps a deleted folder that something was put into meanwhile, and deletes an emptied one", async () => {
      const fake = fakeBookmarks({
        toolbar_____: [
          { title: "Old", children: [{ title: "o", url: "https://o.ex/" }, separator()] },
          { title: "Busy", children: [{ title: "z", url: "https://z.ex/" }] },
        ],
      }).install(browser.bookmarks);

      // z is not among the deletions: it went into Busy after the sync read
      await apply([folder("Old", 0), site("o", 0, [TB, "Old"]), folder("Busy", 1)], [], []);

      expect(fake.titles(TB)).to.deep.equal(["Busy"]);
      expect(fake.titles(TB, "Busy")).to.deep.equal(["z"]);
    });

    it("keeps a deleted folder the user drops a bookmark into while the sync removes it", async () => {
      const fake = fakeBookmarks({
        toolbar_____: [
          { title: "Old", children: [{ title: "o", url: "https://o.ex/" }, separator(), { title: "", children: [] }] },
          { title: "Z", url: "https://Z.ex/" },
        ],
      }).install(browser.bookmarks);
      const old = fake.idAt(TB, "Old");
      const sep = fake.idAt(TB, "Old", "");
      // After the check that Old holds no bookmarks: the user drops Z into it
      browser.bookmarks.remove.callsFake(async (id) => {
        if (id === sep) await fake.api.move(fake.idAt(TB, "Z"), { parentId: old });
        return fake.api.remove(id);
      });

      const failures = await apply([folder("Old", 0), site("o", 0, [TB, "Old"])], [], [site("Z", 0)]);

      expect(fake.titles(TB)).to.deep.equal(["Old"]);
      expect(fake.titles(TB, "Old"), "separator and empty folder gone, Z kept").to.deep.equal(["Z"]);
      expect(failures.map((f) => [f.action, f.title])).to.deep.equal([["delete", "Old"]]);
    });

    it("stops applying changes once the user changed something", async () => {
      const fake = fakeBookmarks({
        toolbar_____: [{ title: "X", url: "https://X.ex/" }, { title: "Y", url: "https://Y.ex/" }],
      }).install(browser.bookmarks);
      let userChanged = false;
      browser.bookmarks.remove.callsFake(async (id) => {
        await fake.api.remove(id);
        userChanged = true; // the user drags something right after
      });

      const failures = await modifyLocalBookmarks([site("X", 0), site("Y", 1)], [site("Z", 0)], {
        interrupted: () => userChanged,
      });

      expect(failures).to.be.empty;
      expect(fake.titles(TB), "Y kept, Z not added").to.deep.equal(["Y"]);
    });

    it("stops adding bookmarks once the user changed something", async () => {
      const fake = fakeBookmarks({ toolbar_____: [] }).install(browser.bookmarks);
      let userChanged = false;
      browser.bookmarks.create.callsFake(async (props) => {
        const node = await fake.api.create(props);
        userChanged = true;
        return node;
      });

      await modifyLocalBookmarks([], [site("A", 0), site("B", 1)], { interrupted: () => userChanged });

      expect(fake.titles(TB)).to.deep.equal(["A"]);
    });

    it("makes a folder before what it holds, so that a stop after the first step has recorded it", async () => {
      const fake = fakeBookmarks({ toolbar_____: [{ title: "A", url: "https://A.ex/" }] }).install(browser.bookmarks);
      let userChanged = false;
      browser.bookmarks.create.callsFake(async (props) => {
        const node = await fake.api.create(props);
        userChanged = true;
        return node;
      });
      const done = { deletions: [], insertions: [] };

      await modifyLocalBookmarks([], [site("n", 0, [TB, "News"]), folder("News", 1)], {
        done,
        interrupted: () => userChanged,
      });

      expect(fake.titles(TB)).to.deep.equal(["A", "News"]);
      expect(done.insertions).to.deep.equal([folder("News", 1)]);
      // The fake sends no events: take the one Firefox would send
      expect(takeOwnEvent("created", fake.idAt(TB, "News"), {})).to.be.true;
    });

    it("deleting a bookmark removes all its copies in the folder", async () => {
      const fake = fakeBookmarks({
        toolbar_____: [
          { title: "X", url: "https://X.ex/" },
          { title: "a", url: "https://a.ex/" },
          { title: "X", url: "https://X.ex/" },
        ],
      }).install(browser.bookmarks);

      await apply([site("X", 0)], [], [site("a", 0)]);

      expect(fake.titles(TB)).to.deep.equal(["a"]);
    });

    it("moving a bookmark moves one copy and removes the others, so its old folder can go", async () => {
      const fake = fakeBookmarks({
        toolbar_____: [
          { title: "Old", children: [{ title: "X", url: "https://X.ex/" }, { title: "X", url: "https://X.ex/" }] },
          { title: "New", children: [] },
        ],
      }).install(browser.bookmarks);

      const failures = await modifyLocalBookmarks(
        [site("X", 0, [TB, "Old"]), folder("Old", 0)],
        [site("X", 0, [TB, "New"])],
      );

      expect(failures).to.be.empty;
      expect(fake.titles(TB)).to.deep.equal(["New"]);
      expect(fake.titles(TB, "New")).to.deep.equal(["X"]);
      expect(browser.bookmarks.create.called, "moved, not created").to.be.false;
    });
  });

  // ============================================
  // Moves: delete + insert of the same bookmark
  // ============================================

  describe("pairMoves()", () => {
    const x = (folder) => ({ title: "X", url: "http://x.com", path: ["Toolbar", folder], index: 0 });

    it("pairs same title and url at another path", () => {
      const result = pairMoves([x("Inbox")], [x("Dev")]);
      expect(result.moves).to.have.lengthOf(1);
      expect(result.moves[0].from.path).to.deep.equal(["Toolbar", "Inbox"]);
      expect(result.moves[0].to.path).to.deep.equal(["Toolbar", "Dev"]);
      expect(result.deletions).to.be.empty;
      expect(result.insertions).to.be.empty;
    });

    it("pairs each deletion at most once", () => {
      const result = pairMoves([x("A"), x("B")], [x("Dev")]);
      expect(result.moves).to.have.lengthOf(1);
      expect(result.deletions).to.have.lengthOf(1);
    });

    it("does not pair a different url or a folder", () => {
      const otherUrl = { ...x("Dev"), url: "http://other.com" };
      const folder = (parent) => ({ title: "F", path: ["Toolbar", parent], index: 0 });
      const result = pairMoves([x("Inbox"), folder("A")], [otherUrl, folder("B")]);
      expect(result.moves).to.be.empty;
      expect(result.deletions).to.have.lengthOf(2);
      expect(result.insertions).to.have.lengthOf(2);
    });

    it("pairs the same title first, then the same folder, then any with the url", () => {
      const t = (title, folder) => ({ ...x(folder), title });
      const { moves, deletions, insertions } = pairMoves(
        [t("one", "A"), t("two", "A"), t("three", "B")],
        [t("new", "C"), t("one renamed", "A"), t("two", "D")],
      );
      expect(moves.map(({ from, to }) => `${from.title} -> ${to.title}`)).to.deep.equal([
        "two -> two",
        "one -> one renamed",
        "three -> new",
      ]);
      expect([...deletions, ...insertions]).to.be.empty;
    });
  });

  describe("modifyLocalBookmarks() moves", () => {
    // root > Toolbar > [ Inbox > [X], Dev > [D] ]
    const nodes = {
      root: { id: "root", title: "" },
      toolbar: { id: "toolbar", title: "Toolbar", parentId: "root" },
      inbox: { id: "inbox", title: "Inbox", parentId: "toolbar", index: 0 },
      dev: { id: "dev", title: "Dev", parentId: "toolbar", index: 1 },
      d: { id: "d", title: "D", url: "http://d.com", parentId: "dev", index: 0 },
      x: { id: "x", title: "X", url: "http://x.com", parentId: "inbox", index: 0 },
    };
    const x = (folder, index = 0) => ({ title: "X", url: "http://x.com", path: ["Toolbar", folder], index });
    let calls;
    // The bookmarks as the changes so far left them
    let live;
    const childrenOf = (parentId) =>
      Object.values(live)
        .filter((n) => n.parentId === parentId)
        .sort((a, b) => a.index - b.index);
    const place = (node, parentId, index) => {
      for (const sibling of childrenOf(node.parentId)) {
        if (sibling.index > node.index) sibling.index--;
      }
      const siblings = childrenOf(parentId).filter((n) => n !== node);
      const at = index === undefined ? siblings.length : index;
      for (const sibling of siblings) {
        if (sibling.index >= at) sibling.index++;
      }
      node.parentId = parentId;
      node.index = at;
    };

    beforeEach(() => {
      calls = [];
      live = JSON.parse(JSON.stringify(nodes));
      const tree = (node) => ({ ...node, children: node.url ? undefined : childrenOf(node.id).map(tree) });
      browser.bookmarks.getTree.callsFake(async () => [tree({ id: "root", title: "" })]);
      browser.bookmarks.getChildren.callsFake(async (id) => childrenOf(id).map((n) => ({ ...n })));
      browser.bookmarks.move.callsFake(async (id, dest) => {
        calls.push(["move", id, dest]);
        place(live[id], dest.parentId || live[id].parentId, dest.index);
      });
      browser.bookmarks.remove.callsFake(async (id) => calls.push(["remove", id]));
      browser.bookmarks.create.callsFake(async (props) => {
        calls.push(["create", props.title]);
        const node = { id: `new-${props.title}`, title: props.title, url: props.url };
        live[node.id] = node;
        place(node, props.parentId, props.index);
        return node;
      });
    });

    it("applies a move as bookmarks.move, not remove + create", async () => {
      await modifyLocalBookmarks([x("Inbox")], [x("Dev", 0)]);

      expect(calls).to.deep.equal([["move", "x", { parentId: "dev", index: 0 }]]);
    });

    it("moves a bookmark out of a folder that is deleted, then deletes the folder", async () => {
      const inboxFolder = { title: "Inbox", path: ["Toolbar"], index: 0 };

      await modifyLocalBookmarks([inboxFolder, x("Inbox")], [x("Dev", 0)]);

      expect(calls).to.deep.equal([
        ["move", "x", { parentId: "dev", index: 0 }],
        ["remove", "inbox"],
      ]);
    });

    it("reports a move as made: the bookmark left its old place for the new one", async () => {
      const done = { deletions: [], insertions: [] };

      await modifyLocalBookmarks([x("Inbox")], [x("Dev", 0)], { done });

      expect(done).to.deep.equal({ deletions: [x("Inbox")], insertions: [x("Dev", 0)] });
    });

    it("leaves a move a stop came before out of what was made", async () => {
      const done = { deletions: [], insertions: [] };

      await modifyLocalBookmarks([x("Inbox")], [x("Dev", 0)], { done, interrupted: () => true });

      expect(calls).to.be.empty;
      expect(done).to.deep.equal({ deletions: [], insertions: [] });
    });

    it("reports a deletion of what is gone already as made", async () => {
      const done = { deletions: [], insertions: [] };
      const gone = { title: "G", url: "http://g.com", path: ["Toolbar", "Inbox"], index: 1 };

      await modifyLocalBookmarks([gone], [], { done });

      expect(done.deletions).to.deep.equal([gone]);
    });

    it("creates the bookmark when the original cannot be found", async () => {
      delete live.x;

      await modifyLocalBookmarks([x("Inbox")], [x("Dev", 0)]);

      expect(calls.map((c) => c[0])).to.deep.equal(["create"]);
    });

    it("places moves and insertions in target index order", async () => {
      const a = { title: "A", url: "http://a.com", path: ["Toolbar", "Dev"], index: 0 };

      await modifyLocalBookmarks([x("Inbox")], [x("Dev", 1), a]);

      expect(calls).to.deep.equal([
        ["create", "A"],
        ["move", "x", { parentId: "dev", index: 1 }],
      ]);
      expect(childrenOf("dev").map((n) => n.title)).to.deep.equal(["A", "X", "D"]);
    });

    it("counts positions without separators, which stay where they are", async () => {
      // Dev: separator, D, separator. The sync sees only D.
      live.s1 = { id: "s1", title: "", url: "data:", type: "separator", parentId: "dev", index: 0 };
      live.d.index = 1;
      live.s2 = { id: "s2", title: "", url: "data:", type: "separator", parentId: "dev", index: 2 };
      const a = { title: "A", url: "http://a.com", path: ["Toolbar", "Dev"], index: 2 };

      await modifyLocalBookmarks([x("Inbox")], [x("Dev", 0), a]);

      const order = childrenOf("dev").map((n) => n.title || "—");
      expect(order, "X before D, A at the end").to.deep.equal(["—", "X", "D", "—", "A"]);
    });

    it("leaves a bookmark that is at its position already, separators around it included", async () => {
      live.s1 = { id: "s1", title: "", url: "data:", type: "separator", parentId: "inbox", index: 1 };
      live.y = { id: "y", title: "Y", url: "http://y.com", parentId: "inbox", index: 2 };
      const inbox = (title, index) => ({ title, url: `http://${title.toLowerCase()}.com`, path: ["Toolbar", "Inbox"], index });

      const failures = await arrangeFolders([inbox("X", 0), inbox("Y", 1)]);

      expect(failures).to.be.empty;
      expect(calls, "both at their sync positions already").to.be.empty;
    });
  });

  // ============================================
  // A refused change does not stop the others
  // ============================================

  describe("failures", () => {
    const tree = [
      {
        id: "root",
        title: "",
        children: [{ id: "toolbar", title: "Toolbar", children: [] }],
      },
    ];
    const site = (title, index) => ({
      title,
      url: `http://${title.toLowerCase()}.com`,
      path: ["Toolbar"],
      index,
    });

    beforeEach(() => {
      browser.bookmarks.getTree.resolves(tree);
      browser.bookmarks.getChildren.resolves([]);
    });

    it("applies the remaining insertions after one is refused and reports it", async () => {
      browser.bookmarks.create.callsFake(async (props) => {
        if (props.title === "B") throw new Error("parentGuid must be a folder");
        return { id: `id-${props.title}` };
      });

      const failures = await modifyLocalBookmarks(
        [],
        [site("A", 0), site("B", 1), site("C", 2)],
      );

      const created = browser.bookmarks.create.getCalls().map((c) => c.args[0].title);
      expect(created).to.deep.equal(["A", "B", "C"]);
      expect(failures).to.deep.equal([
        {
          action: "add",
          title: "B",
          url: "http://b.com",
          path: ["Toolbar"],
          error: "parentGuid must be a folder",
        },
      ]);
    });

    /** Serve root > Toolbar > `children`. */
    const toolbar = (...children) =>
      browser.bookmarks.getTree.resolves([
        { id: "root", title: "", children: [{ id: "toolbar", title: "Toolbar", children }] },
      ]);

    it("reports a deletion Firefox refuses and goes on", async () => {
      toolbar({ id: "gone", title: "Gone", url: "http://gone.com" });
      browser.bookmarks.remove.rejects(new Error("refused"));

      const failures = await modifyLocalBookmarks([site("Gone", 0)], [site("A", 0)]);

      expect(failures).to.have.lengthOf(1);
      expect(failures[0]).to.include({ action: "delete", title: "Gone", error: "refused" });
      expect(browser.bookmarks.create.calledOnce, "A still added").to.be.true;
    });

    it("an insertion that is already there and a deletion that is already gone are not failures", async () => {
      toolbar({ id: "a", title: "A", url: "http://a.com" });

      const failures = await modifyLocalBookmarks([site("Gone", 0)], [site("A", 0)]);

      expect(failures).to.be.empty;
      expect(browser.bookmarks.create.called).to.be.false;
    });

  });

  // ============================================
  // Root folders by their fixed ids
  // ============================================

  describe("root folders", () => {
    // A German Firefox: the root folders have their fixed ids, translated titles
    const germanTree = () => [
      {
        id: "root________",
        title: "",
        children: [
          { id: "menu________", title: "Lesezeichen-Menü", index: 0, children: [] },
          {
            id: "toolbar_____",
            title: "Lesezeichen-Symbolleiste",
            index: 1,
            children: [
              { id: "dev", title: "Dev", index: 0, children: [] },
              { id: "x", title: "X", url: "http://x.com", index: 1 },
            ],
          },
          { id: "unfiled_____", title: "Weitere Lesezeichen", index: 2, children: [] },
          { id: "mobile______", title: "Mobile Lesezeichen", index: 3, children: [] },
        ],
      },
    ];
    const nodesById = (tree) => {
      const byId = {};
      const walk = (node, parentId) => {
        byId[node.id] = { ...node, parentId };
        (node.children || []).forEach((child) => walk(child, node.id));
      };
      walk(tree[0], undefined);
      return byId;
    };

    beforeEach(() => {
      const tree = germanTree();
      const byId = nodesById(tree);
      browser.bookmarks.getTree.resolves(tree);
      browser.bookmarks.getChildren.callsFake(async (id) => byId[id].children || []);
      browser.bookmarks.create.callsFake(async (props) => ({ id: `new-${props.title}`, ...props }));
    });

    it("finds a folder, not a bookmark with the same name next to it", async () => {
      browser.bookmarks.getTree.resolves([
        {
          id: "root",
          title: "",
          children: [
            {
              id: "toolbar",
              title: "Toolbar",
              children: [
                { id: "dev-bookmark", title: "Dev", url: "http://dev.example" },
                { id: "dev-folder", title: "Dev", children: [] },
              ],
            },
          ],
        },
      ]);

      await loadIdMap();

      expect(folderIdAt(["Toolbar", "Dev"])).to.equal("dev-folder");
    });

    it("reads the bookmarks with the English root folder names", async () => {
      const snapshot = await getLocalBookmarksSnapshot();

      expect(snapshot.find((b) => b.url === "http://x.com").path).to.deep.equal([
        "Bookmarks Toolbar",
      ]);
      expect(snapshot.filter((b) => b.path.length === 0 && b.title).map((b) => b.title)).to.deep.equal([
        "Bookmarks Menu",
        "Bookmarks Toolbar",
        "Other Bookmarks",
        "Mobile Bookmarks",
      ]);
    });

    it("knows which translated names to rename", async () => {
      expect(rootNameMap(await browser.bookmarks.getTree())).to.deep.equal({
        "Lesezeichen-Menü": "Bookmarks Menu",
        "Lesezeichen-Symbolleiste": "Bookmarks Toolbar",
        "Weitere Lesezeichen": "Other Bookmarks",
        "Mobile Lesezeichen": "Mobile Bookmarks",
      });

      const english = [
        {
          id: "root________",
          title: "",
          children: [{ id: "toolbar_____", title: "Bookmarks Toolbar", children: [] }],
        },
      ];
      expect(rootNameMap(english), "nothing to rename in English").to.deep.equal({});
    });

    it("finds and creates folders under the root folder with the English name", async () => {
      await loadIdMap();
      expect(folderIdAt(["Bookmarks Toolbar", "Dev"])).to.equal("dev");
      expect(folderIdAt(["Bookmarks Toolbar"])).to.equal("toolbar_____");
      expect(bookmarkIdsAt("http://x.com", "X", ["Bookmarks Toolbar"])).to.deep.equal(["x"]);

      await ensureFolder(["Bookmarks Toolbar", "Neu"]);
      expect(browser.bookmarks.create.firstCall.args[0]).to.deep.equal({
        parentId: "toolbar_____",
        title: "Neu",
      });
    });

    it("refuses a path under a root folder it does not know, instead of making one up", async () => {
      await loadIdMap();
      let error = null;
      try {
        await ensureFolder(["Barre personnelle", "Dev"]);
      } catch (e) {
        error = e;
      }

      expect(error).to.be.an("error");
      expect(error.message).to.include('"Barre personnelle" is not a top-level bookmark folder');
      expect(browser.bookmarks.create.called).to.be.false;
    });

    it("leaves root folders alone when applying changes, and reports unknown ones", async () => {
      const failures = await modifyLocalBookmarks(
        [{ title: "Other Bookmarks", path: [], index: 2 }],
        [
          { title: "Bookmarks Toolbar", path: [], index: 1 },
          { title: "Barre personnelle", path: [], index: 4 },
        ],
      );

      expect(browser.bookmarks.remove.called, "root not deleted").to.be.false;
      expect(browser.bookmarks.create.called, "nothing created at the top").to.be.false;
      expect(failures).to.have.lengthOf(1);
      expect(failures[0]).to.include({ action: "add", title: "Barre personnelle" });
    });

    it("renames translated root folders in stored states", () => {
      const rename = { "Lesezeichen-Symbolleiste": "Bookmarks Toolbar" };
      const state = [
        { title: "Lesezeichen-Symbolleiste", path: [], index: 1 },
        { title: "X", url: "http://x.com", path: ["Lesezeichen-Symbolleiste"], index: 0 },
        { title: "Y", url: "http://y.com", path: ["Lesezeichen-Symbolleiste", "Dev"], index: 0, deleted: true },
        { title: "Lesezeichen-Symbolleiste", path: ["Bookmarks Menu"], index: 0 },
      ];

      expect(syncMod.canonicalizeRootNames(state, rename)).to.deep.equal([
        { title: "Bookmarks Toolbar", path: [], index: 1 },
        { title: "X", url: "http://x.com", path: ["Bookmarks Toolbar"], index: 0 },
        { title: "Y", url: "http://y.com", path: ["Bookmarks Toolbar", "Dev"], index: 0, deleted: true },
        // A user folder with that name inside the menu is not a root folder
        { title: "Lesezeichen-Symbolleiste", path: ["Bookmarks Menu"], index: 0 },
      ]);
      expect(syncMod.canonicalizeRootNames(state, {}), "English: untouched").to.equal(state);
    });
  });

  // ============================================
  // Root folders: fixed positions, never changed
  // ============================================

  describe("root folder positions", () => {
    // Real Firefox numbers: the hidden tags folder takes position 2
    const tree = () => [
      {
        id: "root________",
        title: "",
        children: [
          { id: "menu________", title: "Bookmarks Menu", index: 0, children: [] },
          { id: "toolbar_____", title: "Bookmarks Toolbar", index: 1, children: [] },
          { id: "unfiled_____", title: "Other Bookmarks", index: 3, children: [] },
          { id: "mobile______", title: "Mobile Bookmarks", index: 4, children: [] },
        ],
      },
    ];

    it("reads root folders at fixed positions, whatever Firefox numbers them", async () => {
      const snapshot = retrieveLocalBookmarks(tree());

      expect(snapshot.filter((b) => b.path.length === 0 && b.title).map((b) => [b.title, b.index])).to.deep.equal([
        ["Bookmarks Menu", 0],
        ["Bookmarks Toolbar", 1],
        ["Other Bookmarks", 2],
        ["Mobile Bookmarks", 3],
      ]);
    });

    it("puts root folders at the same positions in stored states, and drops what cannot exist", () => {
      const stored = [
        { title: "", path: [], index: 0 },
        { title: "Other Bookmarks", path: [], index: 3 },
        { title: "Mobile Bookmarks", path: [], index: 4, deleted: true, url: "" },
        { title: "Other Bookmarks", path: ["Bookmarks Menu"], index: 7 },
        { title: "", path: ["Bookmarks Toolbar"], index: 2 },
        { title: "U", url: "http://u.com", path: [], index: 0 },
        { title: "V", url: "http://v.com", path: ["Bookmarks Toolbar", ""], index: 0 },
        { title: "", url: "http://untitled.com", path: ["Bookmarks Toolbar"], index: 5 },
        // A separator, as earlier versions wrote them
        { title: "", url: "data:", path: ["Bookmarks Toolbar"], index: 6 },
        { title: "", url: "data:", path: ["Bookmarks Toolbar"], index: 7, deleted: true },
      ];

      expect(syncMod.normalizeStoredState(stored, {})).to.deep.equal([
        { title: "", path: [], index: 0 },
        { title: "Other Bookmarks", path: [], index: 2 },
        { title: "Mobile Bookmarks", path: [], index: 3, deleted: true, url: "" },
        // A folder of that name inside the menu is a user folder
        { title: "Other Bookmarks", path: ["Bookmarks Menu"], index: 7 },
        // A bookmark without a title is synced like any other
        { title: "", url: "http://untitled.com", path: ["Bookmarks Toolbar"], index: 5 },
      ]);
      expect(syncMod.normalizeStoredState(null, {})).to.be.null;
    });

    it("never moves a root folder, even if a stored state has it elsewhere", async () => {
      fakeBookmarks().install(browser.bookmarks);
      browser.bookmarks.move.rejects(new Error("It's not possible to move Places root folders."));
      const other = { title: "Other Bookmarks", path: [], index: 3 };

      const failures = await arrangeFolders([other, { title: "Bookmarks Menu", path: [], index: 0 }]);

      expect(failures).to.be.empty;
      expect(browser.bookmarks.move.called).to.be.false;
    });
  });

  // ============================================
  // Folders without a name are not synced
  // ============================================

  describe("folders without a name", () => {
    // Toolbar > [ "" > [ U, Sub > [V] ], W ]
    const nodes = {
      root: { id: "root", title: "" },
      tb: { id: "tb", title: "Toolbar", parentId: "root" },
      untitled: { id: "untitled", title: "", parentId: "tb", index: 0 },
      u: { id: "u", title: "U", url: "http://u.com", parentId: "untitled", index: 0 },
      sub: { id: "sub", title: "Sub", parentId: "untitled", index: 1 },
      v: { id: "v", title: "V", url: "http://v.com", parentId: "sub", index: 0 },
      w: { id: "w", title: "W", url: "http://w.com", parentId: "tb", index: 1 },
    };
    const tree = () => [
      {
        ...nodes.root,
        children: [
          {
            ...nodes.tb,
            children: [
              { ...nodes.untitled, children: [{ ...nodes.u }, { ...nodes.sub, children: [{ ...nodes.v }] }] },
              { ...nodes.w },
            ],
          },
        ],
      },
    ];

    beforeEach(() => {
      browser.bookmarks.getTree.callsFake(async () => tree());
    });

    it("leaves them out of the snapshot with everything inside", async () => {
      const snapshot = retrieveLocalBookmarks(tree());

      expect(snapshot.map((b) => `${b.path.join("/")}/${b.title}`)).to.deep.equal([
        "/",
        "/Toolbar",
        "Toolbar/W",
      ]);
    });

    it("finds nothing inside them", async () => {
      await loadIdMap();

      expect(folderIdAt(["Toolbar", "Sub"])).to.be.null;
      expect(folderIdAt(["Toolbar"])).to.equal("tb");
      // Earlier versions saw U directly in the toolbar
      expect(bookmarkIdsAt("http://u.com", "U", ["Toolbar"])).to.be.empty;
      expect(bookmarkIdsAt("http://w.com", "W", ["Toolbar"])).to.deep.equal(["w"]);
    });
  });

  // ============================================
  // The sync's own changes
  // ============================================

  describe("the sync's own changes", () => {
    it("recognizes the event of each change it makes, once", async () => {
      browser.bookmarks.create.resolves({ id: "n1" });

      await ownBookmarks.create({ parentId: "tb", title: "X", url: "http://x.com" });
      await ownBookmarks.move("m", { index: 2 });
      await ownBookmarks.remove("f");

      // The url as Firefox reports it
      expect(takeOwnEvent("created", "n1", { parentId: "tb", title: "X", url: "http://x.com/" })).to.be.true;
      expect(takeOwnEvent("moved", "m", { parentId: "tb", index: 2 })).to.be.true;
      expect(takeOwnEvent("removed", "f", {})).to.be.true;
      expect(takeOwnEvent("moved", "m", { parentId: "tb", index: 3 }), "a second move is the user's").to.be.false;
    });

    it("does not take the user's changes for its own", async () => {
      await ownBookmarks.move("m", { index: 2 });
      await ownBookmarks.create({ parentId: "tb", title: "X", url: "http://x.com" });

      expect(takeOwnEvent("moved", "other", {})).to.be.false;
      expect(takeOwnEvent("removed", "m", {})).to.be.false;
      expect(takeOwnEvent("created", "n2", { parentId: "tb", title: "Y", url: "http://x.com" })).to.be.false;
      expect(takeOwnEvent("created", "n2", { parentId: "elsewhere", title: "X", url: "http://x.com" })).to.be.false;
    });

    it("expects no event for a change Firefox refused", async () => {
      browser.bookmarks.remove.rejects(new Error("refused"));

      try {
        await ownBookmarks.remove("r");
      } catch (e) {
        // expected
      }

      expect(takeOwnEvent("removed", "r", {})).to.be.false;
    });

    it("stops expecting an event that never came", async () => {
      const clock = sinon.useFakeTimers({ toFake: ["Date"] });
      try {
        await ownBookmarks.move("same-place", { index: 0 });
        clock.tick(1001);
        expect(takeOwnEvent("moved", "same-place", {})).to.be.false;
      } finally {
        clock.restore();
      }
    });
  });

  // ============================================
  // Id map: the bookmarks as they were before each event
  // ============================================

  describe("id map", () => {
    // root > Toolbar > [ F > [ Sub > [c], a ], b, "" > [u] ]
    const tree = () => [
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
                  { id: "sub", title: "Sub", index: 0, children: [{ id: "c", title: "c", url: "http://c.com/", index: 0 }] },
                  { id: "a", title: "a", url: "http://a.com/", index: 1 },
                ],
              },
              { id: "b", title: "b", url: "http://b.com/", index: 1 },
              { id: "untitled", title: "", index: 2, children: [{ id: "u", title: "u", url: "http://u.com/", index: 0 }] },
            ],
          },
        ],
      },
    ];
    const show = (entries) => entries.map((e) => `${e.path.join("/")}/${e.title}`).sort();

    it("knows each bookmark's path, and none for what is inside a folder without a name", () => {
      const map = buildIdMap(tree());

      expect(map.c.path).to.deep.equal(["Toolbar", "F", "Sub"]);
      expect(map.tb.path).to.deep.equal([]);
      expect(map.untitled.path).to.deep.equal(["Toolbar"]);
      expect(map.u.path).to.be.null;
    });

    it("a removed folder takes everything inside with it", () => {
      const map = buildIdMap(tree());
      const info = { parentId: "tb", index: 0, node: { id: "f", title: "F", type: "folder" } };

      expect(show(entriesRemovedBy(map, "removed", "f", info))).to.deep.equal([
        "Toolbar/F",
        "Toolbar/F/Sub",
        "Toolbar/F/Sub/c",
        "Toolbar/F/a",
      ]);
      updateIdMap(map, "removed", "f", info);
      expect(Object.keys(map)).to.not.include.members(["f", "sub", "c", "a"]);
    });

    it("a renamed folder moves everything inside to the new path", () => {
      const map = buildIdMap(tree());

      expect(show(entriesRemovedBy(map, "changed", "f", { title: "G" }))).to.deep.equal([
        "Toolbar/F",
        "Toolbar/F/Sub",
        "Toolbar/F/Sub/c",
        "Toolbar/F/a",
      ]);
      updateIdMap(map, "changed", "f", { title: "G" });
      expect(map.c.path).to.deep.equal(["Toolbar", "G", "Sub"]);
    });

    it("a renamed bookmark or changed url loses only its old entry", () => {
      const map = buildIdMap(tree());

      expect(entriesRemovedBy(map, "changed", "a", { title: "a2" })).to.deep.equal([
        { title: "a", url: "http://a.com/", path: ["Toolbar", "F"], index: 1 },
      ]);
      expect(entriesRemovedBy(map, "changed", "a", { url: "http://new.com/" })).to.have.lengthOf(1);
      expect(entriesRemovedBy(map, "changed", "a", { title: "a" }), "unchanged").to.be.empty;
      expect(entriesRemovedBy(map, "changed", "unknown", { title: "x" })).to.be.empty;
    });

    it("a move then a removal, recorded in order, each loses the right place", () => {
      const map = buildIdMap(tree());
      const steps = [
        ["moved", "b", { parentId: "f", index: 2, oldParentId: "tb", oldIndex: 1 }],
        ["removed", "b", { parentId: "f", index: 2, node: { id: "b", title: "b", url: "http://b.com/" } }],
      ];

      const lost = [];
      for (const [type, id, info] of steps) {
        lost.push(...entriesRemovedBy(map, type, id, info));
        updateIdMap(map, type, id, info);
      }

      expect(lost).to.deep.equal([
        { title: "b", url: "http://b.com/", path: ["Toolbar"], index: 1 },
        { title: "b", url: "http://b.com/", path: ["Toolbar", "F"], index: 2 },
      ]);
    });

    it("what happens inside a folder without a name is not the sync's business", () => {
      const map = buildIdMap(tree());

      expect(entriesRemovedBy(map, "removed", "u", { parentId: "untitled", node: { title: "u", url: "http://u.com/" } })).to.be.empty;
      expect(entriesRemovedBy(map, "removed", "untitled", { parentId: "tb", node: { title: "" } })).to.be.empty;
      // Moving out of it: nothing lost; the bookmark is new to the sync
      expect(entriesRemovedBy(map, "moved", "u", { parentId: "tb", oldParentId: "untitled" })).to.be.empty;
      updateIdMap(map, "moved", "u", { parentId: "tb", index: 3, oldParentId: "untitled", oldIndex: 0 });
      expect(map.u.path).to.deep.equal(["Toolbar"]);
      // Moving into it: lost for the sync like a removal
      expect(entriesRemovedBy(map, "moved", "b", { parentId: "untitled", oldParentId: "tb", oldIndex: 1 })).to.have.lengthOf(1);
    });

    it("separators are not synced: removing or moving one takes nothing away", () => {
      const map = buildIdMap(tree());
      const separator = { title: "", url: "data:", type: "separator" };
      updateIdMap(map, "created", "s1", { ...separator, parentId: "tb", index: 3 });
      map.s2 = { id: "s2", ...separator, index: 4, parentId: "tb", path: ["Toolbar"] };
      const tree2 = [{ id: "root", title: "", children: [{ id: "tb", title: "Toolbar", children: [{ id: "s3", ...separator, index: 0 }] }] }];

      expect(entriesRemovedBy(map, "removed", "s1", { parentId: "tb", index: 3, node: { id: "s1", ...separator } })).to.be.empty;
      expect(entriesRemovedBy(map, "moved", "s2", { parentId: "f", index: 0, oldParentId: "tb", oldIndex: 4 })).to.be.empty;
      expect(entriesRemovedBy(buildIdMap(tree2), "removed", "s3", { parentId: "tb", index: 0, node: { id: "s3", ...separator } })).to.be.empty;
      // Not in the map: what the event tells
      expect(entriesRemovedBy(map, "removed", "s9", { parentId: "tb", index: 5, node: { id: "s9", ...separator } })).to.be.empty;
    });

    it("a new position in the same folder takes nothing away", () => {
      const map = buildIdMap(tree());

      expect(entriesRemovedBy(map, "moved", "f", { parentId: "tb", index: 1, oldParentId: "tb", oldIndex: 0 })).to.be.empty;
      expect(entriesRemovedBy(map, "moved", "b", { parentId: "tb", index: 0, oldParentId: "tb", oldIndex: 1 })).to.be.empty;
    });

    it("a folder moved out of a folder that is removed later stays, with what is inside", () => {
      const map = buildIdMap(tree());
      const removeF = { parentId: "tb", index: 0, node: { id: "f", title: "F", type: "folder" } };
      expect(entriesRemovedBy(map, "removed", "f", removeF)).to.have.lengthOf(4);

      updateIdMap(map, "moved", "sub", { parentId: "tb", index: 3, oldParentId: "f", oldIndex: 0 });

      expect(map.c.path).to.deep.equal(["Toolbar", "Sub"]);
      expect(show(entriesRemovedBy(map, "removed", "f", removeF))).to.deep.equal(["Toolbar/F", "Toolbar/F/a"]);
      updateIdMap(map, "removed", "f", removeF);
      expect(Object.keys(map)).to.include.members(["sub", "c"]);
      expect(Object.keys(map)).to.not.include.members(["f", "a"]);
    });

    it("a folder moved within its folder keeps the paths inside", () => {
      const map = buildIdMap(tree());

      updateIdMap(map, "moved", "f", { parentId: "tb", index: 1, oldParentId: "tb", oldIndex: 0 });

      expect(map.f.index).to.equal(1);
      expect(map.c.path).to.deep.equal(["Toolbar", "F", "Sub"]);
      expect(show(entriesRemovedBy(map, "changed", "f", { title: "G" }))).to.have.lengthOf(4);
    });

    it("a new bookmark gets the path of its folder", () => {
      const map = buildIdMap(tree());

      updateIdMap(map, "created", "n", { parentId: "sub", title: "n", url: "http://n.com/", index: 1 });

      expect(map.n.path).to.deep.equal(["Toolbar", "F", "Sub"]);
      expect(entriesRemovedBy(map, "created", "n", {})).to.be.empty;
    });
  });
});
