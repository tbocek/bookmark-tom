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
global.pathStartsWith = syncMod.pathStartsWith;

const mod = loadModule("src/bookmarks.js");
const {
  getRootNameMap,
  getBookmarkPath,
  retrieveLocalBookmarks,
  getLocalBookmarksSnapshot,
  locateBookmarkId,
  createFolderIndex,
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
    browser.bookmarks.search.reset();
    browser.bookmarks.create.reset();
    browser.bookmarks.remove.reset();
    browser.bookmarks.move.reset();

    // Default resolves
    browser.bookmarks.create.resolves({ id: "new1" });
    browser.bookmarks.remove.resolves();
    browser.bookmarks.move.resolves();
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
  // getBookmarkPath
  // ============================================

  describe("getBookmarkPath()", () => {
    it("returns path for nested bookmark", async () => {
      browser.bookmarks.get
        .withArgs("child1")
        .resolves([{ id: "child1", title: "News", parentId: "toolbar" }]);
      browser.bookmarks.get
        .withArgs("toolbar")
        .resolves([
          { id: "toolbar", title: "Bookmarks Toolbar", parentId: "root" },
        ]);
      browser.bookmarks.get
        .withArgs("root")
        .resolves([{ id: "root", title: "" }]);

      const path = await getBookmarkPath("child1");
      expect(path).to.deep.equal(["Bookmarks Toolbar", "News"]);
    });

    it("returns empty path for root", async () => {
      browser.bookmarks.get
        .withArgs("root")
        .resolves([{ id: "root", title: "" }]);

      const path = await getBookmarkPath("root");
      expect(path).to.deep.equal([]);
    });

    it("handles broken chain gracefully", async () => {
      browser.bookmarks.get.rejects(new Error("Not found"));
      const path = await getBookmarkPath("broken");
      expect(path).to.deep.equal([]);
    });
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
  // locateBookmarkId
  // ============================================

  describe("locateBookmarkId()", () => {
    it("finds bookmark by URL search", async () => {
      browser.bookmarks.search.resolves([
        {
          id: "bm1",
          title: "X",
          url: "http://x.com",
          index: 0,
          parentId: "toolbar",
        },
      ]);
      browser.bookmarks.get
        .withArgs("toolbar")
        .resolves([{ id: "toolbar", title: "Toolbar", parentId: "root" }]);
      browser.bookmarks.get
        .withArgs("root")
        .resolves([{ id: "root", title: "" }]);

      const id = await locateBookmarkId("http://x.com", "X", ["Toolbar"]);
      expect(id).to.equal("bm1");
    });

    it("returns null when path does not match", async () => {
      browser.bookmarks.search.resolves([
        {
          id: "bm1",
          title: "X",
          url: "http://x.com",
          index: 0,
          parentId: "other",
        },
      ]);
      browser.bookmarks.get
        .withArgs("other")
        .resolves([{ id: "other", title: "Other", parentId: "root" }]);
      browser.bookmarks.get
        .withArgs("root")
        .resolves([{ id: "root", title: "" }]);

      const id = await locateBookmarkId("http://x.com", "X", ["Toolbar"]);
      expect(id).to.be.null;
    });

    it("falls back to title search when URL search fails", async () => {
      // First call for URL search throws
      browser.bookmarks.search
        .onFirstCall()
        .rejects(new Error("URL search failed"));
      // Second call for title search returns result
      browser.bookmarks.search
        .onSecondCall()
        .resolves([
          {
            id: "bm1",
            title: "X",
            url: "http://x.com",
            index: 0,
            parentId: "toolbar",
          },
        ]);
      browser.bookmarks.get
        .withArgs("toolbar")
        .resolves([{ id: "toolbar", title: "Toolbar", parentId: "root" }]);
      browser.bookmarks.get
        .withArgs("root")
        .resolves([{ id: "root", title: "" }]);

      const id = await locateBookmarkId("http://x.com", "X", ["Toolbar"]);
      expect(id).to.equal("bm1");
    });

    it("returns null when no results found", async () => {
      browser.bookmarks.search.resolves([]);

      const id = await locateBookmarkId("http://x.com", "X", ["Toolbar"]);
      expect(id).to.be.null;
    });

    it("finds nothing without a url (only bookmarks are looked up)", async () => {
      expect(await locateBookmarkId(null, "Folder", ["Toolbar"])).to.be.null;
      expect(browser.bookmarks.search.called).to.be.false;
    });

    it("finds every copy at the path", async () => {
      const copy = (id, parentId) => ({ id, title: "X", url: "http://x.com", parentId });
      browser.bookmarks.search.resolves([copy("a", "toolbar"), copy("b", "other"), copy("c", "toolbar")]);
      browser.bookmarks.get.withArgs("toolbar").resolves([{ id: "toolbar", title: "Toolbar", parentId: "root" }]);
      browser.bookmarks.get.withArgs("other").resolves([{ id: "other", title: "Other", parentId: "root" }]);
      browser.bookmarks.get.withArgs("root").resolves([{ id: "root", title: "" }]);

      expect(await mod.locateBookmarkIds("http://x.com", "X", ["Toolbar"])).to.deep.equal(["a", "c"]);
    });
  });

  // ============================================
  // createFolderIndex
  // ============================================

  describe("createFolderIndex()", () => {
    const mockTree = () => [
      {
        id: "root",
        title: "",
        children: [
          {
            id: "toolbar",
            title: "Bookmarks Toolbar",
            children: [
              { id: "folder1", title: "News", children: [] },
              { id: "news-bookmark", title: "Sport", url: "http://sport.example" },
              { id: "untitled", title: "", children: [{ id: "inner", title: "Inner", children: [] }] },
            ],
          },
        ],
      },
    ];

    beforeEach(() => {
      browser.bookmarks.getTree.resolves(mockTree());
      let n = 0;
      browser.bookmarks.create.callsFake(async (props) => ({ id: `new${++n}`, ...props }));
    });

    it("finds the tree root, folders by path, and nothing else", async () => {
      const folders = createFolderIndex();

      expect(await folders.find([])).to.equal("root");
      expect(await folders.find(["Bookmarks Toolbar", "News"])).to.equal("folder1");
      expect(await folders.find(["Nonexistent"])).to.be.null;
      expect(await folders.find(["Bookmarks Toolbar", "Sport"]), "a bookmark").to.be.null;
      expect(await folders.find(["Bookmarks Toolbar", "", "Inner"]), "in a folder without a name").to.be.null;
    });

    it("reads the bookmarks once, and only when first needed", async () => {
      const folders = createFolderIndex();
      expect(browser.bookmarks.getTree.called).to.be.false;

      await folders.find(["Bookmarks Toolbar"]);
      await folders.ensure(["Bookmarks Toolbar", "A", "B"]);
      await folders.ensure(["Bookmarks Toolbar", "A", "C"]);

      expect(browser.bookmarks.getTree.calledOnce).to.be.true;
    });

    it("creates missing folders once and finds them afterwards", async () => {
      const folders = createFolderIndex();

      const b = await folders.ensure(["Bookmarks Toolbar", "A", "B"]);
      const again = await folders.ensure(["Bookmarks Toolbar", "A", "B"]);
      await folders.ensure(["Bookmarks Toolbar", "A", "C"]);

      expect(again).to.equal(b);
      const created = browser.bookmarks.create.getCalls().map((c) => c.args[0]);
      expect(created).to.deep.equal([
        { parentId: "toolbar", title: "A" },
        { parentId: "new1", title: "B" },
        { parentId: "new1", title: "C" },
      ]);
    });

    it("uses an existing folder instead of creating one", async () => {
      const folders = createFolderIndex();

      expect(await folders.ensure(["Bookmarks Toolbar", "News"])).to.equal("folder1");
      expect(browser.bookmarks.create.called).to.be.false;
    });

    it("a batch of insertions reads the bookmarks once and creates each folder once", async () => {
      browser.bookmarks.search.resolves([]);
      browser.bookmarks.getChildren.resolves([]);
      const insertions = [];
      for (let i = 0; i < 10; i++) {
        const folder = i % 2 ? "Odd" : "Even";
        insertions.push({ title: `B${i}`, url: `http://b${i}.com`, path: ["Bookmarks Toolbar", "New", folder], index: i });
      }

      const failures = await modifyLocalBookmarks([], insertions);

      expect(failures).to.be.empty;
      expect(browser.bookmarks.getTree.calledOnce).to.be.true;
      const folders = browser.bookmarks.create.getCalls().filter((c) => !c.args[0].url);
      expect(folders.map((c) => c.args[0].title)).to.deep.equal(["New", "Even", "Odd"]);
      expect(browser.bookmarks.create.callCount).to.equal(13);
    });

    it("forgets a removed folder with everything inside", async () => {
      const folders = createFolderIndex();
      await folders.ensure(["Bookmarks Toolbar", "News", "Sub"]);

      await folders.forget(["Bookmarks Toolbar", "News"]);

      expect(await folders.find(["Bookmarks Toolbar", "News"])).to.be.null;
      expect(await folders.find(["Bookmarks Toolbar", "News", "Sub"])).to.be.null;
      expect(await folders.find(["Bookmarks Toolbar"])).to.equal("toolbar");
    });
  });

  // ============================================
  // modifyLocalBookmarks
  // ============================================

  describe("modifyLocalBookmarks()", () => {
    beforeEach(() => {
      // Setup for locateBookmarkId within modifyLocalBookmarks
      browser.bookmarks.search.resolves([]);
      browser.bookmarks.getTree.resolves([
        {
          id: "root",
          title: "",
          children: [{ id: "toolbar", title: "Toolbar", children: [] }],
        },
      ]);
      browser.bookmarks.getChildren.resolves([]);
    });

    it("deletes bookmarks before folders (content first)", async () => {
      const deleteOrder = [];
      browser.bookmarks.getTree.resolves([
        {
          id: "root",
          title: "",
          children: [
            {
              id: "toolbar",
              title: "Toolbar",
              children: [{ id: "f1", title: "F", children: [] }],
            },
          ],
        },
      ]);
      browser.bookmarks.search.callsFake(async (query) => {
        if (query.url === "http://x.com" || query.query === "http://x.com") {
          return [
            {
              id: "bm1",
              title: "X",
              url: "http://x.com",
              index: 0,
              parentId: "f1",
            },
          ];
        }
        if (query.title === "F") {
          return [{ id: "f1", title: "F", index: 0, parentId: "toolbar" }];
        }
        return [];
      });
      browser.bookmarks.get.callsFake(async (id) => {
        if (id === "f1") return [{ id: "f1", title: "F", parentId: "toolbar" }];
        if (id === "toolbar")
          return [{ id: "toolbar", title: "Toolbar", parentId: "root" }];
        if (id === "root") return [{ id: "root", title: "" }];
        return [{ id, title: "" }];
      });

      browser.bookmarks.remove.callsFake(async (id) => {
        deleteOrder.push(id === "f1" ? "folder" : "bookmark");
      });

      const deletions = [
        { title: "F", path: ["Toolbar"], index: 0 }, // folder
        { title: "X", url: "http://x.com", path: ["Toolbar", "F"], index: 0 }, // bookmark
      ];

      await modifyLocalBookmarks(deletions, []);

      // Bookmark X should be deleted before folder F
      expect(deleteOrder[0]).to.equal("bookmark");
      expect(deleteOrder[1]).to.equal("folder");
    });

    it("inserts bookmarks at correct parent", async () => {
      browser.bookmarks.search.resolves([]); // Not already existing
      browser.bookmarks.getTree.resolves([
        {
          id: "root",
          title: "",
          children: [{ id: "toolbar", title: "Toolbar", children: [] }],
        },
      ]);
      browser.bookmarks.getChildren.resolves([]);
      browser.bookmarks.create.resolves({ id: "new1" });

      const insertions = [
        { title: "X", url: "http://x.com", path: ["Toolbar"], index: 0 },
      ];

      await modifyLocalBookmarks([], insertions);

      expect(browser.bookmarks.create.calledOnce).to.be.true;
      const createArgs = browser.bookmarks.create.firstCall.args[0];
      expect(createArgs.title).to.equal("X");
      expect(createArgs.url).to.equal("http://x.com");
    });

    it("skips insert when bookmark already exists", async () => {
      // locateBookmarkId finds existing
      browser.bookmarks.search.resolves([
        {
          id: "existing",
          title: "X",
          url: "http://x.com",
          index: 0,
          parentId: "toolbar",
        },
      ]);
      browser.bookmarks.get.callsFake(async (id) => {
        if (id === "toolbar")
          return [{ id: "toolbar", title: "Toolbar", parentId: "root" }];
        if (id === "root") return [{ id: "root", title: "" }];
        return [{ id, title: "" }];
      });

      const insertions = [
        { title: "X", url: "http://x.com", path: ["Toolbar"], index: 0 },
      ];

      await modifyLocalBookmarks([], insertions);

      // Should NOT create (already exists)
      expect(browser.bookmarks.create.called).to.be.false;
    });

    it("inserts multiple bookmarks in correct index order", async () => {
      browser.bookmarks.search.resolves([]);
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

      const failures = await arrangeFolders(target("C", "B", "D", "A"), createFolderIndex());

      expect(failures).to.be.empty;
      expect(fake.titles(TB)).to.deep.equal(["C", "B", "D", "A"]);
    });

    it("sorted by name on one machine is sorted here too", async () => {
      const fake = fakeBookmarks({ toolbar_____: sites("dog", "bee", "ant", "cat") }).install(browser.bookmarks);

      await arrangeFolders(target("ant", "bee", "cat", "dog"), createFolderIndex());

      expect(fake.titles(TB)).to.deep.equal(["ant", "bee", "cat", "dog"]);
    });

    it("gets every order of six bookmarks right", async () => {
      const next = random(42);
      for (let run = 0; run < 60; run++) {
        const titles = ["a", "b", "c", "d", "e", "f"];
        const wanted = [...titles].sort(() => next() - 0.5);
        const fake = fakeBookmarks({ toolbar_____: sites(...titles) }).install(browser.bookmarks);

        await arrangeFolders(target(...wanted), createFolderIndex());

        expect(fake.titles(TB), `run ${run}`).to.deep.equal(wanted);
      }
    });

    it("leaves separators where they are and counts positions without them", async () => {
      const fake = fakeBookmarks({
        toolbar_____: [separator(), ...sites("A", "B"), separator(), ...sites("C")],
      }).install(browser.bookmarks);

      await arrangeFolders(target("C", "A", "B"), createFolderIndex());

      expect(synced(fake, TB)).to.deep.equal(["C", "A", "B"]);
      expect(fake.titles(TB).filter((t) => t === "—")).to.have.lengthOf(2);
    });

    it("does not touch a folder that is in order, or the root folders", async () => {
      fakeBookmarks({ toolbar_____: sites("A", "B") }).install(browser.bookmarks);
      browser.bookmarks.move.resetHistory();
      browser.bookmarks.getChildren.resetHistory();

      await arrangeFolders(
        [{ title: "Other Bookmarks", path: [], index: 0 }, ...target("A", "B")],
        createFolderIndex(),
      );

      expect(browser.bookmarks.move.called).to.be.false;
      expect(browser.bookmarks.getChildren.called, "not even read one by one").to.be.false;
    });

    it("skips what is missing here and puts what only this browser has after the rest", async () => {
      const fake = fakeBookmarks({ toolbar_____: sites("X", "B", "A") }).install(browser.bookmarks);

      await arrangeFolders(target("A", "Missing", "B"), createFolderIndex());

      expect(fake.titles(TB)).to.deep.equal(["A", "B", "X"]);
    });

    it("stops once the user changed something, so that nothing undoes it", async () => {
      const fake = fakeBookmarks({ toolbar_____: sites("A", "B", "C", "D") }).install(browser.bookmarks);
      browser.bookmarks.move.resetHistory();
      let checks = 0;

      await arrangeFolders(target("D", "C", "B", "A"), createFolderIndex(), () => ++checks > 1);

      expect(browser.bookmarks.move.callCount, "only the move before the change").to.equal(1);
      expect(fake.titles(TB)).to.deep.equal(["D", "A", "B", "C"]);
    });

    it("reports a refused move and still places the others", async () => {
      const fake = fakeBookmarks({ toolbar_____: sites("A", "B", "C") })
        .install(browser.bookmarks)
        .refuse("move", (id) => id === fake.idAt(TB, "B"));

      const failures = await arrangeFolders(target("C", "B", "A"), createFolderIndex());

      expect(failures).to.have.lengthOf(1);
      expect(failures[0]).to.include({ action: "reorder", title: "B", error: "refused" });
      expect(fake.titles(TB)[0]).to.equal("C");
    });
  });

  describe("modifyLocalBookmarks() and arrangeFolders() together", () => {
    const TB = "Bookmarks Toolbar";
    const site = (title, index, path = [TB]) => ({ title, url: `https://${title}.ex/`, path, index });
    const folder = (title, index, path = [TB]) => ({ title, path, index });
    const apply = async (deletions, insertions, merged) => {
      const folders = createFolderIndex();
      const failures = await modifyLocalBookmarks(deletions, insertions, { folders });
      return [...failures, ...(await arrangeFolders(merged, folders))];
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

    it("does not pair a different title, a different url or a folder", () => {
      const renamed = { ...x("Dev"), title: "Y" };
      const otherUrl = { ...x("Dev"), url: "http://other.com" };
      const folder = (parent) => ({ title: "F", path: ["Toolbar", parent], index: 0 });
      const result = pairMoves(
        [x("Inbox"), x("Inbox"), folder("A")],
        [renamed, otherUrl, folder("B")],
      );
      expect(result.moves).to.be.empty;
      expect(result.deletions).to.have.lengthOf(3);
      expect(result.insertions).to.have.lengthOf(3);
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
      browser.bookmarks.get.callsFake(async (id) => [live[id]]);
      browser.bookmarks.search.callsFake(async (q) => {
        if (q.url || q.query) {
          const url = q.url || q.query;
          return Object.values(live).filter((n) => n.url === url);
        }
        return Object.values(live).filter((n) => !n.url && n.title === q.title);
      });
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

    it("moves a bookmark out of a folder before that folder is deleted", async () => {
      const inboxFolder = { title: "Inbox", path: ["Toolbar"], index: 0 };

      await modifyLocalBookmarks([inboxFolder, x("Inbox")], [x("Dev", 0)]);

      const kinds = calls.map((c) => c[0]);
      expect(kinds.indexOf("move"), "moved first").to.equal(0);
      expect(calls, "folder deleted").to.deep.include(["remove", "inbox"]);
      expect(kinds, "not recreated").to.not.include("create");
      // Final placement uses the target index
      expect(calls[calls.length - 1]).to.deep.equal(["move", "x", { parentId: "dev", index: 0 }]);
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
      browser.bookmarks.search.callsFake(async (q) =>
        q.url || q.query ? [] : Object.values(nodes).filter((n) => !n.url && n.title === q.title),
      );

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

      const failures = await arrangeFolders([inbox("X", 0), inbox("Y", 1)], createFolderIndex());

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
      browser.bookmarks.search.resolves([]);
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

    it("reports a deletion it cannot even look up and goes on", async () => {
      browser.bookmarks.search.callsFake(async (q) => {
        if (q.url === "http://gone.com" || q.title === "Gone") throw new Error("search failed");
        return [];
      });

      const failures = await modifyLocalBookmarks([site("Gone", 0)], [site("A", 0)]);

      expect(failures).to.have.lengthOf(1);
      expect(failures[0].action).to.equal("delete");
      expect(browser.bookmarks.create.calledOnce, "A still added").to.be.true;
    });

    it("an insertion that is already there and a deletion that is already gone are not failures", async () => {
      browser.bookmarks.search.callsFake(async (q) =>
        q.url === "http://a.com"
          ? [{ id: "a", title: "A", url: "http://a.com", parentId: "toolbar" }]
          : [],
      );
      browser.bookmarks.get.withArgs("toolbar").resolves([
        { id: "toolbar", title: "Toolbar", parentId: "root" },
      ]);
      browser.bookmarks.get.withArgs("root").resolves([{ id: "root", title: "" }]);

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
      browser.bookmarks.get.callsFake(async (id) => [byId[id]]);
      browser.bookmarks.getChildren.callsFake(async (id) => byId[id].children || []);
      browser.bookmarks.search.callsFake(async (q) => {
        const url = q.url || q.query;
        return Object.values(byId).filter((n) => (url ? n.url === url : n.title === q.title));
      });
      browser.bookmarks.create.callsFake(async (props) => ({ id: `new-${props.title}`, ...props }));
    });

    it("finds a folder, not a bookmark with the same name next to it", async () => {
      const folders = createFolderIndex();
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

      expect(await folders.find(["Toolbar", "Dev"])).to.equal("dev-folder");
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
      expect(await getBookmarkPath("dev")).to.deep.equal(["Bookmarks Toolbar", "Dev"]);
    });

    it("knows which translated names to rename", async () => {
      expect(await getRootNameMap()).to.deep.equal({
        "Lesezeichen-Menü": "Bookmarks Menu",
        "Lesezeichen-Symbolleiste": "Bookmarks Toolbar",
        "Weitere Lesezeichen": "Other Bookmarks",
        "Mobile Lesezeichen": "Mobile Bookmarks",
      });

      browser.bookmarks.getTree.resolves([
        {
          id: "root________",
          title: "",
          children: [{ id: "toolbar_____", title: "Bookmarks Toolbar", children: [] }],
        },
      ]);
      expect(await getRootNameMap(), "nothing to rename in English").to.deep.equal({});
    });

    it("finds and creates folders under the root folder with the English name", async () => {
      const folders = createFolderIndex();
      expect(await folders.find(["Bookmarks Toolbar", "Dev"])).to.equal("dev");
      expect(await folders.find(["Bookmarks Toolbar"])).to.equal("toolbar_____");

      await folders.ensure(["Bookmarks Toolbar", "Neu"]);
      expect(browser.bookmarks.create.firstCall.args[0]).to.deep.equal({
        parentId: "toolbar_____",
        title: "Neu",
      });
    });

    it("refuses a path under a root folder it does not know, instead of making one up", async () => {
      let error = null;
      try {
        await createFolderIndex().ensure(["Barre personnelle", "Dev"]);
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

      const failures = await arrangeFolders([other, { title: "Bookmarks Menu", path: [], index: 0 }], createFolderIndex());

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
      browser.bookmarks.get.callsFake(async (id) => [nodes[id]]);
      browser.bookmarks.search.callsFake(async (q) =>
        Object.values(nodes).filter((n) => (q.url ? n.url === q.url : n.title === q.title)),
      );
    });

    it("leaves them out of the snapshot with everything inside", async () => {
      const snapshot = retrieveLocalBookmarks(tree());

      expect(snapshot.map((b) => `${b.path.join("/")}/${b.title}`)).to.deep.equal([
        "/",
        "/Toolbar",
        "Toolbar/W",
      ]);
    });

    it("has no path for what is inside them, and finds nothing there", async () => {
      expect(await getBookmarkPath("sub")).to.be.null;
      expect(await getBookmarkPath("tb")).to.deep.equal(["Toolbar"]);
      // Earlier versions saw U directly in the toolbar
      expect(await locateBookmarkId("http://u.com", "U", ["Toolbar"])).to.be.null;
      expect(await locateBookmarkId("http://w.com", "W", ["Toolbar"])).to.equal("w");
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

    it("a new bookmark gets the path of its folder", () => {
      const map = buildIdMap(tree());

      updateIdMap(map, "created", "n", { parentId: "sub", title: "n", url: "http://n.com/", index: 1 });

      expect(map.n.path).to.deep.equal(["Toolbar", "F", "Sub"]);
      expect(entriesRemovedBy(map, "created", "n", {})).to.be.empty;
    });
  });
});
