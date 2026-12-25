import { expect } from "chai";
import fs from "fs";
import path from "path";

// The page script registers its DOMContentLoaded handler when it loads; a
// stand-in document lets the pure helpers be tested on their own.
const code = fs.readFileSync(
  path.join(process.cwd(), "src/confirmation/confirmation.js"),
  "utf-8",
);
const { groupChangesForDisplay } = new Function(
  "document",
  `${code}\nreturn { groupChangesForDisplay };`,
)({ addEventListener() {} });

const bm = (title, url, folder = "Toolbar", index = 0) => ({
  title,
  url,
  path: [folder],
  index,
});

describe("Confirmation page", () => {
  describe("groupChangesForDisplay()", () => {
    const kinds = (grouped) =>
      grouped.updates.map((u) => [u.changedAttribute, u.oldBookmark.title, u.newBookmark.title]);

    it("does not take a new folder for a bookmark of the same name", () => {
      const grouped = groupChangesForDisplay({
        deletions: [bm("News", "https://news.com")],
        insertions: [{ title: "News", path: ["Toolbar"], index: 0 }],
      });

      expect(grouped.updates).to.be.empty;
      expect(grouped.deletions, "still counted as deleted").to.have.lengthOf(1);
      expect(grouped.insertions).to.have.lengthOf(1);
    });

    it("shows a new title as one change, not a removal and an addition", () => {
      const grouped = groupChangesForDisplay({
        deletions: [bm("News", "https://news.com")],
        insertions: [bm("Daily News", "https://news.com")],
      });

      expect(kinds(grouped)).to.deep.equal([["title", "News", "Daily News"]]);
      expect(grouped.deletions, "not counted as a deletion").to.be.empty;
      expect(grouped.insertions).to.be.empty;
    });

    it("shows a new url and a move as one change each", () => {
      const grouped = groupChangesForDisplay({
        deletions: [bm("A", "https://a.com"), bm("B", "https://b.com", "Old")],
        insertions: [bm("A", "https://a.org"), bm("B", "https://b.com", "New")],
      });

      expect(kinds(grouped)).to.deep.equal([
        ["url", "A", "A"],
        ["path", "B", "B"],
      ]);
    });

    it("does not pair folders by path alone, or bookmarks in different folders by url", () => {
      const grouped = groupChangesForDisplay({
        deletions: [{ title: "Work", path: ["Toolbar"], index: 0 }, bm("X", "https://x.com", "One")],
        insertions: [{ title: "Jobs", path: ["Toolbar"], index: 0 }, bm("Y", "https://x.com", "Two")],
      });

      expect(grouped.updates).to.be.empty;
      expect(grouped.deletions).to.have.lengthOf(2);
      expect(grouped.insertions).to.have.lengthOf(2);
    });
  });
});
