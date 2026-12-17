// Device-code login against the server's /cli/start + /cli/poll (the same flow
// `npx spacesheep-skill` uses). Approval happens in the browser on spacesheep.dev;
// the key is delivered once through KV and never typed.
"use strict";
const { spawn } = require("child_process");

// The link comes from the server's answer, so it is checked before any program is
// started with it: an http(s) address only, passed as one argument and never through
// a shell (Windows used `cmd /c start`, where an `&` in the address ran a command).
function browserCommand(url, platform) {
  let u;
  try { u = new URL(String(url)); } catch { return null; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const href = u.href;
  if (platform === "darwin") return { cmd: "open", args: [href] };
  if (platform === "win32") return { cmd: "rundll32", args: ["url.dll,FileProtocolHandler", href] };
  return { cmd: "xdg-open", args: [href] };
}

function openBrowser(url) {
  const run = browserCommand(url, process.platform);
  if (!run) return false;
  try {
    const child = spawn(run.cmd, run.args, { stdio: "ignore", detached: true, shell: false });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch { return false; }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// What a login start tells the server: the streams-only ask when there is one, and
// which agent ran the command when its environment says so. The server counts starts
// per agent beside sign-ins, which is how a sign-in nobody finished is seen at all.
function startAsk(ask, env) {
  const client = agentClient(env || {});
  if (!ask && !client) return undefined;
  return client ? { ...(ask || {}), client } : ask;
}

async function deviceLogin(origin, log, ask) {
  // `ask` = { scope: "stream", name } for a streams-only key; the approval page says so.
  const body = startAsk(ask, process.env);
  const resp = await fetch(`${origin}/cli/start`, body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : { method: "POST" });
  if (!resp.ok) throw new Error(`could not start login (HTTP ${resp.status})`);
  const { user_code, device_code, authorize_url, interval, expires_in } = await resp.json();
  log(`\n  Verification code:  ${user_code}`);
  log(`  Opening your browser to approve…`);
  if (!openBrowser(authorize_url)) log(`  Couldn't open a browser.`);
  log(`  If it doesn't open, visit:\n    ${authorize_url}\n`);
  log(`  Waiting for approval…`);
  const deadline = Date.now() + (expires_in || 600) * 1000;
  const pollMs = Math.max(1, interval || 2) * 1000;
  while (Date.now() < deadline) {
    await sleep(pollMs);
    let data;
    try {
      const r = await fetch(`${origin}/cli/poll?code=${encodeURIComponent(user_code)}&device=${encodeURIComponent(device_code)}`);
      data = await r.json();
      // The status only: an authorized answer carries the key.
      if (process.env.SPACESHEEP_DEBUG) log(`  poll: ${data && typeof data.status === "string" ? data.status.slice(0, 20) : "?"}`);
    } catch { continue; }
    if (data.status === "authorized") {
      // An approval without a key is not a sign-in: nothing is saved over the old one.
      if (typeof data.key !== "string" || !/^ss_[A-Za-z0-9_-]{16,200}$/.test(data.key)) throw new Error("the approval came back without a key — nothing was saved; run `spacesheep login` again");
      // The username is printed and saved: the same check as Versine's, the key included.
      const { plain } = require("./login-versine");
      const username = plain(data.username, 64, [data.key]);
      return { key: data.key, username: username && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(username) ? username : null };
    }
    if (data.status === "expired") throw new Error("the login request expired before it was approved");
    if (data.status === "denied") throw new Error("the login request was denied");
    if (data.status === "failed") throw new Error(data.error || "approval failed");
  }
  throw new Error("timed out waiting for approval");
}


// `spacesheep connect <ss_key> [name]` — sign a machine in without a browser.
// The pasted key is used ONCE, to ask the app for a child key named after this
// machine; the child is what gets stored. The pasted key never lands on disk, so
// the person can revoke it after the rollout and every machine keeps working, and
// the Settings list shows one row per machine, revocable on its own.
async function connectWithKey(appOrigin, parentKey, name, log, scope) {
  const resp = await fetch(`${appOrigin.replace(/\/$/, "")}/api/account/keys/connect`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${parentKey}` },
    // scope: undefined = a full key, "ingest" = sessions-only, "stream" = streams-only.
    body: JSON.stringify(scope ? { name, scope } : { name }),
  });
  let data = {};
  try { data = await resp.json(); } catch {}
  if (resp.status === 401 || resp.status === 403) {
    // Only spacesheep's own JSON (it carries a `code`) is a verdict on the key; a
    // bare 401/403 is a proxy or a network allowlist in the way.
    if (!data.code) {
      const e = new Error(`got HTTP ${resp.status} from ${appOrigin}, but not from spacesheep — something between this machine and the server (a proxy or a network allowlist) refused the request; allow spacesheep.dev and mcp.spacesheep.dev, then try again`);
      e.code = "ENET"; throw e;
    }
    const e = new Error(data.error || "the server rejected that key — create one at https://spacesheep.dev/settings/api-keys#create");
    e.code = "EAUTH"; throw e;
  }
  if (!resp.ok || !data.key) throw new Error(data.error || `could not connect (HTTP ${resp.status})`);
  log(`  Key for ${name} created${data.username ? ` for @${data.username}` : ""}.`);
  return { key: data.key, username: data.username || null };
}

// `spacesheep login --code ssc_…` — the code from the personal prompt on
// spacesheep.dev/start. The person approved it by being signed in when they copied
// it, so there is nothing to open and nothing to wait for: the code is traded for a
// key of this machine's own, once. The code itself is never stored.
const SETUP_CODE_RE = /^ssc_[a-f0-9]{32}$/;

// Which agent ran the command, from the environment each one sets for the commands
// it runs, so the page can say "Connected · Claude Code on <machine>". A guess the
// server checks against its own list; nothing else is read or sent.
function agentClient(env) {
  if (env.CLAUDECODE === "1" || env.CLAUDE_CODE_ENTRYPOINT) return "claude-code";
  if (env.CODEX_SANDBOX || env.CODEX_SANDBOX_NETWORK_DISABLED || env.CODEX_THREAD_ID) return "codex";
  if (env.CURSOR_AGENT || env.CURSOR_TRACE_ID) return "cursor";
  if (env.GEMINI_CLI) return "gemini-cli";
  if (env.ANTIGRAVITY_AGENT || env.TERM_PROGRAM === "Antigravity") return "antigravity";
  return undefined;
}

async function redeemCode(appOrigin, code, name, log, client) {
  const clean = String(code || "").trim();
  if (!SETUP_CODE_RE.test(clean)) {
    throw new Error("that isn't a setup code (they look like ssc_ and 32 letters and digits) — copy the prompt again at https://spacesheep.dev/start, or run `spacesheep login`");
  }
  let resp;
  try {
    resp = await fetch(`${appOrigin.replace(/\/$/, "")}/api/cli/redeem`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(client ? { code: clean, name, client } : { code: clean, name }),
    });
  } catch (err) {
    const e = new Error(`could not reach ${appOrigin} (${err.cause?.code || err.message}) — allow spacesheep.dev and mcp.spacesheep.dev on this network, then run the same command again`);
    e.code = "ENET"; throw e;
  }
  let data = {};
  try { data = await resp.json(); } catch {}
  if (!resp.ok || !data.key) {
    // Only spacesheep's own JSON (it carries a `code`) is a verdict on the code; a
    // bare error is a proxy or a network allowlist in the way.
    if (!data.code) {
      const e = new Error(`got HTTP ${resp.status} from ${appOrigin}, but not from spacesheep — something between this machine and the server (a proxy or a network allowlist) refused the request; allow spacesheep.dev and mcp.spacesheep.dev, then try again`);
      e.code = "ENET"; throw e;
    }
    const e = new Error(data.error || `could not sign in with that code (HTTP ${resp.status})`);
    e.code = data.code === "key_cap" ? "EKEYCAP" : "EAUTH"; throw e;
  }
  log(`  Key for ${data.name || name} created${data.username ? ` for @${data.username}` : ""}.`);
  return { key: data.key, username: data.username || null, name: data.name || name };
}

module.exports = { deviceLogin, startAsk, connectWithKey, redeemCode, agentClient, openBrowser, browserCommand, SETUP_CODE_RE };
