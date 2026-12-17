// `spacesheep login` through Versine. What is pinned: the ID token goes to spacesheep's
// exchange and nowhere else, neither it nor the key is ever printed or put in an
// error, and every way it can fail carries a code the command turns into the browser
// sign-in (or, for ENET, stops on).
const test = require("node:test");
const assert = require("node:assert");
const { versineLogin, DEFAULT_PLATFORM } = require("../lib/login-versine");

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
  const w = world({ exchange: () => reply(403, { error: `That token (${ID_TOKEN}) is for another platform.`, code: "wrong_audience" }) });
  let caught;
  await assert.rejects(w.run(), (e) => { caught = e; return e.code === "EREFUSED" && /another platform/.test(e.message); });
  noSecrets(w, caught);
});

test("a token already used: EREFUSED", async () => {
  const w = world({ exchange: () => reply(410, { error: "That sign-in was already used. Run the same command again.", code: "token_used" }) });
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
