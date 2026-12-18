// `spacesheep login`, first try: sign in with no browser through Versine.
//
// Versine (an OpenID Connect provider for agents) verifies the person's email and
// hands back an ID token addressed to spacesheep alone. Spacesheep gets only the
// token, and trades it once for a key named after this machine.
//
// `@versine/cli` is an optional dependency. When npm skipped it (an old Node, a
// failed build, a copy of the CLI without node_modules) this fails with ENOVERSINE
// and `login` goes on to the browser as it always did.
"use strict";
const cfg = require("./config");

const DEFAULT_PLATFORM = "spacesheep.dev";
const EXCHANGE_TIMEOUT_MS = 15000;
// The failures that mean "Versine can't sign this machine in": the browser sign-in
// takes over. Anything else (the network, a bad answer, a full disk) stops login, so
// one command never mints a second key after the first one went wrong.
const FALLBACK = new Set(["ENOVERSINE", "EOFF", "EPROOF", "EREFUSED", "EINSECURE"]);

const KEY_RE = /^ss_[A-Za-z0-9_-]{16,200}$/;
const USERNAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
// What a secret looks like in text, whoever wrote the text: a JWT (an ID token), or a
// spacesheep key.
// No word boundary: `box_ss_…` hides a key from \b.
const JWT_RE = /eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/g;
const KEY_TEXT_RE = /ss_[A-Za-z0-9_-]{8,}/g;

function fail(message, code, hint) {
  const e = new Error(sanitize(message)); e.code = code;
  if (hint) e.hint = sanitize(hint);
  return e;
}

/** Text fit for a terminal: no token, no key, however they got into it. */
function sanitize(text, secrets = []) {
  let s = String(text == null ? "" : text);
  for (const v of secrets) if (v) s = s.split(v).join("[redacted]");
  return s.replace(JWT_RE, "[redacted]").replace(KEY_TEXT_RE, "ss_[redacted]");
}

// A short, plain label from the server (a username, a machine's name), or nothing.
// The secrets this sign-in handled are looked for as they are, not only by their
// shape: `box_ss_…` has no word boundary before the key.
function plain(v, max, secrets = []) {
  if (typeof v !== "string" || !v || v.length > max) return null;
  if (/[\u0000-\u001f\u007f]/.test(v) || sanitize(v) !== v) return null;
  if (secrets.some((x) => x && v.includes(x))) return null;
  return v;
}

/** This machine's name as given or from its hostname, fit to save and print. */
function machineLabel(v) {
  const s = sanitize(String(v || "")).replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 60);
  return s || "computer";
}

// The ID token goes over TLS only. Plain http is for a server on this machine.
function checkOrigin(appOrigin) {
  let u;
  try { u = new URL(appOrigin); } catch { throw fail(`${appOrigin} isn't an address`, "EINSECURE"); }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) {
    throw fail(`Versine sign-in sends a token, so it needs https (the app origin is ${u.origin})`, "EINSECURE");
  }
}

// The library is ESM and this file is CommonJS, so it comes in through import(),
// and only when someone signs in: every other command starts as fast as before.
async function loadVersine() {
  return import("@versine/cli");
}

// The library, or ENOVERSINE: not there at all is the ordinary case; anything else
// (a broken build, an old Node) is kept in `detail` for a debug line.
async function library(opts, fn) {
  let versine = opts.versine;
  if (!versine) {
    try { versine = await (opts.load || loadVersine)(); } catch (err) {
      const e = fail("Versine isn't installed here", "ENOVERSINE");
      const missing = err && err.code === "ERR_MODULE_NOT_FOUND" && /@versine\/cli/.test(String(err.message));
      if (!missing) e.detail = sanitize(err && err.message ? err.message : err);
      throw e;
    }
  }
  if (!versine || typeof versine[fn] !== "function") throw fail("Versine isn't installed here", "ENOVERSINE");
  return versine;
}

// What Versine's sign-in page shows: letters, digits and dashes. Checked before the
// library is asked, so nothing else is ever sent as one.
const APPROVE_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9-]{3,63}$/;

/**
 * `spacesheep authenticate --code <CODE>`: approve the code on Versine's agent
 * sign-in page, so the browser waiting there signs in to spacesheep as this user.
 * Versine proves who the user is from this machine and prints its own steps; the
 * server is VERSINE_URL when set, which the library reads itself.
 * Resolves { identity }. Rejects with ENOVERSINE, EUSAGE (not a code) or EPROOF
 * (Versine refused or couldn't prove who this is; its message and hint are kept).
 */
async function approveCode(code, opts = {}) {
  const env = opts.env || process.env;
  const clean = String(code == null ? "" : code).trim();
  if (!APPROVE_CODE_RE.test(clean)) throw fail("that isn't a sign-in code — copy the command from spacesheep.dev's agent sign-up page again", "EUSAGE");
  const versine = await library(opts, "approve");
  const platform = opts.platform || env.SPACESHEEP_VERSINE_PLATFORM || DEFAULT_PLATFORM;
  try {
    if (typeof versine.configureNetwork === "function") versine.configureNetwork();
    const got = await versine.approve({ code: clean, platform });
    return { identity: got && typeof got.identity === "string" ? got.identity : null };
  } catch (err) {
    throw fail(err && err.message ? err.message : "Versine couldn't approve that code", "EPROOF", err && err.hint);
  }
}

// What the sign-in page takes: two groups of four letters or digits.
const BROWSER_CODE_RE = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/;
// The library's own `finishLine` words it; this is the same line for a release without it.
const finishLineFallback = (code) => `To finish, enter this code on the sign-in page: ${code}`;

/**
 * After `login`, the one-time code that finishes a sign-in the person started in a
 * browser, and the line that tells the agent to enter it on the sign-in page.
 * Versine's library makes both: `browserCode({ platform })` resolves `{ code, … }`, and
 * `finishLine(code)` is the line, printed verbatim (PROD-538, metal PR #145).
 * TODO(PROD-538): @versine/cli 0.2.0 has neither, so today this finds no `browserCode`
 * and does nothing. Bump the optional dependency once a release has them.
 * Never throws (a sign-in that worked stays a success): resolves { code, line } or null.
 */
async function browserCode(opts = {}) {
  const env = opts.env || process.env;
  const platform = opts.platform || env.SPACESHEEP_VERSINE_PLATFORM || DEFAULT_PLATFORM;
  let versine;
  try { versine = await library(opts, "browserCode"); } catch { return null; }
  try {
    const got = await versine.browserCode({ platform });
    const code = got && typeof got.code === "string" ? got.code : null;
    if (!code || !BROWSER_CODE_RE.test(code)) return null;
    let line = null;
    if (typeof versine.finishLine === "function") {
      try { line = versine.finishLine(code); } catch { line = null; }
    }
    // Only a line that carries this code, on one line, is printed as given.
    if (typeof line !== "string" || !line.includes(code) || /[\u0000-\u001f\u007f]/.test(line)) line = finishLineFallback(code);
    return { code, line: sanitize(line) };
  } catch (err) {
    if (env.SPACESHEEP_DEBUG && opts.log) opts.log(`  versine: no sign-in code: ${sanitize(err && err.message ? err.message : err).slice(0, 200)}`);
    return null;
  }
}

/** Whether this machine already holds a key that opens the tools. */
async function hasWorkingKey(origins = cfg.snapshot()) {
  const k = cfg.resolveKey();
  if (!k) return false;
  const { McpClient } = require("./mcp");
  try {
    await new McpClient(origins.mcp, k.key).verifyTools();
    return true;
  } catch (e) {
    if (e.code === "EAUTH") return false;
    throw Object.assign(new Error(`couldn't check this machine's key with ${origins.mcp} (${sanitize(e.cause?.code || e.message, [k.key]).slice(0, 200)})`), { code: e.code === "ENET" || e instanceof TypeError ? "ENET" : "EVERIFY" });
  }
}

/**
 * Sign in as the person Versine proves this machine belongs to.
 * Resolves { key, username, name, newAccount }.
 * Rejects with a `code`: ENOVERSINE (the library isn't here, or wouldn't load: then
 * `detail` says why), EINSECURE (the app origin isn't https), EPROOF (Versine
 * couldn't prove who this is; its message and hint are kept), EOFF (spacesheep hasn't
 * switched this on), EREFUSED (spacesheep refused this token with a versine_* code),
 * ESTOP (any other refusal, which the browser would meet too), ESERVER (a 5xx or an
 * internal error), EBADREPLY (a 200 that isn't a key), ENET (spacesheep unreachable, slow, or
 * something in between answered for it).
 */
async function versineLogin(appOrigin, name, log, client, opts = {}) {
  const env = opts.env || process.env;
  const doFetch = opts.fetch || fetch;
  const platform = opts.platform || env.SPACESHEEP_VERSINE_PLATFORM || DEFAULT_PLATFORM;
  name = machineLabel(name);
  checkOrigin(appOrigin);

  const versine = await library(opts, "idToken");

  // Versine draws its own steps and result on stderr, so nothing is printed here
  // about the proof: the person would read it twice.
  let token;
  try {
    if (typeof versine.configureNetwork === "function") versine.configureNetwork();
    const got = await versine.idToken({ platform });
    token = got && got.idToken;
  } catch (err) {
    throw fail(err && err.message ? err.message : "Versine couldn't prove who this is", "EPROOF", err && err.hint);
  }
  if (typeof token !== "string" || !token) throw fail("Versine didn't return a token", "EPROOF");

  // One deadline for the request and its answer, so a stalled proxy ends in a message
  // rather than a wait nobody sees. No redirects: the token goes to this address only.
  const signal = AbortSignal.timeout(opts.timeoutMs || EXCHANGE_TIMEOUT_MS);
  const origin = appOrigin.replace(/\/$/, "");
  let resp, d = {};
  try {
    resp = await doFetch(`${origin}/api/cli/versine/exchange`, {
      method: "POST", headers: { "Content-Type": "application/json" }, redirect: "error", signal,
      body: JSON.stringify(client ? { id_token: token, name, client } : { id_token: token, name }),
    });
    try { d = await resp.json(); } catch (err) { if (signal.aborted) throw err; }
  } catch (err) {
    const why = signal.aborted ? `no answer in ${Math.round((opts.timeoutMs || EXCHANGE_TIMEOUT_MS) / 1000)} s` : (err.cause?.code || err.message);
    throw fail(`could not reach ${appOrigin} (${sanitize(why, [token])}) — allow spacesheep.dev and mcp.spacesheep.dev on this network, then run the same command again`, "ENET");
  }
  if (!d || typeof d !== "object") d = {};

  // Which answers end in the browser and which stop here matters: the browser mints a
  // key too, so anything that might already have minted one (a 200 that isn't a key,
  // a server failure) stops, and only a refusal that is plainly Versine's goes on.
  const code = typeof d.code === "string" ? d.code : "";
  if (resp.ok) {
    if (typeof d.key !== "string" || !KEY_RE.test(d.key) || d.key.includes(token)) {
      throw fail("spacesheep answered the Versine sign-in, but not with a key — nothing was saved; run `spacesheep login` again", "EBADREPLY");
    }
  } else if (resp.status >= 500 || code === "internal") {
    throw fail(`spacesheep failed while signing in (HTTP ${resp.status}) — nothing was saved; run the same command again in a minute`, "ESERVER");
  } else if (code === "versine_off" || (resp.status === 404 && !code)) {
    // Switched off, or a server from before the route existed.
    throw fail("signing in with Versine isn't switched on at spacesheep yet", "EOFF");
  } else if (resp.status === 404 && code) {
    // Any other 404 with a code, versine_* included, isn't "switched off": said here.
    throw fail(d.error ? sanitize(d.error, [token]) : `spacesheep refused the sign-in (HTTP 404)`, "ESTOP");
  } else if (!code) {
    // Only spacesheep's own JSON (it carries a `code`) is a verdict on the token; a
    // bare 401/403 or an HTML page is a proxy or a network allowlist in the way.
    throw fail(`got HTTP ${resp.status} from ${appOrigin}, but not from spacesheep — something between this machine and the server (a proxy or a network allowlist) refused the request; allow spacesheep.dev and mcp.spacesheep.dev, then try again`, "ENET");
  } else {
    const words = d.error ? sanitize(d.error, [token]) : `spacesheep refused the sign-in (HTTP ${resp.status})`;
    // versine_*: a verdict on this token (expired, used, another platform's), which the
    // browser gets around. Any other refusal (a key cap, a rate limit) would refuse
    // the browser's key too, so it is said here.
    throw fail(words, code.startsWith("versine_") ? "EREFUSED" : "ESTOP");
  }
  const username = plain(d.username, 64, [token, d.key]);
  return {
    key: d.key,
    username: username && USERNAME_RE.test(username) ? username : null,
    // The server's name, else the one sent, each checked against both secrets.
    name: plain(d.name, 60, [token, d.key]) || plain(name, 60, [token, d.key]) || "computer",
    newAccount: d.new_account === true,
  };
}

/**
 * Check a new key against the tools, then save it. Nothing is written until the key
 * works, so a bad key never replaces a good one. The key is checked on its own,
 * not through SPACESHEEP_KEY, which would otherwise answer for it, and against the
 * origins in `origins` (cfg.snapshot(), taken when the sign-in started), which are
 * saved with it. → what the check returned (the number of tools).
 */
async function keepKey(key, fields, { save, check, origins = cfg.snapshot() } = {}) {
  const { McpClient } = require("./mcp");
  let checked;
  try {
    checked = await (check ? check(key, origins) : new McpClient(origins.mcp, key).verifyTools());
  } catch (e) {
    // Only a plain yes saves the key: a refusal, an error or an answer that isn't
    // one all leave the sign-in that was there.
    if (e.code === "EAUTH") {
      throw Object.assign(new Error(e.keep ? e.message : "spacesheep issued a key it then refused, so nothing was saved and the sign-in you had is unchanged — run `spacesheep login` again"), { code: "EAUTH" });
    }
    const why = sanitize(e.cause?.code || e.message || e, [key]).slice(0, 300);
    throw Object.assign(new Error(`couldn't check the new key with ${origins.mcp} (${why}), so nothing was saved and the sign-in you had is unchanged — run the same command again`), { code: e.code === "ENET" || e instanceof TypeError ? "ENET" : "EVERIFY" });
  }
  try {
    (save || defaultSave)({ key, ...fields }, origins);
  } catch (e) {
    throw Object.assign(new Error(`signed in, but couldn't save the key to ${cfg.configPath()} (${e.code || e.message}) — make that folder writable, or point SPACESHEEP_CONFIG_DIR at one that is, then run \`spacesheep login\` again`), { code: "ESAVE" });
  }
  return checked;
}

// The origins the key came from and was checked against are saved with it.
function defaultSave(fields, origins = cfg.snapshot()) {
  cfg.writeConfig({ ...cfg.readConfig(), ...fields, origin: origins.origin, appOrigin: origins.appOrigin });
}

/**
 * The sign-in `login`, `install` and `sessions install` share: Versine first, then the
 * browser. Versine prints its own steps; when it can't, the browser sign-in runs with
 * one line saying so (none when Versine isn't installed or isn't switched on).
 * `versine: false` (--github that didn't work) skips Versine. Either key is checked
 * (opts.check, else the tools) before it is saved (opts.save, else the config).
 * Resolves { key, username, machine, newAccount, tools, via: "versine" | "browser" }.
 */
async function signIn(log, opts = {}) {
  const env = opts.env || process.env;
  const login = opts.login || require("./login");
  const origins = opts.origins || cfg.snapshot();
  const name = machineLabel(opts.name || require("os").hostname().split(".")[0]);
  const keep = (key, fields) => keepKey(key, fields, { save: opts.save, check: opts.check, origins });
  if (opts.versine !== false) {
    let got = null;
    try {
      got = await (opts.versineLogin || versineLogin)(origins.app, name, log, login.agentClient(env), opts.versineOpts);
    } catch (e) {
      if (!FALLBACK.has(e.code)) throw e;
      if (e.detail && env.SPACESHEEP_DEBUG) log(`  versine: couldn't load @versine/cli: ${e.detail}`);
      if (e.code === "EREFUSED" || e.code === "EINSECURE") log(`\n  Signing in with no browser didn't work: ${e.message.replace(/\.$/, "")}. Signing in through the browser instead.\n`);
      else if (e.code === "EPROOF") log(`\n  Signing in through the browser instead.\n`);
    }
    if (got) {
      const tools = await keep(got.key, { username: got.username, machine: got.name });
      return { key: got.key, username: got.username, machine: got.name, newAccount: got.newAccount, tools, via: "versine" };
    }
  }
  const { key, username } = await login.deviceLogin(origins.mcp, log);
  const tools = await keep(key, { username });
  return { key, username, machine: null, newAccount: false, tools, via: "browser" };
}

module.exports = { approveCode, browserCode, hasWorkingKey, plain, versineLogin, signIn, keepKey, sanitize, DEFAULT_PLATFORM, FALLBACK };
