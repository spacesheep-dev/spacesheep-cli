// `spacesheep install`: connect every coding harness on this machine to spacesheep
// at once — sign the machine in (once), point each harness's MCP config at the
// bridge (`spacesheep mcp`, which uses that one key), and put the /sheep skill where
// each harness reads skills. `--ssh host` does the same on other machines from here.
//
// Before this, each harness connected on its own: one sign-in per harness per
// machine. Eleven machines with five harnesses each was about fifty (2026-10-14).
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const cfg = require("./config");
const { McpClient } = require("./mcp");
const H = require("./harnesses");
const S = require("./skills");
const O = require("./official");

const machineName = (opts) => String(opts.name || os.hostname().split(".")[0] || "machine").slice(0, 60);
const real = (p) => { try { return fs.realpathSync(p); } catch (_) { return p; } };

function readStdin() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve("");
    let buf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (d) => { if (buf.length < 4096) buf += d; });
    process.stdin.on("end", () => resolve(buf));
  });
}

/** Proves a key opens the tools, strictly (lib/mcp.js verifyTools). → number of tools. */
async function checkKey(key, origins = cfg.snapshot()) {
  try {
    return await new McpClient(origins.mcp, key).verifyTools();
  } catch (e) {
    if (/\b403\b|insufficient_scope/.test(e.message)) {
      throw Object.assign(new Error("this machine's key can't use the tools (a streams-only or sessions-only key). Sign in with a full key: `spacesheep login`, then run install again"), { code: "EAUTH", keep: true });
    }
    throw e;
  }
}

/**
 * This machine's key: the one it holds, or a new one from --key / --code / Versine /
 * the browser. A new key is checked once, before it is saved, and `tools` carries
 * that check's answer so run() doesn't ask again (a second check that failed would
 * leave the old sign-in replaced and the install stopped). The origins are taken
 * once, here, and the key is issued, checked and saved with those.
 */
async function ensureKey(opts, log) {
  const { connectWithKey, redeemCode, agentClient } = require("./login");
  const { keepKey } = require("./login-versine");
  const origins = cfg.snapshot();
  const keep = (key, fields) => keepKey(key, fields, { check: checkKey, origins });
  const name = machineName(opts);
  if (opts.key === "-") {
    // From another machine's `install --ssh`: a key already minted for this one.
    const key = cfg.cleanKey(await readStdin());
    if (!key.startsWith("ss_")) throw new Error("--key - reads an ss_ key from stdin, and none came");
    // Whose key this is isn't known here: a username saved for the key it replaces
    // would be a claim about this one, so it goes.
    const tools = await keep(key, { username: undefined, machine: name });
    return { key, tools, how: "key from stdin" };
  }
  if (opts.key) {
    const parent = cfg.cleanKey(opts.key);
    if (!parent.startsWith("ss_")) throw new Error("--key takes an ss_ key (create one at https://spacesheep.dev/settings/api-keys#create)");
    const { key, username } = await connectWithKey(origins.app, parent, name, log);
    // Checked before it is saved, so a key that doesn't work never replaces one that does.
    const tools = await keep(key, { username, machine: name });
    return { key, username, tools, how: `a key of its own, "${name}"` };
  }
  if (opts.code !== undefined) {
    const { key, username, name: saved } = await redeemCode(origins.app, opts.code, name, log, agentClient(process.env));
    const tools = await keep(key, { username, machine: saved });
    return { key, username, tools, how: `a key of its own, "${saved}"` };
  }
  const have = cfg.resolveKey();
  if (have) return { key: have.key, username: cfg.readConfig().username, how: have.source === "env" ? "the key in SPACESHEEP_KEY" : "the key it already had" };
  // `--no-login` (what --ssh asks first): say so rather than start a sign-in.
  if (opts.noLogin) throw Object.assign(new Error("this machine isn't signed in to spacesheep"), { code: "EAUTH" });
  // An agent's shell is not a terminal, and the device flow works there: it prints
  // one link for the person to approve. Only CI, where nobody can, is refused.
  if (process.env.CI) {
    throw Object.assign(new Error("this machine isn't signed in. In CI, set SPACESHEEP_KEY (spacesheep.dev/settings/api-keys#create), or pass --key ss_…"), { code: "EAUTH" });
  }
  // Versine first, then the browser, as `spacesheep login` does (lib/login-versine.js).
  const got = await require("./login-versine").signIn(log, { name, check: checkKey, origins });
  if (got.via === "versine") return { key: got.key, username: got.username, tools: got.tools, how: `a key of its own from Versine, "${got.machine}"` };
  return { key: got.key, username: got.username, tools: got.tools, how: "the browser" };
}

/**
 * The command every harness will run. A global install's own path survives
 * updates; a copy npx unpacked into its cache does not (npx cleans it), and
 * running npx on every harness start costs a registry check and fails offline.
 * So a run from npx copies the CLI (~300 KB, without node_modules) into the config
 * folder and points the harnesses there. The bridge needs no dependency; the copy
 * just can't sign in through Versine, so its `login` uses the browser.
 */
function stableCommand({ dryRun = false, script = process.argv[1] } = {}) {
  const { stableNode } = require("./memory");
  const p = real(script);
  const viaNpx = /[\\/]_npx[\\/]/.test(p) || /[\\/]\.npm[\\/]/.test(p);
  if (!viaNpx) return { argv: [stableNode(), p, "mcp"], copied: null };
  const root = path.resolve(path.dirname(p), "..");
  const dest = path.join(cfg.configDir(), "cli");
  if (!dryRun) {
    const tmp = `${dest}.${process.pid}.tmp`;
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });
    for (const part of ["bin", "lib", "package.json", "LICENSE"]) {
      const from = path.join(root, part);
      if (fs.existsSync(from)) fs.cpSync(from, path.join(tmp, part), { recursive: true });
    }
    fs.rmSync(dest, { recursive: true, force: true });
    fs.renameSync(tmp, dest);
  }
  return { argv: [stableNode(), path.join(dest, "bin", "spacesheep.js"), "mcp"], copied: dest };
}

function claudeVersion() {
  try {
    const out = require("child_process").execFileSync("claude", ["--version"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] });
    return (/(\d+\.\d+\.\d+)/.exec(out) || [])[1] || null;
  } catch (_) { return null; }
}
const atLeast = (v, min) => { const a = v.split(".").map(Number), b = min.split(".").map(Number); for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i]; return true; };

/** Which harnesses to touch: --only names them (else every one on this machine),
 *  and --skip takes some out — one Claude home by its folder name included. */
function chosen(all, opts = {}) {
  const words = (v) => [].concat(v || []).flatMap((x) => String(x).split(",")).map((x) => x.trim().toLowerCase()).filter(Boolean);
  const only = words(opts.only);
  const skip = words(opts.skip).filter((w) => !O.isOfficialWord(w));   // a skill's name, not a harness's
  for (const [flag, list] of [["--only", only], ["--skip", skip]]) {
    const unknown = list.filter((w) => !all.some((h) => H.matches(h, w)));
    if (unknown.length) throw new Error(`${flag}: no harness called ${unknown.join(", ")} (known: ${[...new Set(all.filter((h) => h.present || !h.id.includes(":")).map((h) => h.id))].join(", ")}${flag === "--skip" ? `; or a skill: ${O.OFFICIAL.map(O.slugOf).join(", ")}` : ""})`);
  }
  return all.filter((h) => (only.length ? only.some((w) => H.matches(h, w)) : h.present) && !skip.some((w) => H.matches(h, w)));
}
/** The skill targets for the same choice (a target has the id of its harness). */
function chosenSkills(targets, opts = {}) {
  const words = (v) => [].concat(v || []).flatMap((x) => String(x).split(",")).map((x) => x.trim().toLowerCase()).filter(Boolean);
  const only = words(opts.only);
  const skip = words(opts.skip).filter((w) => !O.isOfficialWord(w));
  const asH = (t) => ({ id: t.id, label: t.harness });
  return targets.filter((t) => (!only.length || only.some((w) => H.matches(asH(t), w))) && !skip.some((w) => H.matches(asH(t), w)));
}

/** The official skills, for the same choice of harnesses, `--skip design` taken out. */
async function officialSkills(opts, key, { dryRun, only = false } = {}) {
  const skip = [].concat(opts.skip || []).flatMap((x) => String(x).split(",")).map((x) => x.trim().toLowerCase());
  const names = O.namesAfterSkip(skip);
  const targets = O.officialTargets(chosenSkills(S.skillTargets(), opts));
  if (!names.length || !targets.length) return [];
  const st = O.store({ origin: cfg.origin(), configDir: cfg.configDir(), key, version: require("../package.json").version, cache: !dryRun });
  const go = () => O.installOfficial(targets, { st, names, dryRun, only, stageDir: path.join(cfg.configDir(), "skills-stage") });
  if (dryRun) return go();
  // One at a time on this machine: install waits for a refresh or an uninstall to end; a refresh
  // (`only`) finds one running and leaves it, as the next harness start tries again.
  const held = await O.withLock(cfg.configDir(), go, { wait: only ? 0 : 120000 });
  if (held.busy) {
    // A refresh leaves it for the next harness start, and says why (`--quiet` hides it, as all else).
    if (only) { O.logRefreshSkip(cfg.configDir(), O.lockAdvice(held)); return [{ skill: "official skills", harness: "", action: "skipped", error: O.lockAdvice(held) }]; }
    throw new Error(O.lockAdvice(held));
  }
  if (held.value.some((r) => !r.error)) O.markChecked(cfg.configDir());
  return held.value;
}

const pad = (s, n) => (s + " ".repeat(n)).slice(0, Math.max(n, s.length));
const MARKS = { added: "✓", replaced: "✓", updated: "✓", unchanged: "·", removed: "✓", skipped: "!" };

function describe(r) {
  if (r.error) return r.error;
  if (r.note) return r.note;
  if (r.action === "replaced") return `replaced ${r.replaced.map((n) => `"${n}"`).join(", ")} (it signed in on its own)`;
  if (r.action === "updated") return `updated${r.from ? ` from ${r.from}` : ""}`;
  if (r.action === "unchanged") return "already set up";
  return r.action;
}

async function run(opts, log, out) {
  if (opts.ssh) return viaSsh(opts, log);
  const dryRun = !!opts.dryRun;
  const k = await ensureKey(opts, log);
  const tools = k.tools !== undefined ? k.tools : await checkKey(k.key);
  const who = k.username || cfg.readConfig().username;
  const machine = cfg.readConfig().machine || machineName(opts);
  const cmd = stableCommand({ dryRun });
  const all = H.harnesses();
  const url = `${String(cfg.origin()).replace(/\/$/, "")}/mcp`;
  const results = (opts.target ? [opts.target(all)] : chosen(all, opts)).map((h) => H.install(h, cmd.argv, { dryRun, url, exact: !!opts.add }));
  // `mcp add`: the one entry asked for is the whole job, so one that couldn't be written
  // (a config that isn't plain JSON or TOML, a file it can't write) is a failure.
  const failed = opts.add && results.find((r) => r.action === "skipped");
  if (failed) {
    const why = failed.error || "it wasn't written";
    if (opts.json) {
      out({ ok: false, error: { code: "install_failed", message: why }, harness: failed });
      process.exitCode = 1;
      return;
    }
    throw Object.assign(new Error(`couldn't add spacesheep to ${failed.harness} (${failed.file}): ${why}. Nothing else was changed; fix that file, then run \`spacesheep mcp add ${opts.add.word}\` again`), { code: "EINSTALL" });
  }
  let skills = [];
  let skillError = null;
  let skillText = "";
  if (!opts.noSkill) {
    try { skillText = await S.fetchSkill(cfg.appOrigin()); skills = S.installSkills(skillText, chosenSkills(S.skillTargets(), opts), { dryRun }); }
    catch (e) { skillError = e.message; }
  }
  // The official skills beside /sheep (official.js), so the harness's own picker finds them.
  let official = [];
  if (!opts.noSkill) {
    try { official = await officialSkills(opts, k.key, { dryRun }); }
    catch (e) { official = [{ skill: "official skills", harness: "", action: "skipped", error: e.message }]; }
  }
  const missing = opts.only || opts.target ? [] : all.filter((h) => !h.present && !h.id.includes(":") && !/older config/.test(h.label));
  if (opts.json) return out({ machine, username: who || null, tools, command: cmd.argv, copied: cmd.copied, dry_run: dryRun, harnesses: results, skills, skill_error: skillError, official_skills: official, not_found: missing.map((h) => h.id) });

  log(`\n  ${dryRun ? "Would connect" : "Connected"} this machine${who ? ` (@${who}` : " ("}${machine ? ` on "${machine}"` : ""}) with ${k.how} — ${tools} tools.`);
  log(`  The agents below run: ${cmd.argv.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ")}`);
  log(`  (Claude Code connects by URL instead, signed in by the same command's \`mcp headers\`.)\n`);
  const w = Math.max(12, ...results.map((r) => r.harness.length));
  for (const r of results) log(`    ${MARKS[r.action] || "·"} ${pad(r.harness, w)}  ${pad(r.file, 34)}  ${describe(r)}`);
  if (!results.length) log("    (no coding harness found on this machine — install one, then run this again)");
  if (missing.length) log(`\n  Not on this machine: ${missing.map((h) => h.label).join(", ")}`);
  if (skillError) log(`\n  ! /sheep skill not installed: ${skillError}`);
  else if (skills.length) {
    log(`\n  /sheep skill ${S.versionOf(skillText) || ""}`.trimEnd());
    for (const s of skills) log(`    ${s.error ? "!" : s.note ? "·" : MARKS[s.action] || "·"} ${pad(s.harness, w)}  ${pad(s.file || "", 34)}  ${describe(s)}`);
  }
  if (official.length) {
    log(`\n  Official skills (the harness picks them by their description)`);
    const sw = Math.max(...official.map((s) => s.skill.length));
    for (const s of official) log(`    ${s.error ? "!" : MARKS[s.action] || "·"} ${pad(s.skill, sw)}  ${pad(s.harness, w)}  ${pad(s.file || "", 30)}  ${s.error || `${describe(s)} ${s.version || ""}`.trim()}`);
  }
  // The plugin's own copy of the server stands down for one with the same URL, in
  // Claude Code 2.1.71 and newer; an older one would list every tool twice.
  const plugin = H.claudeDirs(os.homedir(), process.env).some((d) => S.pluginEnabled(d));
  if (plugin && results.some((r) => r.id.startsWith("claude-code") && r.action !== "skipped")) {
    const v = claudeVersion();
    if (v && !atLeast(v, "2.1.71")) log(`\n  ! Claude Code ${v} lists the spacesheep plugin's tools beside these ones. Update it (2.1.71 or newer), and the plugin's copy steps aside.`);
    else log(`\n  The spacesheep plugin keeps its /sheep and /talk; its own copy of the server steps aside for this one.`);
  }
  if (cmd.copied) log(`\n  The CLI was copied to ${cmd.copied.replace(os.homedir(), "~")} for the harnesses to run (npx clears its own cache).`);
  if (opts.add) {
    log(`\n  ${dryRun ? "Nothing was written (--dry-run)." : `${opts.add.fresh} shows the tools.`}\n`);
    return;
  }
  log(`\n  ${dryRun ? "Nothing was written (--dry-run)." : "Restart open harnesses (or reconnect: /mcp in Claude Code) to pick it up."}`);
  log(`  Other machines: run \`npx -y spacesheep@latest install\` on each, or from here: \`spacesheep install --ssh host1,host2\`\n`);
}

// `mcp add <agent>`: the agents `mcp add` names, the harness each is, and what picks up
// the new entry.
// Each names one harness exactly: the agent's active config (CLAUDE_CONFIG_DIR, else
// ~/.claude; CODEX_HOME, else ~/.codex), never every Claude home on the machine.
const activeClaude = (all, env = process.env, home = os.homedir()) => {
  const dir = path.resolve(env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"));
  return all.find((h) => h.kind === "claude" && path.resolve(h.dir) === dir);
};
const activeCodex = (all) => all.find((h) => h.id === "codex");
const ADD = {
  codex: { word: "codex", pick: activeCodex, fresh: "A new Codex task" },
  claude: { word: "claude", pick: activeClaude, fresh: "A new Claude Code session" },
  "claude-code": { word: "claude", pick: activeClaude, fresh: "A new Claude Code session" },
};

/**
 * `spacesheep mcp add codex|claude`: one `spacesheep` entry in that agent's config, on
 * the key `login` saved. Codex runs the CLI's local MCP server (`spacesheep mcp`), Claude
 * Code connects by URL with a headersHelper that prints the key: either way no browser
 * and no OAuth. It never signs in: with no key it stops and says to run `login` first.
 * What install does for one agent, without the skills.
 */
async function add(opts, log, out) {
  const which = String(opts._[1] || "").trim().toLowerCase();
  const a = ADD[which];
  if (!a) throw Object.assign(new Error("usage: spacesheep mcp add codex | claude"), { code: "EUSAGE" });
  if (!cfg.resolveKey()) {
    throw Object.assign(new Error(`this computer isn't signed in to spacesheep: run \`npx spacesheep login\` first, then \`npx spacesheep mcp add ${which}\``), { code: "EAUTH" });
  }
  const target = (all) => {
    const h = a.pick(all);
    if (!h) throw Object.assign(new Error(`couldn't find ${which}'s config on this machine`), { code: "EINSTALL" });
    return h;
  };
  return run({ ...opts, target, only: undefined, skip: undefined, ssh: undefined, key: undefined, code: undefined, noSkill: true, noLogin: true, add: a }, log, out);
}

/** `install --ssh a,b`: run install on each machine from here. A machine that is
 *  already signed in keeps its key; only one that isn't gets a key minted here for
 *  it, sent on stdin so it never shows on a screen or in a process list. */
async function viaSsh(opts, log) {
  const { connectWithKey } = require("./login");
  const have = cfg.resolveKey();
  const hosts = [].concat(opts.ssh).flatMap((h) => String(h).split(",")).map((h) => h.trim()).filter(Boolean);
  for (const h of hosts) if (!/^[A-Za-z0-9._@:-]+$/.test(h)) throw new Error(`--ssh takes host or user@host names (got "${h}")`);
  const spec = opts.package || "spacesheep@latest";
  if (!/^[\w@./:#-]+$/.test(spec)) throw new Error("--package takes an npm spec such as spacesheep@latest or github:spacesheep-dev/spacesheep-cli#v1.32.2");
  const clean = (v) => [].concat(v || []).join(",").replace(/[^\w,:.-]/g, "");
  const extra = [opts.noSkill ? "--no-skill" : "", opts.dryRun ? "--dry-run" : "", opts.only ? `--only ${clean(opts.only)}` : "", opts.skip ? `--skip ${clean(opts.skip)}` : ""].filter(Boolean).join(" ");
  // A login shell, so a node from nvm / Homebrew is on PATH; no node at all is said plainly.
  const remoteCmd = (args) => {
    const inner = `command -v npx >/dev/null 2>&1 || { echo "  ✗ no Node.js on $(hostname): install Node 20 or newer (https://nodejs.org), then run this again" >&2; exit 127; }; npx -y ${spec} install ${args}`;
    return `if command -v bash >/dev/null 2>&1; then exec bash -lc '${inner}'; else exec sh -lc '${inner}'; fi`;
  };
  const ssh = (host, args, input) => new Promise((resolve) => {
    const p = spawn("ssh", [host, remoteCmd(args)], { stdio: [input ? "pipe" : "ignore", "inherit", "inherit"] });
    p.on("error", (e) => { log(`  ✗ ssh: ${e.message}`); resolve(1); });
    p.on("close", (code) => resolve(code));
    if (input) p.stdin.end(input + "\n");
  });
  const failed = [];
  for (const host of hosts) {
    const name = host.replace(/^.*@/, "").split(".")[0].slice(0, 60);
    log(`\n  ── ${host} ──`);
    // First with the key it already has, if any; exit 3 means it has none.
    let code = await ssh(host, `--no-login ${extra}`.trim());
    if (code === 3) {
      if (!have) { log(`  ✗ ${host} isn't signed in, and neither is this machine to make it a key: run install here first`); failed.push(host); continue; }
      if (opts.dryRun) { log(`  · ${host} isn't signed in: a real run makes it a key of its own, "${name}"`); continue; }
      let key;
      try { ({ key } = await connectWithKey(cfg.appOrigin(), have.key, name, () => {})); }
      catch (e) { log(`  ✗ couldn't make a key for ${host}: ${e.message}`); failed.push(host); continue; }
      log(`  ${host} wasn't signed in: made it a key of its own, "${name}"`);
      code = await ssh(host, `--key - --name ${name} ${extra}`.trim(), key);
      if (code !== 0) log(`  ✗ ${host}: install didn't finish (exit ${code}). Its key "${name}" was made; revoke it in Settings → API keys if you won't retry.`);
    } else if (code === 127) {
      log(`  ✗ ${host}: no Node.js there (or no ssh login): install Node 20+ on it, then run this again`);
    } else if (code !== 0) {
      log(`  ✗ ${host}: install didn't finish (exit ${code})`);
    }
    if (code !== 0) failed.push(host);
  }
  log(`\n  ${hosts.length - failed.length} of ${hosts.length} machine(s) ${opts.dryRun ? "checked" : "connected"}${failed.length ? ` — failed: ${failed.join(", ")}` : ""}.\n`);
  if (failed.length) process.exitCode = 1;
}

async function status(opts, out, log) {
  const k = cfg.resolveKey();
  const rows = H.harnesses().filter((h) => h.present).map((h) => H.status(h));
  const skills = S.skillTargets().map((t) => {
    if (t.skip) return { harness: t.harness, note: t.skip };
    let text = null;
    try { text = fs.readFileSync(t.file, "utf8"); } catch (_) {}
    return { harness: t.harness, file: t.shown, version: text && text.includes(S.MARK) ? S.versionOf(text) : null };
  });
  const official = O.officialStatus(O.officialTargets(S.skillTargets()));
  const lock = O.abandonedLock(cfg.configDir());
  if (opts.json) return out({ signed_in: !!k, key_prefix: k ? k.key.slice(0, 8) : null, harnesses: rows, skills, official_skills: official, official_skills_lock: lock });
  log(`\n  This machine: ${k ? `signed in (${k.key.slice(0, 8)}…)` : "not signed in — run `npx -y spacesheep@latest install`"}\n`);
  const w = Math.max(12, ...rows.map((r) => r.harness.length));
  for (const r of rows) {
    const bridge = r.entries.find((e) => e.via === "bridge");
    const remote = r.entries.filter((e) => e.via === "remote");
    const what = r.error ? `! ${r.error}`
      : bridge && !bridge.ok ? `! runs ${bridge.script}, which is gone — run install again`
      : bridge ? `✓ through this machine's key${remote.length ? ` (plus ${remote.length} remote entr${remote.length > 1 ? "ies" : "y"})` : ""}`
      : remote.length ? `· connects on its own (signs in separately) — install switches it`
      : "· not connected";
    log(`    ${pad(r.harness, w)}  ${pad(r.file, 34)}  ${what}`);
  }
  if (skills.length) {
    log(`\n  /sheep skill`);
    for (const s of skills) log(`    ${pad(s.harness, w)}  ${pad(s.file || "", 34)}  ${s.note || (s.version ? s.version : "not installed")}`);
  }
  if (official.length) {
    log(`\n  Official skills`);
    for (const s of official) log(`    ${pad(s.harness, w)}  ${pad(s.file, 34)}  ${s.version || "not installed"}`);
  }
  if (lock) log(`\n  ! ${lock} Until then they aren't refreshed.`);
  log("");
}

async function uninstall(opts, log, out) {
  const dryRun = !!opts.dryRun;
  const results = chosen(H.harnesses(), opts).map((h) => H.uninstall(h, { dryRun }));
  const skills = opts.noSkill ? [] : S.uninstallSkills(chosenSkills(S.skillTargets(), opts), { dryRun });
  const skip = [].concat(opts.skip || []).flatMap((x) => String(x).split(",")).map((x) => x.trim().toLowerCase());
  const take = () => O.uninstallOfficial(O.officialTargets(chosenSkills(S.skillTargets(), opts)), { names: O.namesAfterSkip(skip), dryRun });
  let official = [];
  if (!opts.noSkill && dryRun) official = take();
  else if (!opts.noSkill) {
    // Waits out an install or a refresh mid-fetch, so neither can put a folder back after this.
    const held = await O.withLock(cfg.configDir(), take, { wait: 120000 });
    official = held.busy ? [{ skill: "official skills", harness: "", action: "skipped", error: O.lockAdvice(held) }] : held.value;
  }
  if (opts.json) return out({ harnesses: results, skills, official_skills: official });
  for (const r of [...results, ...skills, ...official]) if (r.action !== "unchanged") log(`    ${MARKS[r.action] || "·"} ${pad(r.harness, 14)}  ${pad(r.file || "", 34)}  ${r.error || r.action}`);
  log(`\n  ${dryRun ? "Would remove" : "Removed"} the bridge from ${results.filter((r) => r.action === "removed").length} harness(es). This machine's key stays (\`spacesheep logout\` forgets it).\n`);
}

/** `skills refresh`: the official skills this installed, brought to the store's current
 *  version; none added. What a harness start runs once a day (official.startRefresh). */
async function refresh(opts, log, out) {
  const k = cfg.resolveKey();
  if (!k) throw Object.assign(new Error("not signed in — run `spacesheep login` (or set SPACESHEEP_KEY)"), { code: "EAUTH" });
  const results = await officialSkills({}, k.key, { dryRun: !!opts.dryRun, only: true });
  if (opts.json) return out({ official_skills: results });
  if (opts.quiet) return;
  if (!results.length) return log("  No official skills installed here (`spacesheep install` puts them in).");
  for (const s of results) log(`    ${s.error ? "!" : MARKS[s.action] || "·"} ${pad(s.skill, 20)}  ${pad(s.file || "", 30)}  ${s.error || `${describe(s)} ${s.version || ""}`.trim()}`);
}

module.exports = { run, add, status, uninstall, refresh, officialSkills, stableCommand, chosen, chosenSkills, ensureKey };
