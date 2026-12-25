import { expect } from "chai";
import sinon from "sinon";
import { loadModule } from "../setup.js";

const mod = loadModule("src/webdav.js");
const {
  WEBDAV_TIMEOUT_MS,
  basicAuthorization,
  createWebDAVHeaders,
  addCacheBuster,
  fetchWebDAV,
  webdavFolderExists,
  updateWebDAV,
  updateWebDAVIfUnchanged,
  loadConfig,
} = mod;

describe("WebDAV Module", () => {
  beforeEach(() => {
    sinon.resetBehavior();
    global.fetch.reset();
    browser.storage.sync.get.resolves({});
  });

  afterEach(() => {
    sinon.restore();
  });

  // ============================================
  // createWebDAVHeaders
  // ============================================

  describe("createWebDAVHeaders()", () => {
    it("sets Basic Authorization header", () => {
      const headers = createWebDAVHeaders("user", "pass");
      const expected = "Basic " + btoa("user:pass");
      expect(headers.get("authorization")).to.equal(expected);
    });

    it("sends no marker header (no request listener looks for one)", () => {
      const headers = createWebDAVHeaders("user", "pass");
      expect(headers.get("x-extension-request")).to.not.be.ok;
    });

    it("does not set Content-Type for read requests", () => {
      const headers = createWebDAVHeaders("user", "pass", false);
      expect(headers.has("content-type")).to.be.false;
    });

    it("sets Content-Type for write requests", () => {
      const headers = createWebDAVHeaders("user", "pass", true);
      expect(headers.get("content-type")).to.equal("application/json");
    });
  });

  // ============================================
  // addCacheBuster
  // ============================================

  describe("addCacheBuster()", () => {
    it("adds ?cb= to URL without query string", () => {
      const result = addCacheBuster("http://example.com/bookmarks.json");
      expect(result).to.match(/^http:\/\/example\.com\/bookmarks\.json\?cb=\d+$/);
    });

    it("adds &cb= to URL with existing query string", () => {
      const result = addCacheBuster("http://example.com/bookmarks.json?v=1");
      expect(result).to.match(/^http:\/\/example\.com\/bookmarks\.json\?v=1&cb=\d+$/);
    });
  });

  // ============================================
  // fetchWebDAV
  // ============================================

  describe("fetchWebDAV()", () => {
    it("returns null for null URL", async () => {
      const result = await fetchWebDAV(null, "user", "pass");
      expect(result).to.be.null;
    });

    it("returns null for empty URL", async () => {
      const result = await fetchWebDAV("", "user", "pass");
      expect(result).to.be.null;
    });

    it("returns null for 404 response", async () => {
      global.fetch.resolves({ status: 404, ok: false });
      const result = await fetchWebDAV("http://example.com/bm.json", "user", "pass");
      expect(result).to.be.null;
    });

    it("returns null for empty body", async () => {
      global.fetch.resolves({
        status: 200,
        ok: true,
        text: sinon.stub().resolves(""),
      });
      const result = await fetchWebDAV("http://example.com/bm.json", "user", "pass");
      expect(result).to.be.null;
    });

    it("returns null for whitespace-only body", async () => {
      global.fetch.resolves({
        status: 200,
        ok: true,
        text: sinon.stub().resolves("   \n  "),
      });
      const result = await fetchWebDAV("http://example.com/bm.json", "user", "pass");
      expect(result).to.be.null;
    });

    it("returns parsed array from valid JSON", async () => {
      const data = [{ title: "X", url: "http://x.com", path: ["Toolbar"], index: 0 }];
      global.fetch.resolves({
        status: 200,
        ok: true,
        text: sinon.stub().resolves(JSON.stringify(data)),
      });
      const result = await fetchWebDAV("http://example.com/bm.json", "user", "pass");
      expect(result).to.deep.equal(data);
    });

    // Callers treat null as "remote is empty" and overwrite it with the local
    // bookmarks, so every failure that is not a missing/empty file must throw.
    async function expectRejects(promise, pattern) {
      let error = null;
      try {
        await promise;
      } catch (e) {
        error = e;
      }
      expect(error, "expected fetchWebDAV to throw").to.be.an("error");
      expect(error.message).to.match(pattern);
    }

    it("throws for non-array JSON", async () => {
      global.fetch.resolves({
        status: 200,
        ok: true,
        text: sinon.stub().resolves('{"key": "value"}'),
      });
      await expectRejects(
        fetchWebDAV("http://example.com/bm.json", "user", "pass"),
        /not a bookmark list/,
      );
    });

    it("throws for invalid JSON (e.g. an HTML error page)", async () => {
      global.fetch.resolves({
        status: 200,
        ok: true,
        text: sinon.stub().resolves("<html>Maintenance</html>"),
      });
      await expectRejects(
        fetchWebDAV("http://example.com/bm.json", "user", "pass"),
        /not valid JSON/,
      );
    });

    it("throws on network error", async () => {
      global.fetch.rejects(new Error("Network failure"));
      await expectRejects(
        fetchWebDAV("http://example.com/bm.json", "user", "pass"),
        /Network failure/,
      );
    });

    it("throws on non-ok status (not 404)", async () => {
      global.fetch.resolves({
        status: 500,
        ok: false,
      });
      await expectRejects(
        fetchWebDAV("http://example.com/bm.json", "user", "pass"),
        /status: 500/,
      );
    });

    it("throws on auth failure", async () => {
      global.fetch.resolves({
        status: 401,
        ok: false,
      });
      await expectRejects(
        fetchWebDAV("http://example.com/bm.json", "user", "pass"),
        /status: 401/,
      );
    });

    it("sends credentials: omit", async () => {
      global.fetch.resolves({
        status: 200,
        ok: true,
        text: sinon.stub().resolves("[]"),
      });
      await fetchWebDAV("http://example.com/bm.json", "user", "pass");
      expect(global.fetch.firstCall.args[1].credentials).to.equal("omit");
    });
  });

  // ============================================
  // webdavFolderExists
  // ============================================

  describe("webdavFolderExists()", () => {
    it("asks the server about the folder of the file", async () => {
      global.fetch.resolves({ ok: false, status: 207 });

      expect(await webdavFolderExists("https://dav.example.com/files/u/bm/bm.json", "user", "pass")).to.be.true;
      const [url, options] = global.fetch.firstCall.args;
      expect(url).to.equal("https://dav.example.com/files/u/bm/");
      expect(options.method).to.equal("PROPFIND");
      expect(options.headers.get("Depth")).to.equal("0");
      expect(options.credentials).to.equal("omit");
    });

    it("tells a missing folder from a server that does not say", async () => {
      global.fetch.resolves({ ok: false, status: 404 });
      expect(await webdavFolderExists("https://dav.example.com/bm/bm.json", "u", "p")).to.be.false;

      global.fetch.resolves({ ok: false, status: 405 });
      expect(await webdavFolderExists("https://dav.example.com/bm/bm.json", "u", "p")).to.be.null;
    });
  });

  // ============================================
  // updateWebDAV
  // ============================================

  describe("updateWebDAV()", () => {
    it("sends PUT request with JSON body", async () => {
      global.fetch.resolves({ ok: true });
      const bookmarks = [{ title: "X" }];

      await updateWebDAV("http://example.com/bm.json", "user", "pass", bookmarks);

      expect(global.fetch.calledOnce).to.be.true;
      const [url, options] = global.fetch.firstCall.args;
      expect(url).to.equal("http://example.com/bm.json");
      expect(options.method).to.equal("PUT");
      expect(options.body).to.equal(JSON.stringify(bookmarks, null, 2));
      expect(options.credentials).to.equal("omit");
    });

    it("throws on error response", async () => {
      global.fetch.resolves({ ok: false, status: 403 });

      try {
        await updateWebDAV("http://example.com/bm.json", "user", "pass", []);
        expect.fail("Should have thrown");
      } catch (e) {
        expect(e.message).to.include("403");
      }
    });
  });

  // ============================================
  // updateWebDAVIfUnchanged
  // ============================================

  describe("updateWebDAVIfUnchanged()", () => {
    const url = "http://example.com/bm.json";
    const before = [{ title: "X", url: "http://x.com", path: ["Toolbar"], index: 0 }];
    const after = [...before, { title: "Y", url: "http://y.com", path: ["Toolbar"], index: 1 }];

    // GET serves `remote` (an array, or null for 404); PUT succeeds
    function serve(remote) {
      global.fetch.callsFake(async (u, opts) => {
        if (opts && opts.method === "PUT") return { ok: true, status: 204 };
        if (remote === null) return { status: 404, ok: false };
        return { status: 200, ok: true, text: async () => JSON.stringify(remote, null, 2) };
      });
    }
    const puts = () =>
      global.fetch.getCalls().filter((c) => c.args[1] && c.args[1].method === "PUT");

    async function rejection(promise) {
      try {
        await promise;
      } catch (e) {
        return e;
      }
      return null;
    }

    it("writes when the remote still holds what was read", async () => {
      serve(before);
      await updateWebDAVIfUnchanged(url, "u", "p", after, before);
      expect(puts()).to.have.lengthOf(1);
      expect(JSON.parse(puts()[0].args[1].body)).to.deep.equal(after);
    });

    it("refuses to write when another machine changed the remote", async () => {
      serve(after);
      const error = await rejection(updateWebDAVIfUnchanged(url, "u", "p", before, before));
      expect(error).to.be.an("error");
      expect(error.remoteChanged).to.be.true;
      expect(puts()).to.be.empty;
    });

    it("refuses to write when the file was created since it was read as missing", async () => {
      serve(after);
      const error = await rejection(updateWebDAVIfUnchanged(url, "u", "p", before, null));
      expect(error.remoteChanged).to.be.true;
      expect(puts()).to.be.empty;
    });

    it("writes when the file is still missing", async () => {
      serve(null);
      await updateWebDAVIfUnchanged(url, "u", "p", before, null);
      expect(puts()).to.have.lengthOf(1);
    });

    it("does not write when the remote cannot be read", async () => {
      global.fetch.callsFake(async (u, opts) =>
        opts && opts.method === "PUT" ? { ok: true } : { status: 500, ok: false },
      );
      const error = await rejection(updateWebDAVIfUnchanged(url, "u", "p", before, before));
      expect(error).to.be.an("error");
      expect(error.remoteChanged).to.be.undefined;
      expect(puts()).to.be.empty;
    });
  });

  // ============================================
  // loadConfig
  // ============================================

  describe("loadConfig()", () => {
    it("returns defaults when storage is empty", async () => {
      browser.storage.sync.get.resolves({});
      const config = await loadConfig();
      expect(config).to.deep.equal({
        url: "",
        username: "",
        password: "",
        checkInterval: 5,
        confirmMode: "removals",
      });
    });

    it("returns stored values", async () => {
      browser.storage.sync.get.resolves({
        webdavUrl: "http://dav.example.com/bm.json",
        webdavUsername: "alice",
        webdavPassword: "secret",
        checkIntervalMinutes: "10",
        confirmMode: "always",
      });
      const config = await loadConfig();
      expect(config).to.deep.equal({
        url: "http://dav.example.com/bm.json",
        username: "alice",
        password: "secret",
        checkInterval: 10,
        confirmMode: "always",
      });
    });

    it("falls back to 'removals' for an unknown confirmMode", async () => {
      browser.storage.sync.get.resolves({ confirmMode: "sometimes" });
      const config = await loadConfig();
      expect(config.confirmMode).to.equal("removals");
    });

    it("handles non-numeric checkInterval gracefully", async () => {
      browser.storage.sync.get.resolves({
        checkIntervalMinutes: "abc",
      });
      const config = await loadConfig();
      expect(config.checkInterval).to.equal(5); // NaN || 5 = 5
    });

    it("keeps the interval at one minute or more", async () => {
      browser.storage.sync.get.resolves({ checkIntervalMinutes: "-3" });
      const config = await loadConfig();
      expect(config.checkInterval).to.equal(1);
    });
  });

  // ============================================
  // Credentials outside Latin-1
  // ============================================

  describe("basicAuthorization()", () => {
    // What the browser's btoa does: throw beyond Latin-1
    let nodeBtoa;
    beforeEach(() => {
      nodeBtoa = global.btoa;
      global.btoa = (str) => {
        if (/[^\u0000-\u00ff]/.test(str)) throw new Error("InvalidCharacterError");
        return Buffer.from(str, "latin1").toString("base64");
      };
    });
    afterEach(() => {
      global.btoa = nodeBtoa;
    });

    it("encodes Latin-1 credentials as before", () => {
      expect(basicAuthorization("jörg", "pässword")).to.equal(
        "Basic " + Buffer.from("jörg:pässword", "latin1").toString("base64"),
      );
    });

    it("sends other characters as UTF-8 instead of failing", () => {
      expect(basicAuthorization("user", "€uro-пароль-🔑")).to.equal(
        "Basic " + Buffer.from("user:€uro-пароль-🔑", "utf8").toString("base64"),
      );
    });
  });

  // ============================================
  // Timeout
  // ============================================

  describe("timeout", () => {
    async function expectRejects(promise, pattern) {
      let error = null;
      try {
        await promise;
      } catch (e) {
        error = e;
      }
      expect(error, "expected a rejection").to.be.an("error");
      expect(error.message).to.match(pattern);
    }

    it("every request carries a signal that gives up", async () => {
      global.fetch.callsFake(async (url, opts) =>
        opts.method === "PUT"
          ? { ok: true }
          : { status: 200, ok: true, text: async () => "[]" },
      );

      await fetchWebDAV("http://example.com/bm.json", "user", "pass");
      await updateWebDAV("http://example.com/bm.json", "user", "pass", []);

      for (const call of global.fetch.getCalls()) {
        expect(call.args[1].signal).to.be.an.instanceOf(AbortSignal);
      }
      expect(WEBDAV_TIMEOUT_MS).to.equal(30000);
    });

    it("says that the server did not answer", async () => {
      const timeout = new Error("The operation timed out.");
      timeout.name = "TimeoutError";
      global.fetch.rejects(timeout);

      await expectRejects(
        fetchWebDAV("http://example.com/bm.json", "user", "pass"),
        /did not answer within 30 seconds/,
      );
      await expectRejects(
        updateWebDAV("http://example.com/bm.json", "user", "pass", []),
        /did not answer within 30 seconds/,
      );
    });

    it("a timeout while reading the body is reported the same way", async () => {
      const timeout = new Error("The operation timed out.");
      timeout.name = "TimeoutError";
      global.fetch.resolves({
        status: 200,
        ok: true,
        text: async () => {
          throw timeout;
        },
      });

      await expectRejects(
        fetchWebDAV("http://example.com/bm.json", "user", "pass"),
        /did not answer/,
      );
    });
  });
});
