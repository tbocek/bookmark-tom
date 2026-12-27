import { expect } from "chai";
import sinon from "sinon";
import { loadModule } from "../setup.js";

const mod = loadModule("src/webdav.js");
const {
  WEBDAV_TIMEOUT_MS,
  basicAuthorization,
  fetchWebDAV,
  webdavFolderExists,
  updateWebDAV,
  updateWebDAVIfUnchanged,
  loadConfig,
} = mod;

/** The connection settings, as loadConfig returns them. */
const dav = (url, username = "user", password = "pass") => ({ url, username, password });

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
  // Request headers
  // ============================================

  describe("request headers", () => {
    const headersOf = (call) => call.args[1].headers;

    it("a read sends Basic Authorization, no Content-Type and no marker header", async () => {
      global.fetch.resolves({ ok: true, status: 200, text: async () => "[]" });
      await fetchWebDAV(dav("http://example.com/bm.json"));
      const headers = headersOf(global.fetch.firstCall);
      expect(headers.get("authorization")).to.equal("Basic " + btoa("user:pass"));
      expect(headers.has("content-type")).to.be.false;
      expect(headers.get("x-extension-request")).to.not.be.ok;
    });

    it("a write sends Basic Authorization and JSON", async () => {
      global.fetch.resolves({ ok: true, status: 201 });
      await updateWebDAV(dav("http://example.com/bm.json"), []);
      const headers = headersOf(global.fetch.firstCall);
      expect(headers.get("authorization")).to.equal("Basic " + btoa("user:pass"));
      expect(headers.get("content-type")).to.equal("application/json");
    });
  });

  // ============================================
  // fetchWebDAV
  // ============================================

  describe("fetchWebDAV()", () => {
    it("returns null for null URL", async () => {
      const result = await fetchWebDAV(dav(null, "user", "pass"));
      expect(result).to.be.null;
    });

    it("returns null for empty URL", async () => {
      const result = await fetchWebDAV(dav("", "user", "pass"));
      expect(result).to.be.null;
    });

    it("returns null for 404 response", async () => {
      global.fetch.resolves({ status: 404, ok: false });
      const result = await fetchWebDAV(dav("http://example.com/bm.json", "user", "pass"));
      expect(result).to.be.null;
    });

    it("returns null for empty body", async () => {
      global.fetch.resolves({
        status: 200,
        ok: true,
        text: sinon.stub().resolves(""),
      });
      const result = await fetchWebDAV(dav("http://example.com/bm.json", "user", "pass"));
      expect(result).to.be.null;
    });

    it("returns null for whitespace-only body", async () => {
      global.fetch.resolves({
        status: 200,
        ok: true,
        text: sinon.stub().resolves("   \n  "),
      });
      const result = await fetchWebDAV(dav("http://example.com/bm.json", "user", "pass"));
      expect(result).to.be.null;
    });

    it("returns parsed array from valid JSON", async () => {
      const data = [{ title: "X", url: "http://x.com", path: ["Toolbar"], index: 0 }];
      global.fetch.resolves({
        status: 200,
        ok: true,
        text: sinon.stub().resolves(JSON.stringify(data)),
      });
      const result = await fetchWebDAV(dav("http://example.com/bm.json", "user", "pass"));
      expect(result).to.deep.equal(data);
      // The address as it is (a write goes to the same one), past any cache
      expect(global.fetch.firstCall.args[0]).to.equal("http://example.com/bm.json");
      expect(global.fetch.firstCall.args[1].cache).to.equal("no-store");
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

    it("throws for JSON that is not a list of entries, and says what to do", async () => {
      for (const content of ['{"key": "value"}', "[null]", '["a"]']) {
        global.fetch.resolves({ status: 200, ok: true, text: sinon.stub().resolves(content) });
        await expectRejects(
          fetchWebDAV(dav("http://example.com/bm.json", "user", "pass")),
          /not a bookmark list: check the address, or repair or delete the file/,
        );
      }
    });

    it("throws for invalid JSON (e.g. an HTML error page)", async () => {
      global.fetch.resolves({
        status: 200,
        ok: true,
        text: sinon.stub().resolves("<html>Maintenance</html>"),
      });
      await expectRejects(
        fetchWebDAV(dav("http://example.com/bm.json", "user", "pass")),
        /not valid JSON/,
      );
    });

    it("throws on network error", async () => {
      global.fetch.rejects(new Error("Network failure"));
      await expectRejects(
        fetchWebDAV(dav("http://example.com/bm.json", "user", "pass")),
        /Network failure/,
      );
    });

    it("throws on non-ok status (not 404)", async () => {
      global.fetch.resolves({
        status: 500,
        ok: false,
      });
      await expectRejects(
        fetchWebDAV(dav("http://example.com/bm.json", "user", "pass")),
        /status: 500/,
      );
    });

    it("throws on auth failure, pointing at the login", async () => {
      for (const status of [401, 403]) {
        global.fetch.resolves({ status, ok: false });
        await expectRejects(
          fetchWebDAV(dav("http://example.com/bm.json", "user", "pass")),
          new RegExp(`status: ${status} - check username and password`),
        );
      }
    });

    it("sends credentials: omit", async () => {
      global.fetch.resolves({
        status: 200,
        ok: true,
        text: sinon.stub().resolves("[]"),
      });
      await fetchWebDAV(dav("http://example.com/bm.json", "user", "pass"));
      expect(global.fetch.firstCall.args[1].credentials).to.equal("omit");
    });
  });

  // ============================================
  // webdavFolderExists
  // ============================================

  describe("webdavFolderExists()", () => {
    it("asks the server about the folder of the file", async () => {
      global.fetch.resolves({ ok: true, status: 207 });

      expect(await webdavFolderExists(dav("https://dav.example.com/files/u/bm/bm.json", "user", "pass"))).to.be.true;
      const [url, options] = global.fetch.firstCall.args;
      expect(url).to.equal("https://dav.example.com/files/u/bm/");
      expect(options.method).to.equal("PROPFIND");
      expect(options.headers.get("Depth")).to.equal("0");
      expect(options.credentials).to.equal("omit");
    });

    it("tells a missing folder from a server that does not say", async () => {
      global.fetch.resolves({ ok: false, status: 404 });
      expect(await webdavFolderExists(dav("https://dav.example.com/bm/bm.json", "u", "p"))).to.be.false;

      global.fetch.resolves({ ok: false, status: 405 });
      expect(await webdavFolderExists(dav("https://dav.example.com/bm/bm.json", "u", "p"))).to.be.null;
    });
  });

  // ============================================
  // updateWebDAV
  // ============================================

  describe("updateWebDAV()", () => {
    it("sends PUT request with JSON body", async () => {
      global.fetch.resolves({ ok: true });
      const bookmarks = [{ title: "X" }];

      await updateWebDAV(dav("http://example.com/bm.json", "user", "pass"), bookmarks);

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
        await updateWebDAV(dav("http://example.com/bm.json", "user", "pass"), []);
        expect.fail("Should have thrown");
      } catch (e) {
        expect(e.message).to.include("403");
      }
    });

    it("a write into a folder that does not exist says so", async () => {
      // 409 from Nextcloud and Apache, 404 from others
      for (const status of [409, 404]) {
        global.fetch.callsFake(async (url, options) => ({ ok: false, status: options.method === "PUT" ? status : 404 }));
        let error = null;
        try {
          await updateWebDAV(dav("http://example.com/missing/bm.json"), []);
        } catch (e) {
          error = e;
        }
        expect(error.message).to.include(`${status} - does the folder for the file exist`);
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
      await updateWebDAVIfUnchanged(dav(url, "u", "p"), after, before);
      expect(puts()).to.have.lengthOf(1);
      expect(JSON.parse(puts()[0].args[1].body)).to.deep.equal(after);
    });

    it("refuses to write when another machine changed the remote", async () => {
      serve(after);
      const error = await rejection(updateWebDAVIfUnchanged(dav(url, "u", "p"), before, before));
      expect(error).to.be.an("error");
      expect(error.remoteChanged).to.be.true;
      expect(puts()).to.be.empty;
    });

    it("refuses to write when the file was created since it was read as missing", async () => {
      serve(after);
      const error = await rejection(updateWebDAVIfUnchanged(dav(url, "u", "p"), before, null));
      expect(error.remoteChanged).to.be.true;
      expect(puts()).to.be.empty;
    });

    it("writes nothing when the file holds it already", async () => {
      serve(after);
      await updateWebDAVIfUnchanged(dav(url, "u", "p"), after, after);
      expect(puts()).to.be.empty;
    });

    it("writes when the file is still missing", async () => {
      serve(null);
      await updateWebDAVIfUnchanged(dav(url, "u", "p"), before, null);
      expect(puts()).to.have.lengthOf(1);
    });

    /**
     * A server with the file `content` (null: none) at a version. `etags`:
     * it sends ETags and refuses writes whose If-Match / If-None-Match fail;
     * `badVersions`: it refuses every write with one; `lostAnswer`: it stores
     * a write, but the answer does not arrive ("network") or is an error
     * ("proxy"); `beforePut` runs before a write is stored.
     */
    function server(content, { etags = true, badVersions = false, lostAnswer = null, beforePut = () => {} } = {}) {
      const file = { content, version: 1, conditions: [] };
      global.fetch.callsFake(async (u, opts = {}) => {
        const headers = opts.headers;
        if (opts.method === "PUT") {
          beforePut(file);
          const ifMatch = headers.get("If-Match");
          const ifNoneMatch = headers.get("If-None-Match");
          file.conditions.push(ifMatch || ifNoneMatch || null);
          if (badVersions && (ifMatch || ifNoneMatch)) return { ok: false, status: 412 };
          const current = file.content === null ? null : `"v${file.version}"`;
          if (etags && ifMatch && ifMatch !== current) return { ok: false, status: 412 };
          if (etags && ifNoneMatch === "*" && current) return { ok: false, status: 412 };
          file.content = JSON.parse(opts.body);
          file.version++;
          if (lostAnswer === "network") throw new TypeError("NetworkError when attempting to fetch resource.");
          if (lostAnswer === "proxy") return { ok: false, status: 504 };
          return { ok: true, status: 204 };
        }
        if (file.content === null) return { ok: false, status: 404, headers: new Headers() };
        return {
          ok: true,
          status: 200,
          headers: new Headers(etags ? { ETag: `"v${file.version}"` } : {}),
          text: async () => JSON.stringify(file.content),
        };
      });
      return file;
    }
    const other = [{ title: "Z", url: "http://z.com", path: ["Toolbar"], index: 0 }];
    // Another machine writes between the check and the write
    const otherWritesFirst = (file) => {
      if (file.version === 1) {
        file.content = other;
        file.version++;
      }
    };

    it("writes only the version it checked, so that another machine's write in between is not lost", async () => {
      const file = server(before, { beforePut: otherWritesFirst });
      const error = await rejection(updateWebDAVIfUnchanged(dav(url, "u", "p"), after, before));
      expect(error.remoteChanged).to.be.true;
      expect(file.content, "the other machine's write stays").to.deep.equal(other);
      expect(file.conditions).to.deep.equal(['"v1"']);
    });

    it("creates the file only if it is still missing", async () => {
      const file = server(null, { beforePut: (f) => f.version === 1 && Object.assign(f, { content: other, version: 2 }) });
      const error = await rejection(updateWebDAVIfUnchanged(dav(url, "u", "p"), after, null));
      expect(error.remoteChanged).to.be.true;
      expect(file.content).to.deep.equal(other);
      expect(file.conditions).to.deep.equal(["*"]);
    });

    it("still writes to a server that refuses every write with a version", async () => {
      const file = server(before, { badVersions: true });
      await updateWebDAVIfUnchanged(dav(url, "u", "p"), after, before);
      expect(file.content).to.deep.equal(after);
      expect(file.conditions).to.deep.equal(['"v1"', null]);
    });

    it("writes without a version when the server gives no ETag or a weak one", async () => {
      const file = server(before, { etags: false });
      await updateWebDAVIfUnchanged(dav(url, "u", "p"), after, before);
      expect(file.conditions).to.deep.equal([null]);

      global.fetch.reset();
      let written = null;
      global.fetch.callsFake(async (u, opts = {}) => {
        if (opts.method === "PUT") {
          written = opts.headers.get("If-Match");
          return { ok: true, status: 204 };
        }
        return { ok: true, status: 200, headers: new Headers({ ETag: 'W/"v1"' }), text: async () => JSON.stringify(before) };
      });
      await updateWebDAVIfUnchanged(dav(url, "u", "p"), after, before);
      expect(written, "a weak ETag never matches").to.equal(null);
    });

    it("a write the server stored counts as written when only its answer got lost", async () => {
      for (const lostAnswer of ["network", "proxy"]) {
        const file = server(before, { lostAnswer });
        await updateWebDAVIfUnchanged(dav(url, "u", "p"), after, before);
        expect(file.content, lostAnswer).to.deep.equal(after);
      }
    });

    it("a write the server did not store fails", async () => {
      global.fetch.callsFake(async (u, opts = {}) =>
        opts.method === "PUT"
          ? { ok: false, status: 507 }
          : { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify(before) },
      );
      const error = await rejection(updateWebDAVIfUnchanged(dav(url, "u", "p"), after, before));
      expect(error.message).to.include("507");
      expect(error.remoteChanged).to.be.undefined;

      // Also a refusal of a write that asked for no version
      global.fetch.reset();
      global.fetch.callsFake(async (u, opts = {}) =>
        opts.method === "PUT"
          ? { ok: false, status: 412 }
          : { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify(before) },
      );
      expect((await rejection(updateWebDAVIfUnchanged(dav(url, "u", "p"), after, before))).message).to.include("412");
    });

    it("does not write when the remote cannot be read", async () => {
      global.fetch.callsFake(async (u, opts) =>
        opts && opts.method === "PUT" ? { ok: true } : { status: 500, ok: false },
      );
      const error = await rejection(updateWebDAVIfUnchanged(dav(url, "u", "p"), before, before));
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

    it("drops the spaces around a pasted address or name", async () => {
      // A read and a write would otherwise go to two addresses
      browser.storage.sync.get.resolves({
        webdavUrl: " http://dav.example.com/bm.json \n",
        webdavUsername: "alice ",
        webdavPassword: " secret ",
      });
      const config = await loadConfig();
      expect(config).to.include({ url: "http://dav.example.com/bm.json", username: "alice", password: " secret " });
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

    it("keeps the interval within what a timer can take", async () => {
      // 30 days in milliseconds do not fit a timer's delay: it would fire non-stop
      browser.storage.sync.get.resolves({ checkIntervalMinutes: "43200" });
      const { checkInterval } = await loadConfig();
      expect(checkInterval).to.equal(35791);
      expect(checkInterval * 60 * 1000).to.be.at.most(2 ** 31 - 1);
    });
  });

  // ============================================
  // Credentials
  // ============================================

  describe("basicAuthorization()", () => {
    it("sends every character as UTF-8, as browsers do", () => {
      for (const password of ["plain", "pässword", "€uro-пароль-🔑"]) {
        expect(basicAuthorization("jörg", password)).to.equal(
          "Basic " + Buffer.from(`jörg:${password}`, "utf8").toString("base64"),
        );
      }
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

      await fetchWebDAV(dav("http://example.com/bm.json", "user", "pass"));
      await updateWebDAV(dav("http://example.com/bm.json", "user", "pass"), []);

      for (const call of global.fetch.getCalls()) {
        expect(call.args[1].signal).to.be.an.instanceOf(AbortSignal);
      }
      expect(WEBDAV_TIMEOUT_MS).to.equal(30000);
    });

    // What Firefox does when the time is up: the signal is aborted and the
    // request (or the reading of its body) fails with an AbortError
    const timeUp = () => {
      sinon.stub(AbortSignal, "timeout").returns(AbortSignal.abort());
      const error = new Error("The operation was aborted.");
      error.name = "AbortError";
      return error;
    };

    it("says that the server did not answer", async () => {
      global.fetch.rejects(timeUp());

      await expectRejects(
        fetchWebDAV(dav("http://example.com/bm.json", "user", "pass")),
        /did not answer within 30 seconds/,
      );
      await expectRejects(
        updateWebDAV(dav("http://example.com/bm.json", "user", "pass"), []),
        /did not answer within 30 seconds/,
      );
    });

    it("a timeout while reading the body is reported the same way", async () => {
      const error = timeUp();
      global.fetch.resolves({
        status: 200,
        ok: true,
        text: async () => {
          throw error;
        },
      });

      await expectRejects(
        fetchWebDAV(dav("http://example.com/bm.json", "user", "pass")),
        /did not answer/,
      );
    });

    it("another failure is reported as it is", async () => {
      global.fetch.rejects(new TypeError("NetworkError when attempting to fetch resource."));
      await expectRejects(fetchWebDAV(dav("http://example.com/bm.json")), /NetworkError/);
    });
  });
});
