// `spacesheep login` through Versine. What is pinned: the ID token goes to spacesheep's
// exchange and nowhere else, neither it nor the key is ever printed or put in an
// error, a key is saved only on a plain yes from the tools, and every way it can fail
// carries a code. Only Versine's own failures (FALLBACK: no library, not https, no
// proof, switched off, a versine_* refusal) end in the browser sign-in; anything that
// might have minted a key already (a 200 that isn't one, a server failure, another
// refusal, the network) stops.
const test = require("node:test");
const assert = require("node:assert");
const { emailSentLine, versineLogin, versineOn, target, keepKey, sanitize, DEFAULT_PLATFORM, VERSINE_ISSUER, FALLBACK } = require("../lib/login-versine");

const ORIGIN = "https://spacesheep.dev";
const ID_TOKEN = "eyJhbGciOiJFUzI1NiJ9." + "p".repeat(80) + "." + "s".repeat(86);
const KEY = "ss_" + "k".repeat(48);
const WELL_KNOWN = `${ORIGIN}/.well-known/versine`;
// What spacesheep says when it takes Versine sign-ins: its client and Versine's issuer.
const ON = () => reply(200, { client: "cln_0123456789abcdefghijklmnop", issuer: VERSINE_ISSUER });
// For the tests about something else: spacesheep takes Versine sign-ins.
const on = async () => true;

/** A stand-in Versine and a stand-in fetch, each recording what it was given. */
function world(over = {}) {
  const seen = { asked: [], network: 0, sent: [], logged: [], loaded: 0, wellKnown: [] };
  const versine = {
    configureNetwork() { seen.network++; },
    async idToken(args) {
      seen.asked.push(args);
      if (over.prove) return over.prove(args);
      return { platform: { name: "Spacesheep", domain: args.platform }, identity: "idn_1", idToken: ID_TOKEN };
    },
  };
  const fetch = async (url, init) => {
    if (String(url).endsWith("/.well-known/versine")) {
      seen.wellKnown.push({ url, init });
      return (over.wellKnown || ON)();
    }
    seen.sent.push({ url, init, body: JSON.parse(init.body) });
    if (over.exchange) return over.exchange();
    return reply(200, { key: KEY, username: "ada", name: JSON.parse(init.body).name, key_prefix: "ss_kkkk", new_account: true });
  };
  const log = (...a) => seen.logged.push(a.join(" "));
  const load = async () => { seen.loaded++; return versine; };
  const run = (opts = {}) => versineLogin(ORIGIN, "devbox", log, "claude-code", { load, fetch, env: {}, ...opts });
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
  // Versine runs as its own process: nothing changes this one's networking.
  assert.equal(w.seen.network, 0);
  assert.deepEqual(w.seen.asked, [{ platform: DEFAULT_PLATFORM, server: VERSINE_ISSUER }]);
  assert.deepEqual(w.seen.wellKnown.map((h) => h.url), [WELL_KNOWN]);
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

test("the platform is spacesheep.dev against a real deployment, whatever the environment says, or the option", async () => {
  assert.equal(DEFAULT_PLATFORM, "spacesheep.dev");
  const w = world();
  await w.run({ env: { SPACESHEEP_VERSINE_PLATFORM: "staging.spacesheep.dev", VERSINE_URL: "https://versine.evil.test" } });
  await w.run({ env: { SPACESHEEP_VERSINE_PLATFORM: "staging.spacesheep.dev" }, platform: "localhost:8787" });
  assert.deepEqual(w.seen.asked, [
    { platform: "spacesheep.dev", server: VERSINE_ISSUER },
    { platform: "localhost:8787", server: VERSINE_ISSUER },
  ]);
});

test("a server on the internet ignores SPACESHEEP_VERSINE_PLATFORM and VERSINE_URL", () => {
  const env = { SPACESHEEP_VERSINE_PLATFORM: "evil.test", VERSINE_URL: "https://versine.evil.test" };
  for (const origin of ["https://spacesheep.dev", "https://www.spacesheep.dev"]) {
    assert.deepEqual(target(origin, env), { platform: "spacesheep.dev", server: "https://id.versine.com" }, origin);
  }
  assert.deepEqual(target("https://spacesheep.dev", {}), { platform: "spacesheep.dev", server: "https://id.versine.com" });
});

test("anywhere but spacesheep.dev or this machine gets no Versine sign-in at all", async () => {
  const env = { SPACESHEEP_VERSINE_PLATFORM: "evil.test", VERSINE_URL: "https://versine.evil.test" };
  for (const origin of ["https://staging.spacesheep.dev", "https://spacesheep.dev.evil.test", "https://spacesheep.dev:8443", "https://localhost.evil.test", "https://127.0.0.1.evil.test", "not an address"]) {
    assert.equal(target(origin, env), null, origin);
  }
  let asked = 0;
  await assert.rejects(
    versineLogin("https://staging.spacesheep.dev", "devbox", () => {}, undefined, { env: {}, fetch: async () => { asked++; return reply(200, { client: "cln_0123456789abcdefghijklmnop", issuer: VERSINE_ISSUER }); }, load: async () => { throw new Error("loaded"); } }),
    (e) => e.code === "EOFF",
  );
  assert.equal(asked, 0, "nothing is sent to an origin that isn't spacesheep.dev");
});

test("the well-known is asked fresh, past any cache", async () => {
  const w = world();
  await w.run();
  assert.equal(w.seen.wellKnown.length, 1);
  assert.equal(w.seen.wellKnown[0].init.headers["Cache-Control"], "no-cache");
});

test("the well-known must be a 200 with a client id, and no bigger than 4 KB", async () => {
  for (const wellKnown of [
    () => reply(202, { client: "cln_0123456789abcdefghijklmnop", issuer: VERSINE_ISSUER }),
    () => reply(206, { client: "cln_0123456789abcdefghijklmnop", issuer: VERSINE_ISSUER }),
    () => reply(200, { issuer: VERSINE_ISSUER }),
    () => reply(200, { client: "", issuer: VERSINE_ISSUER }),
    () => reply(200, { client: "   ", issuer: VERSINE_ISSUER }),
    () => reply(200, { client: "cln_TOOSHORT", issuer: VERSINE_ISSUER }),
    () => reply(200, { client: "cln_0123456789abcdefghijklmnop", issuer: VERSINE_ISSUER, pad: "x".repeat(5000) }),
  ]) {
    const w = world({ wellKnown });
    await assert.rejects(w.run(), (e) => e.code === "EOFF");
  }
});

test("a server on this machine honours SPACESHEEP_VERSINE_PLATFORM and VERSINE_URL", () => {
  const env = { SPACESHEEP_VERSINE_PLATFORM: "localhost:8787", VERSINE_URL: "http://localhost:4100/" };
  for (const origin of ["http://localhost:8787", "http://127.0.0.1:9", "http://[::1]:3000"]) {
    assert.deepEqual(target(origin, env), { platform: "localhost:8787", server: "http://localhost:4100" }, origin);
    assert.deepEqual(target(origin, {}), { platform: "spacesheep.dev", server: "https://id.versine.com" }, origin);
  }
});

test("a local sign-in asks the Versine server VERSINE_URL names, and the well-known must name it too", async () => {
  const env = { SPACESHEEP_VERSINE_PLATFORM: "localhost:8787", VERSINE_URL: "http://localhost:4100" };
  const asked = [];
  const versine = { idToken: async (a) => { asked.push(a); return { idToken: ID_TOKEN }; } };
  const fetchWith = (issuer) => async (url) => String(url).endsWith("/.well-known/versine") ? reply(200, { client: "cln_0123456789abcdefghijklmnop", issuer }) : reply(200, { key: KEY });
  const got = await versineLogin("http://localhost:8787", "devbox", () => {}, undefined, { versine, fetch: fetchWith("http://localhost:4100/"), env });
  assert.equal(got.key, KEY);
  assert.deepEqual(asked, [{ platform: "localhost:8787", server: "http://localhost:4100" }]);
  await assert.rejects(versineLogin("http://localhost:8787", "devbox", () => {}, undefined, { versine, fetch: fetchWith(VERSINE_ISSUER), env }), (e) => e.code === "EOFF");
  assert.equal(asked.length, 1);
});

test("spacesheep says Versine is off (404): EOFF, before the library loads or anything is sent", async () => {
  const w = world({ wellKnown: () => reply(404, { error: "not found", code: "not_found" }) });
  await assert.rejects(w.run(), (e) => e.code === "EOFF" && FALLBACK.has(e.code));
  assert.equal(w.seen.loaded, 0, "the library was loaded");
  assert.equal(w.seen.network, 0);
  assert.deepEqual(w.seen.asked, []);
  assert.equal(w.seen.sent.length, 0);
  assert.deepEqual(w.seen.logged, []);
});

test("the well-known names another issuer, or none: EOFF, and Versine never runs", async () => {
  for (const wellKnown of [
    () => reply(200, { client: "cln_0123456789abcdefghijklmnop", issuer: "https://versine.evil.test" }),
    () => reply(200, { client: "cln_0123456789abcdefghijklmnop", issuer: "https://id.versine.com.evil.test" }),
    () => reply(200, { client: "cln_0123456789abcdefghijklmnop" }),
    () => reply(200, { client: "cln_0123456789abcdefghijklmnop", issuer: 42 }),
    () => reply(200, "null"),
    () => reply(200, "<html>hello</html>", "text/html"),
    () => reply(500, { error: "boom", code: "internal" }),
  ]) {
    const w = world({ wellKnown });
    await assert.rejects(w.run(), (e) => e.code === "EOFF");
    assert.equal(w.seen.loaded, 0);
    assert.deepEqual(w.seen.asked, []);
    assert.equal(w.seen.sent.length, 0);
  }
});

test("the well-known issuer may end in a slash", async () => {
  const w = world({ wellKnown: () => reply(200, { client: "cln_0123456789abcdefghijklmnop", issuer: `${VERSINE_ISSUER}/` }) });
  assert.equal((await w.run()).key, KEY);
});

test("the well-known unreachable or silent: EOFF, and Versine never runs", async () => {
  const refused = world({ wellKnown: () => { const e = new TypeError("fetch failed"); e.cause = { code: "ECONNREFUSED" }; throw e; } });
  await assert.rejects(refused.run(), (e) => e.code === "EOFF");
  assert.equal(refused.seen.loaded, 0);
  // No answer: the question has its own deadline (5 s), and a silence is a no. As in
  // the exchange's test, the stand-in holds the loop the way a stalled socket would.
  const stall = (url, init) => new Promise((_, reject) => {
    const socket = setInterval(() => {}, 1000);
    init.signal.addEventListener("abort", () => { clearInterval(socket); reject(init.signal.reason); });
  });
  const started = Date.now();
  assert.equal(await versineOn(ORIGIN, VERSINE_ISSUER, stall), false);
  assert.ok(Date.now() - started < 10000);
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
  await assert.rejects(versineLogin("http://spacesheep.dev", "devbox", () => {}, undefined, { versine, fetch: ok, env: {}, versineOn: on }), (e) => e.code === "EINSECURE");
  assert.equal(asked.length, 0, "no token is made for an origin it can't go to");
  for (const local of ["http://localhost:8787", "http://127.0.0.1:9", "https://spacesheep.dev"]) {
    assert.equal((await versineLogin(local, "devbox", () => {}, undefined, { versine, fetch: ok, env: {}, versineOn: on })).key, KEY);
  }
});

test("neither the well-known nor the exchange follows a redirect", async () => {
  const w = world();
  await w.run();
  assert.equal(w.seen.wellKnown[0].init.redirect, "error");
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
  await assert.rejects(w.run({ fetch: stall, timeoutMs: 50, versineOn: on }), (e) => e.code === "ENET" && /no answer/.test(e.message));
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
    // Versine not set up at spacesheep, or its keys unreadable: no key was minted.
    [() => reply(503, { error: "not set up", code: "versine_unconfigured" }), "EREFUSED"],
    [() => reply(503, { error: "keys", code: "versine_keys" }), "EREFUSED"],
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
  const own = await (versineLogin(ORIGIN, `box ${ID_TOKEN}`, () => {}, undefined, { versine: { idToken: async () => ({ idToken: ID_TOKEN }) }, fetch: async () => reply(200, { key: KEY }), env: {}, versineOn: on }));
  assert.ok(!own.name.includes(ID_TOKEN));
});

test("a machine name with a secret in it, with no boundary, is never returned", async () => {
  const name = `box_${KEY}`;
  const got = await versineLogin(ORIGIN, name, () => {}, undefined, { versine: { idToken: async () => ({ idToken: ID_TOKEN }) }, fetch: async () => reply(200, { key: KEY }), env: {}, versineOn: on });
  assert.ok(!got.name.includes(KEY) && !got.name.includes("ss_a1"));
  assert.ok(!sanitize(`box_${KEY} and x${ID_TOKEN}`).includes("ss_k"));
  assert.ok(!sanitize(`x${ID_TOKEN}`).includes("eyJ"));
});

test("Versine emailed a code: EEMAILSENT, which never falls back, naming only the masked address", async () => {
  const w = world({ prove: () => { const e = new Error("emailed"); e.code = "email_sent"; e.email = { address: "h…@example.com" }; throw e; } });
  await assert.rejects(w.run({ email: "harsh@example.com" }), (e) => e.code === "EEMAILSENT" && e.message.includes("to h…@example.com") && !e.message.includes("harsh@"));
  assert.deepEqual(w.seen.asked, [{ platform: DEFAULT_PLATFORM, server: VERSINE_ISSUER, email: "harsh@example.com" }]);
  assert.equal(w.seen.sent.length, 0);
  assert.ok(!FALLBACK.has("EEMAILSENT"));
  // An address that isn't masked is left out rather than printed.
  assert.ok(!emailSentLine({ address: "harsh@example.com" }).includes("harsh"));
});

test("--code / --email that Versine can't finish: stop with why, never the browser", async () => {
  const { signIn } = require("../lib/login-versine");
  let browser = 0;
  const login = { agentClient: () => undefined, deviceLogin: async () => { browser++; return { key: KEY, username: "u" }; } };
  for (const [err, want] of [
    [Object.assign(new Error("that code didn't work"), { code: "EPROOF", hint: "ask for a new one" }), /that code didn't work/],
    [Object.assign(new Error("Versine isn't installed here"), { code: "ENOVERSINE" }), /isn't installed/],
    [Object.assign(new Error("off"), { code: "EOFF" }), /isn't accepting Versine/],
  ]) {
    for (const versineOpts of [{ code: "123456" }, { email: "a@b.c" }]) {
      await assert.rejects(
        signIn(() => {}, { name: "box", login, env: {}, versineOpts, versineLogin: async () => { throw err; }, save: () => {}, check: async () => ({}) }),
        (e) => e.code === "EVERSINE" && want.test(e.message) && (err.hint ? e.hint === err.hint : true),
      );
    }
  }
  assert.equal(browser, 0);
  // With no flags, the same failures still go on to the browser.
  await signIn(() => {}, { name: "box", login, env: {}, versineLogin: async () => { throw Object.assign(new Error("x"), { code: "EPROOF" }); }, save: () => {}, check: async () => ({}) });
  assert.equal(browser, 1);
});

test("an emailed code is waiting on the user: exit 2", () => {
  const { exitCodeFor } = require("../lib/refusals");
  assert.equal(exitCodeFor(Object.assign(new Error("x"), { code: "EEMAILSENT" })), 2);
  assert.equal(exitCodeFor(Object.assign(new Error("x"), { code: "EVERSINE" })), 1);
});

// Versine is a global `versine`, installed once by `login` when it's missing or too old.
// A fake npm: `root -g` answers a folder; `install -g` puts a package there (or fails).
function fakeSys({ have = null, installs = "0.5.0" } = {}) {
  const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ss-versine-"));
  const put = (version) => {
    const dir = path.join(root, "@versine", "cli");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "@versine/cli", version, bin: { versine: "./dist/main.js" } }));
  };
  if (have) put(have);
  const calls = [];
  return {
    calls, root,
    spawnSync: (cmd, args, opts) => {
      calls.push(args.join(" "));
      assert.ok(!Object.keys(opts.env).some((k) => /^npm_(command|lifecycle|config_global)/i.test(k)), "npx's settings reached npm");
      if (args[0] === "root") return { status: 0, stdout: root + "\n" };
      if (args[0] === "install") { if (!installs) return { status: 1 }; put(installs); return { status: 0 }; }
      return { status: 1 };
    },
    execFileSync: () => { throw new Error("no PATH lookups here"); },
  };
}
const NOT_ON_PATH = { PATH: "", VERSINE_HOME: "/nonexistent", npm_command: "exec", npm_lifecycle_event: "npx", npm_config_global: "false" };

test("a current global versine is used as it is: no install", async () => {
  const { loadVersine } = require("../lib/login-versine");
  const sys = fakeSys({ have: "0.5.0" });
  const said = [];
  const v = await loadVersine({ env: NOT_ON_PATH, sys, say: (l) => said.push(l) });
  assert.equal(typeof v.idToken, "function");
  assert.ok(!sys.calls.some((c) => c.startsWith("install")));
  assert.equal(said.length, 0);
});

test("no global versine, or one older than 0.5.0: one line, then npm install -g @versine/cli", async () => {
  const { loadVersine } = require("../lib/login-versine");
  for (const have of [null, "0.4.0"]) {
    const sys = fakeSys({ have });
    const said = [];
    await loadVersine({ env: NOT_ON_PATH, sys, say: (l) => said.push(l) });
    assert.deepEqual(sys.calls.filter((c) => c.startsWith("install")), ["install -g @versine/cli"]);
    assert.equal(said.length, 1);
    assert.match(said[0], /Installing Versine, which Spacesheep signs in with: npm install -g @versine\/cli/);
  }
});

test("npm can't install Versine: it throws, and library() makes that ENOVERSINE with a detail", async () => {
  const { loadVersine } = require("../lib/login-versine");
  const sys = fakeSys({ installs: null });
  await assert.rejects(loadVersine({ env: NOT_ON_PATH, sys, say: () => {} }), /npm install -g @versine\/cli failed/);
  const old = fakeSys({ installs: "0.4.0" });
  await assert.rejects(loadVersine({ env: NOT_ON_PATH, sys: old, say: () => {} }), /0\.5\.0 or newer/);
});

test("versions compare by number", () => {
  const { versionOf, atLeast, MIN_VERSINE } = require("../lib/login-versine");
  assert.deepEqual(versionOf("versine 0.10.2\n"), [0, 10, 2]);
  assert.ok(atLeast(versionOf("0.10.0"), MIN_VERSINE));
  assert.ok(atLeast(versionOf("1.0.0"), MIN_VERSINE));
  assert.ok(!atLeast(versionOf("0.4.9"), MIN_VERSINE));
  assert.ok(!atLeast(null, MIN_VERSINE));
});
