// `spacesheep login`, first try: sign in with no browser through Versine.
//
// Versine (an OpenID Connect provider for agents) verifies the person's email and
// hands back an ID token addressed to spacesheep alone. Spacesheep gets only the
// token, and trades it once for a key named after this machine.
//
// Before Versine runs at all, spacesheep.dev is asked whether it accepts Versine
// sign-ins (`/.well-known/versine`). Only a yes that names Versine's own issuer starts
// it; anything else (switched off, a server from before the route, no answer) goes
// straight to the browser sign-in, so Versine reads nothing on this machine.
//
// Versine is its own install, not a dependency: a global `versine` (@versine/cli) that
// updates apart from spacesheep. When there is none, `login` installs it once with npm
// after saying so; when npm can't, this fails with ENOVERSINE and `login` goes on to
// the browser as it always did.
"use strict";
const cfg = require("./config");

const DEFAULT_PLATFORM = "spacesheep.dev";
// The only issuer a sign-in against spacesheep.dev trusts. Overrides (a test server,
// another platform name) apply only when the app itself is on this machine.
const VERSINE_ISSUER = "https://id.versine.com";
const EXCHANGE_TIMEOUT_MS = 15000;
const WELL_KNOWN_TIMEOUT_MS = 5000;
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

const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];
// The deployments a token for spacesheep.dev may be sent to: anywhere else (a staging
// copy, another origin in SPACESHEEP_APP_ORIGIN) signs in through the browser.
const SPACESHEEP_HOSTS = ["spacesheep.dev", "www.spacesheep.dev"];

/** Whether the app is spacesheep.dev itself, over https. */
function isSpacesheep(appOrigin) {
  try { const u = new URL(appOrigin); return u.protocol === "https:" && SPACESHEEP_HOSTS.includes(u.hostname) && !u.port; } catch { return false; }
}

/** Whether the app is a server on this machine: only then do overrides apply. */
function isLocal(appOrigin) {
  try { return LOCAL_HOSTS.includes(new URL(appOrigin).hostname); } catch { return false; }
}

// The ID token goes over TLS only. Plain http is for a server on this machine.
function checkOrigin(appOrigin) {
  let u;
  try { u = new URL(appOrigin); } catch { throw fail(`${appOrigin} isn't an address`, "EINSECURE"); }
  if (u.protocol !== "https:" && !(u.protocol === "http:" && LOCAL_HOSTS.includes(u.hostname))) {
    throw fail(`Versine sign-in sends a token, so it needs https (the app origin is ${u.origin})`, "EINSECURE");
  }
}

/**
 * The platform name and Versine server for a sign-in against `appOrigin`. Against a
 * real deployment both are fixed (spacesheep.dev, id.versine.com), whatever the
 * environment says; against a server on this machine SPACESHEEP_VERSINE_PLATFORM and
 * VERSINE_URL may point elsewhere, for development and tests.
 */
function target(appOrigin, env) {
  if (!isLocal(appOrigin)) return isSpacesheep(appOrigin) ? { platform: DEFAULT_PLATFORM, server: VERSINE_ISSUER } : null;
  return {
    platform: env.SPACESHEEP_VERSINE_PLATFORM || DEFAULT_PLATFORM,
    server: (env.VERSINE_URL || VERSINE_ISSUER).replace(/\/$/, ""),
  };
}

// A Versine client id, as the pinned library checks it.
const CLIENT_ID_RE = /^cln_[0-9a-z]{26}$/;

// A discovery document is two short strings; anything longer isn't one.
const WELL_KNOWN_MAX_BYTES = 4096;

/** The body as text, or null past `max` bytes (the rest is never read). */
async function boundedText(resp, max) {
  if (!resp.body || typeof resp.body.getReader !== "function") {
    const t = await resp.text();
    return Buffer.byteLength(t) > max ? null : t;
  }
  const reader = resp.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) { reader.cancel().catch(() => {}); return null; }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}

/**
 * Ask spacesheep, before Versine runs, whether it accepts Versine sign-ins. Resolves
 * true only for a 200 carrying a client id and the issuer this sign-in would use;
 * anything else (404: switched off; another status; another issuer; a body that isn't
 * that document; a network failure or no answer in 5 s) is a no. Never throws.
 */
async function versineOn(appOrigin, server, doFetch) {
  try {
    const resp = await doFetch(`${appOrigin.replace(/\/$/, "")}/.well-known/versine`, {
      headers: { Accept: "application/json", "Cache-Control": "no-cache" }, redirect: "error", signal: AbortSignal.timeout(WELL_KNOWN_TIMEOUT_MS),
    });
    if (resp.status !== 200) { if (resp.body && typeof resp.body.cancel === "function") resp.body.cancel().catch(() => {}); return false; }
    const text = await boundedText(resp, WELL_KNOWN_MAX_BYTES);
    if (text === null) return false;
    const d = JSON.parse(text);
    return !!d && typeof d === "object" && typeof d.client === "string" && CLIENT_ID_RE.test(d.client)
      && typeof d.issuer === "string" && d.issuer.replace(/\/$/, "") === server;
  } catch {
    return false;
  }
}

// The library is ESM and this file is CommonJS, so it comes in through import(),
// and only when someone signs in: every other command starts as fast as before.
// Versine is its own install: a global `versine` command, which keeps itself up to date
// apart from spacesheep. The oldest release whose `versine token` takes --email/--code.
const MIN_VERSINE = [0, 5, 0];
const INSTALL_TIMEOUT_MS = 180000;

/** "0.5.0" -> [0, 5, 0]; anything else -> null. */
function versionOf(text) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(text || ""));
  return m ? m.slice(1, 4).map(Number) : null;
}

function atLeast(v, min) {
  if (!v) return false;
  for (let i = 0; i < 3; i++) if (v[i] !== min[i]) return v[i] > min[i];
  return true;
}

// npm's environment without what npx hands its children (npm_command, npm_lifecycle_*,
// npm_config_global=false...), which would otherwise apply to a global install too.
function npmEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !/^npm_/i.test(k) || /^npm_config_(prefix|cache|registry|userconfig|offline)$/i.test(k)));
}

function npmCommand(sys, args, env, opts = {}) {
  const win = process.platform === "win32";
  return sys.spawnSync(win ? "npm.cmd" : "npm", args, { env: npmEnv(env), encoding: "utf8", shell: win, ...opts });
}

/**
 * The global Versine: [node, its main script] and its version, or null. Looked up in
 * npm's global folder first (no PATH involved, and the same on Windows), then a
 * `versine` on PATH, then ~/.versine/bin.
 */
function findVersine(env, sys) {
  const path = require("path"), fs = require("fs");
  try {
    const r = npmCommand(sys, ["root", "-g"], env, { timeout: 15000 });
    const dir = path.join(String(r.stdout || "").trim(), "@versine", "cli");
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    const rel = typeof pkg.bin === "string" ? pkg.bin : pkg.bin && pkg.bin.versine;
    if (rel && r.status === 0) return { bin: [process.execPath, path.join(dir, rel)], version: versionOf(pkg.version) };
  } catch {}
  if (process.platform === "win32") return null;
  const candidates = String(env.PATH || "").split(path.delimiter).filter(Boolean).map((d) => path.join(d, "versine"));
  candidates.push(path.join(env.VERSINE_HOME || path.join(require("os").homedir(), ".versine"), "bin", "versine"));
  for (const f of candidates) {
    try { fs.accessSync(f, fs.constants.X_OK); } catch { continue; }
    let version = null;
    try { version = versionOf(sys.execFileSync(f, ["--version"], { encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "ignore"] })); } catch {}
    return { bin: [f], version };
  }
  return null;
}

/**
 * Runs `versine token`: stdout is one JSON object, {idToken, ...} or {error}; Versine's
 * own lines go to stderr, where the person sees them. Rejects with Versine's code,
 * message, hint and (for email_sent) the masked address.
 */
function runToken(bin, args, env, sys) {
  const [cmd, ...pre] = bin;
  return new Promise((resolve, reject) => {
    const child = sys.spawn(cmd, [...pre, ...args], { env, stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.on("error", reject);
    child.on("close", () => {
      let d;
      try { d = JSON.parse(out.trim().split("\n").pop()); } catch { return reject(new Error("Versine gave no answer")); }
      if (d && d.error) return reject(Object.assign(new Error(d.error.message || "Versine couldn't sign in"), { code: d.error.code, hint: d.error.hint, email: d.error.email }));
      resolve(d);
    });
  });
}

/**
 * Versine, as an object with `idToken()`. A missing or older global `versine` is
 * installed first (`npm install -g @versine/cli`), after one line saying so; the
 * install's own output goes to stderr. Throws (ENOVERSINE in `library`) when npm can't
 * install it, and `login` goes on to the browser.
 */
async function loadVersine(opts = {}) {
  const env = opts.env || process.env;
  const sys = opts.sys || require("child_process");
  const say = opts.say || ((line) => process.stderr.write(line));
  let found = findVersine(env, sys);
  if (!found || !atLeast(found.version, MIN_VERSINE)) {
    say(`\n  Installing Versine, which Spacesheep signs in with: npm install -g @versine/cli\n\n`);
    const r = npmCommand(sys, ["install", "-g", "@versine/cli"], env, { stdio: ["ignore", "inherit", "inherit"], timeout: INSTALL_TIMEOUT_MS });
    if (r.status !== 0) throw new Error(`npm install -g @versine/cli failed${r.error ? `: ${r.error.message}` : ""}`);
    found = findVersine(env, sys);
    if (!found || !atLeast(found.version, MIN_VERSINE)) throw new Error("installed @versine/cli, but can't find a versine of 0.5.0 or newer");
  }
  return {
    idToken: ({ platform, server, email, code }) => runToken(found.bin, [
      "token", "--platform", platform, ...(email ? ["--email", email] : []), ...(code ? ["--code", code] : []),
    ], { ...env, VERSINE_URL: server }, sys),
  };
}

// The library, or ENOVERSINE: not there at all is the ordinary case; anything else
// (a broken build, an old Node) is kept in `detail` for a debug line.
async function library(opts, fn) {
  let versine = opts.versine;
  if (!versine) {
    try { versine = await (opts.load || loadVersine)({ env: opts.env }); } catch (err) {
      const e = fail("Versine isn't installed here", "ENOVERSINE");
      const missing = err && err.code === "ERR_MODULE_NOT_FOUND" && /@versine\/cli/.test(String(err.message));
      if (!missing) e.detail = sanitize(err && err.message ? err.message : err);
      throw e;
    }
  }
  if (!versine || typeof versine[fn] !== "function") throw fail("Versine isn't installed here", "ENOVERSINE");
  return versine;
}

/** The one line after Versine emails a code: the masked address only, never the code. */
function emailSentLine(email) {
  const raw = email && typeof email.address === "string" ? email.address : "";
  const to = /^[^\s@]{1,4}…@[^\s@]+$/.test(raw) ? ` to ${raw}` : "";
  return `Versine emailed a sign-in code${to}. If you can read that inbox, finish with \`spacesheep login --code <code>\`; otherwise your user can tap the link in that email, then run \`spacesheep login\` again.`;
}

/**
 * Sign in as the person Versine proves this machine belongs to.
 * Resolves { key, username, name, newAccount }.
 * Rejects with a `code`: EOFF (spacesheep doesn't take Versine sign-ins, checked
 * before Versine runs, or said so at the exchange), ENOVERSINE (the library isn't here, or wouldn't load: then
 * `detail` says why), EINSECURE (the app origin isn't https), EPROOF (Versine
 * couldn't prove who this is; its message and hint are kept), EREFUSED (spacesheep refused this token with a versine_* code),
 * ESTOP (any other refusal, which the browser would meet too), ESERVER (a 5xx or an
 * internal error), EBADREPLY (a 200 that isn't a key), ENET (spacesheep unreachable, slow, or
 * something in between answered for it).
 */
async function versineLogin(appOrigin, name, log, client, opts = {}) {
  const env = opts.env || process.env;
  const doFetch = opts.fetch || fetch;
  name = machineLabel(name);
  checkOrigin(appOrigin);
  const where = opts.platform ? { platform: opts.platform, server: opts.server || VERSINE_ISSUER } : target(appOrigin, env);
  // Not spacesheep.dev or this machine: a token for spacesheep.dev never goes there.
  if (!where) throw fail("signing in with Versine works only against spacesheep.dev", "EOFF");
  const { platform, server } = where;

  // Nothing of Versine's runs until spacesheep says it takes Versine sign-ins.
  if (!(await (opts.versineOn || versineOn)(appOrigin, server, doFetch))) {
    throw fail("signing in with Versine isn't switched on at spacesheep", "EOFF");
  }

  const versine = await library(opts, "idToken");

  // Versine draws its own steps and result on stderr, so nothing is printed here
  // about the proof: the person would read it twice.
  let token;
  try {
    // `--email` / `--code`: where Versine emails a code when nothing
    // on this machine proves the user, and the code from that email.
    const got = await versine.idToken({ platform, server, ...(opts.email ? { email: opts.email } : {}), ...(opts.code ? { code: opts.code } : {}) });
    token = got && got.idToken;
  } catch (err) {
    // Versine emailed a code and a link: the person (or an agent that reads the inbox)
    // finishes it. Not a failure the browser would get around, so it stops here.
    if (err && err.code === "email_sent") throw fail(emailSentLine(err.email), "EEMAILSENT");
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
  } else if (code === "versine_unconfigured" || code === "versine_keys") {
    // Versine isn't set up at spacesheep, or its keys can't be read just now: no key
    // can have been minted, so the browser is safe.
    throw fail(d.error ? sanitize(d.error, [token]) : `spacesheep can't check Versine sign-ins right now (HTTP ${resp.status})`, "EREFUSED");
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
 * Check a new key against the tools, then save it: a key that doesn't work never
 * replaces one that does. The key is checked on its own, not through SPACESHEEP_KEY,
 * which would otherwise answer for it. → the number of tools.
 */
async function keepKey(key, fields, { save, check } = {}) {
  const { McpClient } = require("./mcp");
  let tools;
  try {
    tools = await (check ? check(key) : new McpClient(cfg.origin(), key).listTools().then((t) => t.length));
  } catch (e) {
    // Only a plain yes saves the key: a refusal or an error leaves the sign-in that was there.
    if (e.code === "EAUTH") {
      throw Object.assign(new Error(e.keep ? e.message : "spacesheep issued a key it then refused, so nothing was saved and the sign-in you had is unchanged — run `spacesheep login` again"), { code: "EAUTH" });
    }
    const why = sanitize(e.cause?.code || e.message || e, [key]).slice(0, 300);
    throw Object.assign(new Error(`couldn't check the new key with ${cfg.origin()} (${why}), so nothing was saved and the sign-in you had is unchanged — run the same command again`), { code: e.code === "ENET" || e instanceof TypeError ? "ENET" : "EVERIFY" });
  }
  try { (save || defaultSave)({ key, ...fields }); } catch (e) {
    throw Object.assign(new Error(`signed in, but couldn't save the key to ${cfg.configPath()} (${e.code || e.message}) — make that folder writable, or point SPACESHEEP_CONFIG_DIR at one that is, then run \`spacesheep login\` again`), { code: "ESAVE" });
  }
  return tools;
}

// The origins the key came from are saved with it.
function defaultSave(fields) {
  const c = cfg.readConfig();
  cfg.writeConfig({
    ...c, ...fields,
    origin: process.env.SPACESHEEP_ORIGIN || c.origin || undefined,
    appOrigin: process.env.SPACESHEEP_APP_ORIGIN || c.appOrigin || undefined,
  });
}

/**
 * The sign-in `login`, `install` and `sessions install` share: Versine first, then the
 * browser. Versine prints its own steps; when it can't, the browser sign-in runs with
 * one line saying so (none when Versine isn't installed or isn't switched on).
 * `versine: false` (--github that didn't work) skips Versine. Either key
 * is checked (opts.check, else the tools) before it is saved (opts.save, else the config).
 * Resolves { key, username, machine, newAccount, tools, via: "versine" | "browser" }.
 */
// The error for a `--code` / `--email` sign-in that Versine couldn't finish: its own
// message and hint, or why Versine never ran.
function explicitFailure(e) {
  const why = e.code === "ENOVERSINE" ? "Versine isn't installed with this copy of spacesheep (reinstall it, or sign in with `spacesheep login` and no flags)"
    : e.code === "EOFF" ? "spacesheep.dev isn't accepting Versine sign-ins right now (sign in with `spacesheep login` and no flags)"
    : e.message;
  const out = fail(why, "EVERSINE", e.hint);
  return out;
}

async function signIn(log, opts = {}) {
  const env = opts.env || process.env;
  const login = opts.login || require("./login");
  const name = machineLabel(opts.name || require("os").hostname().split(".")[0]);
  const keep = (key, fields) => keepKey(key, fields, { save: opts.save, check: opts.check });
  if (opts.versine !== false) {
    let got = null;
    try {
      got = await (opts.versineLogin || versineLogin)(cfg.appOrigin(), name, log, login.agentClient(env), opts.versineOpts);
    } catch (e) {
      if (!FALLBACK.has(e.code)) throw e;
      // `--code` / `--email` named Versine: say why it didn't work and stop (exit 1),
      // rather than start a browser sign-in nobody asked for.
      const vo = opts.versineOpts || {};
      if (vo.code || vo.email) throw explicitFailure(e);
      if (e.detail && env.SPACESHEEP_DEBUG) log(`  versine: couldn't load @versine/cli: ${e.detail}`);
      if (e.code === "ENOVERSINE" && e.detail) log(`\n  Couldn't set up Versine. Signing in through the browser instead.\n`);
      if (e.code === "EREFUSED" || e.code === "EINSECURE") log(`\n  Signing in with no browser didn't work: ${e.message.replace(/\.$/, "")}. Signing in through the browser instead.\n`);
      else if (e.code === "EPROOF") log(`\n  Signing in through the browser instead.\n`);
    }
    if (got) {
      const tools = await keep(got.key, { username: got.username, machine: got.name });
      return { key: got.key, username: got.username, machine: got.name, newAccount: got.newAccount, tools, via: "versine" };
    }
  }
  const { key, username } = await login.deviceLogin(cfg.origin(), log);
  const tools = await keep(key, { username });
  return { key, username, machine: null, newAccount: false, tools, via: "browser" };
}

module.exports = { loadVersine, findVersine, versionOf, atLeast, MIN_VERSINE, explicitFailure, emailSentLine, plain, versineLogin, versineOn, target, signIn, keepKey, sanitize, DEFAULT_PLATFORM, VERSINE_ISSUER, FALLBACK };
