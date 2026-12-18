// `spacesheep login` through Versine. What is pinned: the ID token goes to spacesheep's
// exchange and nowhere else, neither it nor the key is ever printed or put in an
// error, a key is saved only on a plain yes from the tools, and every way it can fail
// carries a code. Only Versine's own failures (FALLBACK: no library, not https, no
// proof, switched off, a versine_* refusal) end in the browser sign-in; anything that
// might have minted a key already (a 200 that isn't one, a server failure, another
// refusal, the network) stops.
const test = require("node:test");
const assert = require("node:assert");
const { versineLogin, keepKey, sanitize, DEFAULT_PLATFORM, FALLBACK } = require("../lib/login-versine");

const ORIGIN = "https://spacesheep.test";
const ID_TOKEN = "eyJhbGciOiJFUzI1NiJ9." + "p".repeat(80) + "." + "s".repeat(86);
const KEY = "ss_" + "k".repeat(48);

/** A stand-in Versine and a stand-in fetch, each recording what it was given. */
function world(over = {}) {
  const seen = { asked: [], network: 0, sent: [], logged: [] };
  const versine = {
    configureNetwork() { seen.network++; },
    async idToken(args) {
      seen.asked.push(args);
      if (over.prove) return over.prove(args);
      return { platform: { name: "Spacesheep", domain: args.platform }, identity: "idn_1", idToken: ID_TOKEN };
    },
  };
  const fetch = async (url, init) => {
    seen.sent.push({ url, init, body: JSON.parse(init.body) });
    if (over.exchange) return over.exchange();
    return reply(200, { key: KEY, username: "ada", name: JSON.parse(init.body).name, key_prefix: "ss_kkkk", new_account: true });
  };
  const log = (...a) => seen.logged.push(a.join(" "));
  const run = (opts = {}) => versineLogin(ORIGIN, "devbox", log, "claude-code", { versine, fetch, env: {}, ...opts });
  return { seen, run };
}
function reply(status, body, type = "application/json") {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return new Response(text, { status, headers: { "Content-Type": type } });
}
/** Neither secret appears in anything a person or a log could see. */
function noSecrets(w, err) {
  const seen = JSON.stringify(w.seen.logged) + (err ? `${err.message} ${err.hint || ""} ${err.stack}` : "");
  assert.ok(!seen.includes(ID_TOKEN), "the ID token leaked");
  assert.ok(!seen.includes(KEY), "the key leaked");
}

test("signs up: the token is traded for a key, and only the exchange sees it", async () => {
  const w = world();
  const got = await w.run();
  assert.deepEqual(got, { key: KEY, username: "ada", name: "devbox", newAccount: true });
  assert.equal(w.seen.network, 1);
  assert.deepEqual(w.seen.asked, [{ platform: DEFAULT_PLATFORM }]);
  assert.equal(w.seen.sent.length, 1);
  assert.equal(w.seen.sent[0].url, `${ORIGIN}/api/cli/versine/exchange`);
  assert.equal(w.seen.sent[0].init.method, "POST");
  assert.deepEqual(w.seen.sent[0].body, { id_token: ID_TOKEN, name: "devbox", client: "claude-code" });
  noSecrets(w);
});

test("signs in to an existing account: newAccount is false", async () => {
  const w = world({ exchange: () => reply(200, { key: KEY, username: "ada", name: "devbox-2", key_prefix: "ss_kkkk", new_account: false }) });
  const got = await w.run();
  assert.equal(got.newAccount, false);
  assert.equal(got.name, "devbox-2");
});

test("the platform is spacesheep.dev, SPACESHEEP_VERSINE_PLATFORM, or the option", async () => {
  assert.equal(DEFAULT_PLATFORM, "spacesheep.dev");
  const w = world();
  await w.run({ env: { SPACESHEEP_VERSINE_PLATFORM: "staging.spacesheep.dev" } });
  await w.run({ env: { SPACESHEEP_VERSINE_PLATFORM: "staging.spacesheep.dev" }, platform: "localhost:8787" });
  assert.deepEqual(w.seen.asked.map((a) => a.platform), ["staging.spacesheep.dev", "localhost:8787"]);
});

test("Versine isn't installed: ENOVERSINE, and nothing is sent", async () => {
  const w = world();
  const missing = async () => { const e = new Error("Cannot find package '@versine/cli'"); e.code = "ERR_MODULE_NOT_FOUND"; throw e; };
  await assert.rejects(w.run({ versine: undefined, load: missing }), (e) => e.code === "ENOVERSINE");
  await assert.rejects(w.run({ versine: undefined, load: async () => ({}) }), (e) => e.code === "ENOVERSINE");
  assert.equal(w.seen.sent.length, 0);
});

test("Versine can't prove who this is: EPROOF with its message and hint, and nothing is sent", async () => {
  const w = world({
    prove: () => {
      const e = new Error("No sign-in on this machine proves who you are.");
      e.name = "VersineError"; e.code = "no_method"; e.hint = "Sign in to GitHub with `gh auth login`, then run this again.";
      throw e;
    },
  });
  await assert.rejects(w.run(), (e) => e.code === "EPROOF" && /proves who you are/.test(e.message) && /gh auth login/.test(e.hint));
  assert.equal(w.seen.sent.length, 0);
});

test("spacesheep hasn't switched it on: EOFF", async () => {
  const w = world({ exchange: () => reply(404, { error: "not found", code: "versine_off" }) });
  await assert.rejects(w.run(), (e) => e.code === "EOFF");
});

test("a refusal is spacesheep's own words, with any secret it echoes cut out", async () => {
  const w = world({ exchange: () => reply(403, { error: `That token (${ID_TOKEN}) is for another platform.`, code: "versine_wrong_audience" }) });
  let caught;
  await assert.rejects(w.run(), (e) => { caught = e; return e.code === "EREFUSED" && /another platform/.test(e.message); });
  noSecrets(w, caught);
});

test("a token already used: EREFUSED", async () => {
  const w = world({ exchange: () => reply(410, { error: "That sign-in was already used. Run the same command again.", code: "versine_token_used" }) });
  await assert.rejects(w.run(), (e) => e.code === "EREFUSED" && /already used/.test(e.message));
});

test("an HTML 403 from something in between: ENET, with the allowlist advice", async () => {
  const w = world({ exchange: () => reply(403, "<html><body>Blocked by policy</body></html>", "text/html") });
  let caught;
  await assert.rejects(w.run(), (e) => { caught = e; return e.code === "ENET" && /allow spacesheep\.dev/.test(e.message); });
  noSecrets(w, caught);
});

test("spacesheep unreachable: ENET", async () => {
  const w = world({ exchange: () => { const e = new TypeError("fetch failed"); e.cause = { code: "ECONNREFUSED" }; throw e; } });
  await assert.rejects(w.run(), (e) => e.code === "ENET" && /ECONNREFUSED/.test(e.message));
});

test("the token and the key never reach a logged line or an error", async () => {
  const w = world();
  await w.run();
  noSecrets(w);
  for (const exchange of [
    () => reply(500, "<html>oops</html>", "text/html"),
    () => reply(401, { error: "bad token", code: "invalid_token" }),
    () => reply(200, { username: "ada" }),
  ]) {
    const v = world({ exchange });
    let caught;
    await assert.rejects(v.run(), (e) => { caught = e; return true; });
    noSecrets(v, caught);
  }
});

test("an answer that isn't a key: EBADREPLY, which the command doesn't fall back from", async () => {
  for (const key of ["not-a-key", ID_TOKEN, "ss_short", 42]) {
    const w = world({ exchange: () => reply(200, { key, username: "ada", name: "devbox" }) });
    let caught;
    await assert.rejects(w.run(), (e) => { caught = e; return e.code === "EBADREPLY"; });
    noSecrets(w, caught);
    assert.ok(!FALLBACK.has(caught.code));
  }
});

test("a username or name that isn't a short plain label is dropped, never kept", async () => {
  const w = world({ exchange: () => reply(200, { key: KEY, username: ID_TOKEN, name: `box ${KEY}`, new_account: "yes" }) });
  const got = await w.run();
  assert.equal(got.username, null);
  assert.equal(got.name, "devbox");
  assert.equal(got.newAccount, false);
});

test("the token goes over https, or plain http on this machine only", async () => {
  const asked = [];
  const versine = { idToken: async (a) => { asked.push(a); return { idToken: ID_TOKEN }; } };
  const ok = async () => reply(200, { key: KEY });
  await assert.rejects(versineLogin("http://spacesheep.dev", "devbox", () => {}, undefined, { versine, fetch: ok, env: {} }), (e) => e.code === "EINSECURE");
  assert.equal(asked.length, 0, "no token is made for an origin it can't go to");
  for (const local of ["http://localhost:8787", "http://127.0.0.1:9", "https://spacesheep.dev"]) {
    assert.equal((await versineLogin(local, "devbox", () => {}, undefined, { versine, fetch: ok, env: {} })).key, KEY);
  }
});

test("the exchange never follows a redirect", async () => {
  const w = world();
  await w.run();
  assert.equal(w.seen.sent[0].init.redirect, "error");
});

test("an exchange that never answers ends in ENET, not a wait", async () => {
  const w = world();
  // A real stalled request holds its socket open, which keeps Node running until the
  // deadline fires; AbortSignal.timeout's own timer doesn't (it is unref'd), so the
  // stand-in holds the loop the way the socket would, until the abort.
  const stall = (url, init) => new Promise((_, reject) => {
    const socket = setInterval(() => {}, 1000);
    init.signal.addEventListener("abort", () => { clearInterval(socket); reject(init.signal.reason); });
  });
  await assert.rejects(w.run({ fetch: stall, timeoutMs: 50 }), (e) => e.code === "ENET" && /no answer/.test(e.message));
});

test("a library that is there but won't load: ENOVERSINE, with a detail for debug", async () => {
  const w = world();
  await assert.rejects(w.run({ versine: undefined, load: async () => { throw new SyntaxError(`bad export near ${ID_TOKEN}`); } }),
    (e) => e.code === "ENOVERSINE" && /bad export/.test(e.detail) && !e.detail.includes(ID_TOKEN));
});

test("sanitize takes out any JWT or ss_ key, not only the ones it was told about", () => {
  const s = sanitize(`token eyJhbGciOi.eyJzdWIiOiJ4In0.c2ln and key ss_${"a".repeat(48)} and ${"x".repeat(5)}`);
  assert.ok(!/eyJ/.test(s) && !/ss_a{8}/.test(s));
  assert.match(s, /x{5}/);
});

test("keepKey: a key spacesheep refuses is never saved", async () => {
  let saved = 0;
  const refused = async () => { throw Object.assign(new Error("rejected"), { code: "EAUTH" }); };
  await assert.rejects(keepKey(KEY, {}, { check: refused, save: () => saved++ }), (e) => e.code === "EAUTH" && /unchanged/.test(e.message));
  assert.equal(saved, 0);
  await keepKey(KEY, {}, { check: async () => 3, save: () => saved++ });
  assert.equal(saved, 1);
  await assert.rejects(keepKey(KEY, {}, { check: async () => {}, save: () => { throw Object.assign(new Error("EACCES"), { code: "EACCES" }); } }), (e) => e.code === "ESAVE" && /SPACESHEEP_CONFIG_DIR/.test(e.message));
});

test("the browser sign-in's debug lines never carry the key", async () => {
  const http = require("node:http");
  const { deviceLogin } = require("../lib/login");
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    if (req.url.startsWith("/cli/start")) return res.end(JSON.stringify({ user_code: "ABCD", device_code: "d", authorize_url: "about:blank", interval: 0, expires_in: 30 }));
    res.end(JSON.stringify({ status: "authorized", key: KEY, username: "ada" }));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const before = process.env.SPACESHEEP_DEBUG;
  process.env.SPACESHEEP_DEBUG = "1";
  const lines = [];
  try {
    const got = await deviceLogin(`http://127.0.0.1:${srv.address().port}`, (...a) => lines.push(a.join(" ")));
    assert.equal(got.key, KEY);
    assert.ok(lines.some((l) => /poll: authorized/.test(l)));
    assert.ok(!lines.join("\n").includes(KEY));
  } finally {
    if (before === undefined) delete process.env.SPACESHEEP_DEBUG; else process.env.SPACESHEEP_DEBUG = before;
    srv.close();
  }
});

test("which answers fall back to the browser and which stop", async () => {
  for (const [exchange, code] of [
    [() => reply(200, {}), "EBADREPLY"],
    [() => reply(200, { code: "versine_ok" }), "EBADREPLY"],
    [() => reply(503, { error: "down", code: "internal" }), "ESERVER"],
    [() => reply(400, { error: "oops", code: "internal" }), "ESERVER"],
    [() => reply(502, "<html>bad gateway</html>", "text/html"), "ESERVER"],
    [() => reply(403, { error: "too many keys", code: "key_cap" }), "ESTOP"],
    [() => reply(401, { error: "expired", code: "versine_expired" }), "EREFUSED"],
    [() => reply(404, { error: "boom", code: "internal" }), "ESERVER"],
    [() => reply(404, { error: "no such account", code: "not_found" }), "ESTOP"],
    [() => reply(404, "Not Found", "text/plain"), "EOFF"],
    [() => reply(404, { error: "off", code: "versine_off" }), "EOFF"],
    [() => reply(404, { error: "no such platform", code: "versine_unknown_platform" }), "ESTOP"],
  ]) {
    await assert.rejects(world({ exchange }).run(), (e) => e.code === code);
  }
  for (const c of ["EBADREPLY", "ESERVER", "ESTOP", "ENET"]) assert.ok(!FALLBACK.has(c));
  for (const c of ["ENOVERSINE", "EOFF", "EPROOF", "EREFUSED", "EINSECURE"]) assert.ok(FALLBACK.has(c));
});

test("keepKey saves only on a plain yes", async () => {
  let saved = 0;
  const save = () => saved++;
  for (const [err, code] of [
    [new TypeError("fetch failed"), "ENET"],
    [new Error("server answered 403: forbidden"), "EVERIFY"],
    [new Error("server answered 500: boom"), "EVERIFY"],
    [new SyntaxError("Unexpected token < in JSON"), "EVERIFY"],
    [new Error("Method not found"), "EVERIFY"],
    [Object.assign(new Error("a tool refused"), { code: "ETOOL" }), "EVERIFY"],
  ]) {
    await assert.rejects(keepKey(KEY, {}, { check: async () => { throw err; }, save }), (e) => e.code === code && /nothing was saved/.test(e.message));
  }
  const echo = new Error(`server answered 500: ${KEY}`);
  await assert.rejects(keepKey(KEY, {}, { check: async () => { throw echo; }, save }), (e) => !e.message.includes(KEY));
  assert.equal(saved, 0);
});

test("labels holding the issued key or token, with or without a boundary, are dropped", async () => {
  const w = world({ exchange: () => reply(200, { key: KEY, username: `a${KEY}`, name: `box_${KEY}` }) });
  const got = await w.run();
  assert.equal(got.username, null);
  assert.equal(got.name, "devbox");
  const own = await (versineLogin(ORIGIN, `box ${ID_TOKEN}`, () => {}, undefined, { versine: { idToken: async () => ({ idToken: ID_TOKEN }) }, fetch: async () => reply(200, { key: KEY }), env: {} }));
  assert.ok(!own.name.includes(ID_TOKEN));
});

test("a machine name with a secret in it, with no boundary, is never returned", async () => {
  const name = `box_${KEY}`;
  const got = await versineLogin(ORIGIN, name, () => {}, undefined, { versine: { idToken: async () => ({ idToken: ID_TOKEN }) }, fetch: async () => reply(200, { key: KEY }), env: {} });
  assert.ok(!got.name.includes(KEY) && !got.name.includes("ss_a1"));
  assert.ok(!sanitize(`box_${KEY} and x${ID_TOKEN}`).includes("ss_k"));
  assert.ok(!sanitize(`x${ID_TOKEN}`).includes("eyJ"));
});

test("an approval without a key is not a sign-in", async () => {
  const http = require("node:http");
  const { deviceLogin } = require("../lib/login");
  for (const answer of [{ status: "authorized" }, { status: "authorized", key: "nope" }]) {
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.url.startsWith("/cli/start")) return res.end(JSON.stringify({ user_code: "ABCD", device_code: "d", authorize_url: "about:blank", interval: 0, expires_in: 30 }));
      res.end(JSON.stringify(answer));
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    try {
      await assert.rejects(deviceLogin(`http://127.0.0.1:${srv.address().port}`, () => {}), /without a key/);
    } finally { srv.close(); }
  }
});

test("the browser approval's username is checked like Versine's: no key, no secret shape", async () => {
  const http = require("node:http");
  const { deviceLogin } = require("../lib/login");
  for (const [username, want] of [["ada", "ada"], [`a${KEY}`, null], [`x_${"ss_" + "z".repeat(20)}`, null], [ID_TOKEN, null], ["a\nb", null]]) {
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.url.startsWith("/cli/start")) return res.end(JSON.stringify({ user_code: "ABCD", device_code: "d", authorize_url: "about:blank", interval: 0, expires_in: 30 }));
      res.end(JSON.stringify({ status: "authorized", key: KEY, username }));
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    try {
      assert.equal((await deviceLogin(`http://127.0.0.1:${srv.address().port}`, () => {})).username, want);
    } finally { srv.close(); }
  }
});

// Another sign-in on this machine can save between the first account check and the
// save: the check runs again under the config's lock, and the key it saved stays.
test("signIn: another account saved while the key was being checked is kept", async () => {
  const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
  const cfg = require("../lib/config");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ss-lock-"));
  const was = process.env.SPACESHEEP_CONFIG_DIR;
  process.env.SPACESHEEP_CONFIG_DIR = dir;
  const OTHER = "ss_" + "o".repeat(48);
  try {
    cfg.writeConfig({ key: "ss_" + "a".repeat(48), username: "ada" });
    const { signIn } = require("../lib/login-versine");
    const opts = {
      name: "devbox", env: {},
      login: { agentClient: () => null, deviceLogin: async () => { throw new Error("no browser"); } },
      versineLogin: async () => ({ key: KEY, username: "ada", name: "devbox", newAccount: false }),
      // While this key is checked, another login saves @grace.
      check: async () => { cfg.writeConfig({ key: OTHER, username: "grace" }); return 3; },
      origins: { mcp: ORIGIN, app: ORIGIN },
    };
    await assert.rejects(signIn(() => {}, opts), (e) => e.code === "EOTHERACCOUNT" && e.saved === "grace" && e.signedIn === "ada");
    assert.deepStrictEqual(cfg.readConfig(), { key: OTHER, username: "grace" });
    assert.ok(!fs.existsSync(`${cfg.configPath()}.lock`), "the lock was left behind");
    // The same account, saved meanwhile, is refreshed.
    cfg.writeConfig({ key: "ss_" + "a".repeat(48), username: "ada" });
    opts.check = async () => { cfg.writeConfig({ key: OTHER, username: "ADA" }); return 3; };
    await signIn(() => {}, opts);
    assert.strictEqual(cfg.readConfig().key, KEY);
  } finally {
    if (was === undefined) delete process.env.SPACESHEEP_CONFIG_DIR; else process.env.SPACESHEEP_CONFIG_DIR = was;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("withLock: one holder at a time, and a lock left by a crash is taken over", () => {
  const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
  const cfg = require("../lib/config");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ss-lock-"));
  const was = process.env.SPACESHEEP_CONFIG_DIR;
  process.env.SPACESHEEP_CONFIG_DIR = dir;
  try {
    const lock = `${cfg.configPath()}.lock`;
    fs.mkdirSync(lock);
    assert.throws(() => cfg.withLock(() => 1, { waitMs: 100 }), (e) => e.code === "ELOCKED");
    const old = new Date(Date.now() - 60000);
    fs.utimesSync(lock, old, old);
    assert.strictEqual(cfg.withLock(() => 2), 2);
    assert.ok(!fs.existsSync(lock));
  } finally {
    if (was === undefined) delete process.env.SPACESHEEP_CONFIG_DIR; else process.env.SPACESHEEP_CONFIG_DIR = was;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("signIn: a config that can't be read as JSON is refused, not overwritten", async () => {
  const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
  const cfg = require("../lib/config");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ss-strict-"));
  const was = process.env.SPACESHEEP_CONFIG_DIR;
  process.env.SPACESHEEP_CONFIG_DIR = dir;
  try {
    const { signIn } = require("../lib/login-versine");
    const opts = {
      name: "devbox", env: {},
      login: { agentClient: () => null, deviceLogin: async () => { throw new Error("no browser"); } },
      versineLogin: async () => ({ key: KEY, username: "ada", name: "devbox", newAccount: false }),
      check: async () => 3,
      origins: { mcp: ORIGIN, app: ORIGIN },
    };
    for (const bad of ["{ not json", "[]", "null"]) {
      fs.writeFileSync(cfg.configPath(), bad);
      await assert.rejects(signIn(() => {}, opts), (e) => e.code === "ECONFIG" && !e.message.includes(KEY));
      assert.strictEqual(fs.readFileSync(cfg.configPath(), "utf8"), bad);
    }
    // No file at all is no account: the key is saved.
    fs.rmSync(cfg.configPath());
    await signIn(() => {}, opts);
    assert.strictEqual(cfg.readConfig().key, KEY);
  } finally {
    if (was === undefined) delete process.env.SPACESHEEP_CONFIG_DIR; else process.env.SPACESHEEP_CONFIG_DIR = was;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
