/**
 * A bookmark tree that behaves like Firefox's, for the browser.bookmarks
 * stubs of test/setup.js. Stubbing each call by hand cannot show position
 * bugs; this tree applies changes the way Firefox does:
 * - create/move without an index append; with one they insert there
 * - a move within the same folder puts the item at that final index
 *   (counted after taking it out of its old place)
 * - remove() refuses a folder that is not empty; removeTree() takes it all
 * - separators have type "separator", url "data:" and no title
 *
 * No events are sent.
 */

const ROOTS = [
  ["menu________", "Bookmarks Menu"],
  ["toolbar_____", "Bookmarks Toolbar"],
  ["unfiled_____", "Other Bookmarks"],
  ["mobile______", "Mobile Bookmarks"],
];

export const separator = () => ({ type: "separator" });

/**
 * @param {Object} [content] - Root folder id -> children, each
 *   { title, url } or { title, children } or separator()
 */
export function fakeBookmarks(content = {}) {
  const nodes = new Map();
  let next = 0;
  const refusals = [];

  const add = (spec, parentId) => {
    const id = spec.id || `n${++next}`;
    const isSeparator = spec.type === "separator";
    const node = {
      id,
      parentId,
      title: isSeparator ? "" : spec.title || "",
      url: isSeparator ? "data:" : spec.url,
      type: isSeparator ? "separator" : spec.url ? "bookmark" : "folder",
      children: spec.url || isSeparator ? undefined : [],
    };
    nodes.set(id, node);
    if (parentId) nodes.get(parentId).children.push(id);
    for (const child of spec.children || []) add(child, id);
    return node;
  };

  add({ id: "root________", title: "", children: [] }, undefined);
  for (const [id, title] of ROOTS) {
    add({ id, title, children: content[id] || [] }, "root________");
  }

  const nodeOf = (id) => {
    const node = nodes.get(id);
    if (!node) throw new Error(`Bookmark with id "${id}" not found`);
    return node;
  };
  const indexOf = (node) =>
    node.parentId ? nodes.get(node.parentId).children.indexOf(node.id) : 0;
  const view = (node, deep) => {
    const result = {
      id: node.id,
      parentId: node.parentId,
      index: indexOf(node),
      title: node.title,
      type: node.type,
    };
    if (node.url !== undefined) result.url = node.url;
    if (deep && node.children) {
      result.children = node.children.map((id) => view(nodes.get(id), true));
    }
    return result;
  };
  const refuse = (op, args) => {
    const refusal = refusals.find((r) => r.op === op && r.when(...args));
    if (refusal) throw new Error(refusal.message);
  };
  const detach = (node) => {
    const siblings = nodes.get(node.parentId).children;
    siblings.splice(siblings.indexOf(node.id), 1);
  };
  const forget = (node) => {
    for (const id of node.children || []) forget(nodes.get(id));
    nodes.delete(node.id);
  };

  const api = {
    getTree: async () => [view(nodes.get("root________"), true)],
    getSubTree: async (id) => [view(nodeOf(id), true)],
    getChildren: async (id) =>
      nodeOf(id).children.map((child) => view(nodes.get(child), false)),
    get: async (ids) =>
      [].concat(ids).map((id) => view(nodeOf(id), false)),
    search: async (query) => {
      const all = [...nodes.values()].filter(
        (n) => n.parentId && n.parentId !== "root________" && n.type !== "separator",
      );
      let found;
      if (typeof query === "string" || query.query !== undefined) {
        const text = typeof query === "string" ? query : query.query;
        found = all.filter((n) => (n.url || "").includes(text) || n.title.includes(text));
      } else {
        found = all.filter(
          (n) =>
            (query.url === undefined || n.url === query.url) &&
            (query.title === undefined || n.title === query.title),
        );
      }
      return found.map((n) => view(n, false));
    },
    create: async (props) => {
      refuse("create", [props]);
      const parent = nodeOf(props.parentId);
      if (!parent.children) throw new Error("parentGuid must be a folder");
      const node = add(
        props.type === "separator" ? separator() : { title: props.title, url: props.url },
        props.parentId,
      );
      if (props.index !== undefined) {
        detach(node);
        const at = Math.min(props.index, parent.children.length);
        parent.children.splice(at, 0, node.id);
      }
      return view(node, false);
    },
    move: async (id, destination = {}) => {
      refuse("move", [id, destination]);
      const node = nodeOf(id);
      const parentId = destination.parentId || node.parentId;
      const parent = nodeOf(parentId);
      if (!parent.children) throw new Error("parentGuid must be a folder");
      detach(node);
      const at =
        destination.index === undefined
          ? parent.children.length
          : Math.min(destination.index, parent.children.length);
      parent.children.splice(at, 0, id);
      node.parentId = parentId;
      return view(node, false);
    },
    remove: async (id) => {
      refuse("remove", [id]);
      const node = nodeOf(id);
      if (node.children && node.children.length > 0) {
        throw new Error("Cannot remove a non-empty folder");
      }
      detach(node);
      forget(node);
    },
    removeTree: async (id) => {
      refuse("removeTree", [id]);
      const node = nodeOf(id);
      detach(node);
      forget(node);
    },
    update: async (id, changes) => {
      const node = nodeOf(id);
      if (changes.title !== undefined) node.title = changes.title;
      if (changes.url !== undefined) node.url = changes.url;
      return view(node, false);
    },
  };

  return {
    /** Make browser.bookmarks use this tree. */
    install(bookmarks) {
      for (const [name, fn] of Object.entries(api)) {
        if (bookmarks[name] && bookmarks[name].callsFake) {
          bookmarks[name].callsFake(fn);
        } else {
          bookmarks[name] = fn;
        }
      }
      return this;
    },
    /** Let the next calls of `op` fail where `when(...args)` holds. */
    refuse(op, when, message = "refused") {
      refusals.push({ op, when, message });
      return this;
    },
    /** The id of the folder or bookmark at a path of titles. */
    idAt(...titles) {
      let node = nodes.get("root________");
      for (const title of titles) {
        const id = node.children.find((c) => nodes.get(c).title === title);
        if (!id) return null;
        node = nodes.get(id);
      }
      return node.id;
    },
    /** What a folder holds, by title ("—" for a separator). */
    titles(...path) {
      const id = path.length === 1 && nodes.has(path[0]) ? path[0] : this.idAt(...path);
      return nodeOf(id).children.map((c) => {
        const node = nodes.get(c);
        return node.type === "separator" ? "—" : node.title;
      });
    },
    /** Add an entry to a folder (by id), as the user would. */
    add(parentId, spec) {
      return add(spec, parentId).id;
    },
    api,
  };
}
