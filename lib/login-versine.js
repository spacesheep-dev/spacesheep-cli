// `spacesheep login`, first try: sign in with no browser through Versine.
//
// Versine (an OpenID Connect provider for agents) proves who the person is from
// sign-ins already on this machine (git credentials, SSH keys, cloud CLIs) and hands
// back an ID token addressed to spacesheep alone. Those credentials never leave the
// machine and never reach spacesheep: spacesheep gets only the token, and trades it
// once for a key named after this machine.
//
// `@versine/cli` is an optional dependency. When npm skipped it (an old Node, a
// failed build, a copy of the CLI without node_modules) this fails with ENOVERSINE
// and `login` goes on to the browser as it always did.
"use strict";

const DEFAULT_PLATFORM = "spacesheep.dev";

function fail(message, code, hint) {
  const e = new Error(message); e.code = code;
  if (hint) e.hint = hint;
  return e;
}

// The library is ESM and this file is CommonJS, so it comes in through import(),
// and only when someone signs in: every other command starts as fast as before.
async function loadVersine() {
  return import("@versine/cli");
}

// A refusal's words come from the server; if they ever echo a secret back, it is
// cut out before the words reach a terminal.
function scrub(text, secrets) {
  let s = String(text || "");
  for (const v of secrets) if (v) s = s.split(v).join("[redacted]");
  return s;
}

/**
 * Sign in as the person Versine proves this machine belongs to.
 * Resolves { key, username, name, newAccount }.
 * Rejects with a `code`: ENOVERSINE (the library isn't here), EPROOF (Versine
 * couldn't prove who this is; its message and hint are kept), EOFF (spacesheep hasn't
 * switched this on), EREFUSED (spacesheep refused the token, in its own words),
 * ENET (spacesheep unreachable, or something in between answered for it).
 */
async function versineLogin(appOrigin, name, log, client, opts = {}) {
  const env = opts.env || process.env;
  const doFetch = opts.fetch || fetch;
  const platform = opts.platform || env.SPACESHEEP_VERSINE_PLATFORM || DEFAULT_PLATFORM;

  let versine = opts.versine;
  if (!versine) {
    try { versine = await (opts.load || loadVersine)(); } catch { versine = null; }
  }
  if (!versine || typeof versine.idToken !== "function") throw fail("Versine isn't installed here", "ENOVERSINE");

  // Versine draws its own steps and result on stderr, so nothing is printed here
  // about the proof: the person would read it twice.
  let token;
  try {
    if (typeof versine.configureNetwork === "function") versine.configureNetwork();
    const got = await versine.idToken({ platform });
    token = got && got.idToken;
  } catch (err) {
    throw fail(err && err.message ? String(err.message) : "Versine couldn't prove who this is", "EPROOF", err && err.hint);
  }
  if (typeof token !== "string" || !token) throw fail("Versine didn't return a token", "EPROOF");

  const origin = appOrigin.replace(/\/$/, "");
  let resp;
  try {
    resp = await doFetch(`${origin}/api/cli/versine/exchange`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(client ? { id_token: token, name, client } : { id_token: token, name }),
    });
  } catch (err) {
    throw fail(`could not reach ${appOrigin} (${err.cause?.code || err.message}) — allow spacesheep.dev and mcp.spacesheep.dev on this network, then run the same command again`, "ENET");
  }
  let d = {};
  try { d = await resp.json(); } catch {}
  if (!d || typeof d !== "object") d = {};

  if (resp.status === 404) throw fail("signing in with Versine isn't switched on at spacesheep yet", "EOFF");
  if (!resp.ok || typeof d.key !== "string" || !d.key) {
    // Only spacesheep's own JSON (it carries a `code`) is a verdict on the token; a
    // bare 401/403 or an HTML page is a proxy or a network allowlist in the way.
    if (!d.code) {
      throw fail(`got HTTP ${resp.status} from ${appOrigin}, but not from spacesheep — something between this machine and the server (a proxy or a network allowlist) refused the request; allow spacesheep.dev and mcp.spacesheep.dev, then try again`, "ENET");
    }
    const words = d.error ? scrub(d.error, [token, d.key]) : `spacesheep refused the sign-in (HTTP ${resp.status})`;
    throw fail(words, "EREFUSED");
  }
  return { key: d.key, username: d.username || null, name: d.name || name, newAccount: !!d.new_account };
}

module.exports = { versineLogin, DEFAULT_PLATFORM };
