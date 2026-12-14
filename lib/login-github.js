// `spacesheep login --github`: sign in with no browser, by proving a GitHub account.
//
// A coding agent can't press Approve in a browser, but it usually has a GitHub token
// (`gh` is signed in, or GH_TOKEN is set). That token is NEVER sent to spacesheep.
// Instead: spacesheep hands out a one-time word, this posts it as a secret gist with
// the token, and sends spacesheep the gist's id. spacesheep reads the gist from GitHub
// and sees who owns it. The gist is deleted straight away.
//
// The account that comes of it belongs to the GitHub account, not to a person's email,
// until a person opens the claim link this prints and takes its spaces over.
"use strict";
const { execFile } = require("child_process");

const GITHUB_API = "https://api.github.com";
const WORD_RE = /^ssg_[a-f0-9]{32}$/;
const GIST_RE = /^[a-f0-9]{20,40}$/;
const FILE_RE = /^[\w.-]{1,80}$/;

function fail(message, code) { const e = new Error(message); e.code = code; return e; }

// The token `gh` holds, asked of `gh` itself: its config file moved into the system
// keychain on most machines, so reading a file would miss it.
function ghAuthToken() {
  return new Promise((resolve) => {
    execFile("gh", ["auth", "token"], { timeout: 5000, shell: false, windowsHide: true }, (err, stdout) => {
      resolve(err ? "" : String(stdout || "").trim());
    });
  });
}

// GH_TOKEN wins, as it does for `gh` itself; then GITHUB_TOKEN; then `gh`'s own.
async function githubToken(env, askGh = ghAuthToken) {
  const fromEnv = String(env.GH_TOKEN || env.GITHUB_TOKEN || "").trim();
  if (fromEnv) return fromEnv;
  return (await askGh()) || "";
}

async function spacesheep(appOrigin, path, body) {
  let resp;
  try {
    resp = await fetch(`${appOrigin.replace(/\/$/, "")}${path}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
  } catch (err) {
    throw fail(`could not reach ${appOrigin} (${err.cause?.code || err.message}) — allow spacesheep.dev and mcp.spacesheep.dev on this network, then run the same command again`, "ENET");
  }
  let data = {};
  try { data = await resp.json(); } catch {}
  return { resp, data };
}

// One call to GitHub with the token. Only ever api.github.com (or the test's stand-in):
// the address is a constant, never something a server answered.
async function github(api, token, method, path, body) {
  let resp;
  try {
    resp = await fetch(`${api}${path}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json", "User-Agent": "spacesheep-cli", "X-GitHub-Api-Version": "2022-11-28",
        Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    throw fail(`could not reach GitHub (${err.cause?.code || err.message})`, "EGIST");
  }
  let data = {};
  try { data = await resp.json(); } catch {}
  return { resp, data };
}

/**
 * Sign in as the GitHub account the local token belongs to.
 * Resolves { key, username, name, github, claimUrl, newAccount }.
 * Rejects with a `code`: ENOGH (no GitHub token here), EOFF (spacesheep hasn't switched
 * this on), EGIST (the token can't make a gist), EREFUSED (spacesheep refused the
 * proof, in its own words), ENET (spacesheep unreachable).
 */
async function githubLogin(appOrigin, name, log, client, opts = {}) {
  const env = opts.env || process.env;
  const api = opts.githubApi || GITHUB_API;
  const token = await githubToken(env, opts.askGh);
  if (!token) throw fail("no GitHub token on this machine (`gh auth status` shows none, and GH_TOKEN isn't set)", "ENOGH");

  const start = await spacesheep(appOrigin, "/api/cli/github/start", client ? { client } : {});
  if (start.resp.status === 404) throw fail("signing in with GitHub isn't switched on at spacesheep yet", "EOFF");
  const word = start.data.word, file = start.data.file;
  if (!start.resp.ok || !WORD_RE.test(String(word)) || !FILE_RE.test(String(file))) {
    throw fail(start.data.error || `spacesheep didn't start the sign-in (HTTP ${start.resp.status})`, start.data.code ? "EREFUSED" : "ENET");
  }

  log("  Proving the GitHub account with a one-time secret gist (the token stays on this machine)…");
  const made = await github(api, token, "POST", "/gists", {
    description: "spacesheep sign-in proof (deleted right away; safe to delete)",
    public: false,
    files: { [file]: { content: word } },
  });
  const gist = String(made.data.id || "");
  if (!made.resp.ok || !GIST_RE.test(gist)) {
    throw fail(`this GitHub token can't create a gist (HTTP ${made.resp.status}${made.data.message ? `: ${String(made.data.message).slice(0, 80)}` : ""}) — it needs the "gist" scope`, "EGIST");
  }

  let finish;
  try {
    finish = await spacesheep(appOrigin, "/api/cli/github/finish", client ? { word, gist, name, client } : { word, gist, name });
  } finally {
    // The proof is spent either way. A gist that outlives it proves nothing (the word
    // works once, for two minutes), but nobody wants litter in their account.
    const gone = await github(api, token, "DELETE", `/gists/${gist}`).catch(() => null);
    if (!gone || (gone.resp.status !== 204 && gone.resp.status !== 404)) log(`  (Couldn't delete the proof gist ${gist}; it is safe to delete by hand.)`);
  }
  const d = finish.data;
  if (!finish.resp.ok || !d.key) {
    if (!d.code) throw fail(`got HTTP ${finish.resp.status} from ${appOrigin}, but not from spacesheep — a proxy or a network allowlist refused the request`, "ENET");
    throw fail(d.error || `spacesheep refused the sign-in (HTTP ${finish.resp.status})`, "EREFUSED");
  }
  return {
    key: d.key, username: d.username || null, name: d.name || name,
    github: String(d.github || ""), claimUrl: typeof d.claim_url === "string" ? d.claim_url : null, newAccount: !!d.new_account,
  };
}

module.exports = { githubLogin, githubToken, GITHUB_API };
