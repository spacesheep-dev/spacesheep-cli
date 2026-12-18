#!/usr/bin/env node
"use strict";
// Before loading modules that need modern Node, so even an old npx gives a useful error.
if (process.argv[2] === "machine" && process.argv[3] === "on" && Number(process.versions.node.split(".")[0]) < 20) {
  console.error(`spacesheep machine on requires Node >= 20; running ${process.version} from ${process.execPath}.`);
  console.error("Put Node >= 20 first on PATH (Intel Homebrew: export PATH=\"/usr/local/opt/node/bin:$PATH\"), then rerun npx -y spacesheep@latest machine on.");
  process.exit(1);
}

// `memory sync` is a Claude Code / Codex hook: the tool waits for it to exit, so
// it runs before anything else is required and never touches the MCP client.
if (process.argv[2] === "memory" && process.argv[3] === "sync") {
  require("../lib/memory").sync(process.argv.slice(4));
  return;
}
// `mcp` with nothing after it is what every harness on the machine runs (lib/bridge.js):
// it starts on every harness launch, so it loads only the bridge, and stdout is the
// protocol — nothing else may print there.
// `mcp headers` is Claude Code's headersHelper (lib/harnesses.js): it prints the
// header that signs a connection in, and nothing else, on every connect.
// Both start with each harness, so both bring the official skills up to date, once a
// day, in a process of their own that the harness doesn't wait for (lib/official.js).
const refreshSkills = () => require("../lib/official").startRefresh({ configDir: require("../lib/config").configDir(), script: __filename });
if (process.argv[2] === "mcp" && process.argv[3] === "headers") {
  const k = require("../lib/config").resolveKey();
  process.stdout.write(JSON.stringify(k ? { Authorization: `Bearer ${k.key}` } : {}) + "\n");
  if (k) refreshSkills();
  return;
}
if (process.argv[2] === "mcp" && (process.argv.length === 3 || process.argv[3] === "serve")) {
  if (require("../lib/config").resolveKey()) refreshSkills();
  // No process.exit: stdout to a pipe is async, and exiting would drop the answers still in it.
  require("../lib/bridge").runBridge();
  return;
}
if (process.argv[2] === "sessions" && process.argv[3] === "ping") {
  require("../lib/sessions").ping(process.argv.slice(4));
  return;
}
const fs = require("fs");
const path = require("path");
const pkg = require("../package.json");
const cfg = require("../lib/config");
const { McpClient } = require("../lib/mcp");
const os = require("os");
const { deviceLogin, connectWithKey, redeemCode, agentClient } = require("../lib/login");
const { githubLogin } = require("../lib/login-github");
const { signIn, keepKey, approveCode, hasWorkingKey, browserCode } = require("../lib/login-versine");
const { deploy } = require("../lib/deploy");
const { updateNotice, selfUpdate } = require("../lib/update");
const { refusalOf, EXIT_STOP_RETRYING } = require("../lib/refusals");
/** `call`'s refusal, from the tool's first text block. */
function callRefusal(result) {
  const text = (result.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
  let v = text;
  try { v = JSON.parse(text); } catch {}
  return refusalOf(v);
}

const HELP = `
  spacesheep ${pkg.version} — publish web pages to spacesheep.dev from a terminal or CI

  Usage
    spacesheep login                       sign in (stores a key in ~/.config/spacesheep). Signs in with no
                                           browser when it can; otherwise prints a link to approve
    spacesheep login --code ssc_…          sign in with the one-time code from the prompt on spacesheep.dev/start
                                           (no browser: you approved it by copying it while signed in)
    spacesheep login --github              sign in with no browser, as the GitHub account this machine's token
                                           belongs to (the token never leaves this machine; a person claims
                                           the spaces later with the link it prints). Falls back to the
                                           browser sign-in when it can't.
    spacesheep authenticate --code <CODE>  approve the code shown on spacesheep.dev's agent sign-up page, then
                                           sign this computer in if it has no working key
    spacesheep connect <ss_key> [name]     sign in with no browser: mints this machine its own key, named
                                           after its hostname (or <name>); the pasted key is never stored
    spacesheep install [--only codex,cursor] [--skip work] [--no-skill] [--dry-run]
                                           connect EVERY coding harness on this machine at once: signs the
                                           machine in (once), points Claude Code, Codex, Gemini CLI,
                                           Antigravity, Cursor, Windsurf, VS Code and opencode at
                                           \`spacesheep mcp\`, and puts the /sheep skill where each reads skills,
                                           with the official skills (design, docs, sheets) beside it.
                                           Takes --code ssc_… or --key ss_… to sign in with no browser.
                                           --skip leaves some out: an agent (cursor) or one Claude home
                                           by its folder (.claude-work, or just work)
    spacesheep install --ssh host1,host2   the same on other machines, from here. A machine that is already
                                           signed in keeps its key; one that isn't gets its own, over ssh
                                           stdin, never on screen. --package <npm spec> pins the version
    spacesheep mcp                         the spacesheep MCP server over stdio, on this machine's key —
                                           what install points every harness at
    spacesheep mcp add codex|claude        connect one agent on the key \`login\` saved: writes a spacesheep
                                           entry to its config (no browser, no OAuth). Sign in first
    spacesheep mcp status | uninstall      which harnesses go through it; take it out of them
    spacesheep logout                      forget the stored key
    spacesheep whoami                      who the stored key belongs to
    spacesheep deploy [dir|file] [opts]    publish a folder (needs index.html) or one .html file
    spacesheep list                        your spaces
    spacesheep read <space> [path] [-o dir]  print a space's files, or write them to a folder to deploy from
    spacesheep versions <space>            version history
    spacesheep share <space> [--visibility v] [--email a@b.c ...]
    spacesheep delete <space> [--yes]      delete one of your spaces and every version of it (can't be undone);
                                           takes a uuid, a link or one of your slugs, and unpins this folder
    spacesheep skills lint [folder]        check a skill folder, or a repo holding one, for the format
    spacesheep skills refresh              bring the official skills install put here to the store's version
                                           Spacesheep reads; no sign-in, and the folder never leaves
                                           this machine. --json for CI
    spacesheep tools [name]                every tool the server has, or one tool's arguments
    spacesheep call <tool> [key=value | key:=json ...]
                                           run any of them: \`call screenshot uuid=<space> width:=390\`;
                                           or one JSON object, or \`-\` to read it from stdin. Pictures it
                                           returns are written to files (-o dir) and their paths printed
    spacesheep feedback <message> --client-id <id> [--category bug] [--tag deploy ...] [--attach file]
                                           send feedback to the team; reuse the ID on retries.
                                           --attach sends a text file (a log, a transcript tail) beside it
    spacesheep talk status | on | off      "Talk to your sessions": message a session from its page (Pro/Team)
    spacesheep talk listen [--session ID] [--once]
                                           wait for those messages here, one JSON line each
                                           (--session defaults to $CLAUDE_CODE_SESSION_ID);
                                           sessionpipe replaces it — see machine on
    spacesheep talk reply <text> [--session ID] [--to MESSAGE_ID]
                                           answer in the page's Session tab; --to names the
                                           message it answers (the id on its listen line)
    spacesheep machine on [--folder DIR]... [--mode safe|auto] [--name NAME]
                                           let spacesheep.dev reach this machine's Claude Code sessions
                                           (Pro/Team): runs sessionpipe's install and control pairing
                                           (sessionpipe.org), then turns off the old spacesheep listener
    spacesheep machine status | pair | off
                                           the old spacesheep listener: check it; add a passkey; stop it
    spacesheep sessions list [--state done] [--source codex] [--machine NAME]
                                           inspect tracked sessions (JSON); --since ms --offset N --limit N
    spacesheep sessions get <id> --source <source> [--limit N]
                                           recent retained history (JSON)
    spacesheep sessions export [-o DIR] [--since MS] [--zip FILE]
                                           every session, complete, into DIR/sessions (a backup);
                                           --since takes only those active since then
    spacesheep sessions install            moved to sessionpipe: runs \`sessionpipe install\` with
                                           spacesheep as its sink, then removes this CLI's own hooks
    spacesheep sessions status | uninstall | backfill | forget
                                           this CLI's old reporting hooks
    spacesheep stream <name> --system [--load-test] [--service]
                                           stream this machine's own numbers (per-core load, memory, temperatures);
                                           --load-test adds Run test / one core / memory / stop buttons a page can press;
                                           --service keeps it running in the background (systemd / launchd)
    spacesheep stream <name> --run "cmd"   push every line a command prints to a live stream (JSON or text);
                                           pages that declare it (<meta name="ss-streams" content="<name>">) draw it live
    spacesheep stream <name> --every 1s -- cmd [args]
                                           run a command on an interval and push its output
    spacesheep stream <name> ... --on name=cmd [--on …] [--on-dir DIR]
                                           run a page's button presses here: only what is listed runs
    spacesheep stream <name> --camera | --screen | --rtsp <url> | --file <video> | --test
                                           film into a camera stream (ffmpeg): pages show it with
                                           <video data-ss-stream="<name>">, 3 pictures a second;
                                           --space <page link> films the camera of a page you can edit,
                                           --device <id> picks the camera or screen
    spacesheep streams [prefix]            your streams: rate, who is watching, whether a machine listens
    spacesheep mirror [--port 4280]        spacesheep.dev itself at http://localhost:4280, signed in as you:
                                           the dashboard, every space, comments. spacesheep.dev/@you/space is
                                           localhost:4280/@you/space, and it can be framed (VS Code's Simple Browser)
    spacesheep mirror on [--port 4280]     keep it running in the background (launchd / systemd)
    spacesheep mirror off | status         stop it; where it runs
    spacesheep keys create [--scope stream|sessions|full] [--name NAME]
                                           mint a key with the one this machine holds; prints only the key, so
                                           \`spacesheep keys create --scope stream --name lab-1 | ssh lab-1 spacesheep keys save\`
                                           sets up a lab box with no browser and no key on screen
    spacesheep keys save                   store a key read from stdin (checked against the server first)
    spacesheep connect <ss_key> [name] --scope stream
                                           on the box itself: mint its own streams-only key from a pasted one
    spacesheep login --scope stream [--name NAME]
                                           a key that can only push to your streams — for a lab box
    spacesheep update                      install the newest version globally
    spacesheep memory install              same as sessions install (sessionpipe sends the turns at tier 2)
    spacesheep memory status | uninstall   this CLI's old turn-sync hooks: what is wired; remove them

  deploy options
    --space <uuid|url>       update this space (else the .spacesheep.json in the folder, else create)
    --new                    publish as a new space, whatever the folder's .spacesheep.json names
                             (a pinned folder whose index.html has a different <title> refuses without one of these)
    --title, --slug, --emoji, --description   metadata for a new space (kept on update unless passed)
    --visibility <public|signed_in|members|private>   new spaces only; default private
    --team <name|slug|id>    put a NEW space in one of your teams (else the team in this folder's
                             .spacesheep.json, or the nearest one above it in the repo; never a default)
    --team-access <view|edit>   what the team may do on a new space; default view
    --no-team                publish personal, whatever a .spacesheep.json names
    --org <slug>             publish under an organization with its own address (not a Team: use --team)
    --skill <@handle/slug>   the skill this page was made with, so the skill counts it
    -m, --message <text>     version name shown in the space's history
    --base <sha>             the version your files are built on, or the start of its sha: anything
                             published since is merged in (default: what this folder last published
                             or read on this machine, or its .spacesheep.json's deployed_sha)
    --base latest            the live version itself: nothing is merged, your files replace it
                             (the same as --replace)
    --replace                publish over the live version on purpose, erasing changes made there
                             A folder with no base, onto a space someone else published last, stops
                             before uploading (or says the same files are already live).

  Exit codes
    0 done   1 failed or refused   2 wrong command line   3 not signed in
    4 stop_retrying: the server refuses this call until something changes — don't run it again
    --json                   print the server's JSON result

  Auth
    SPACESHEEP_KEY           an API key (spacesheep.dev/settings/api-keys) — what CI uses instead of login
    SPACESHEEP_APP_ORIGIN    the app origin for account calls such as connect (default ${cfg.DEFAULT_APP_ORIGIN})
    SPACESHEEP_ORIGIN        MCP server origin (default ${cfg.DEFAULT_ORIGIN}); its /v1/doors.json, when it
                             serves one, adds every call as \`spacesheep <noun> <verb>\` (listed below once fetched)
    SPACESHEEP_DOORS_FILE    read that table from a file instead (a server branch's shared/doors.json)

  In GitHub Actions:
    - uses: micmmakarov/spacesheep-cli@v1
      with: { dir: dist, key: \${{ secrets.SPACESHEEP_KEY }} }
`;

function parse(argv) {
  const opts = { _: [], emails: [], tags: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const take = () => { const v = argv[++i]; if (v === undefined) throw new Error(`${a} needs a value`); return v; };
    if (a === "--") { opts.cmd = argv.slice(i + 1); break; }
    if (a === "--json") opts.json = true;
    else if (a === "-h" || a === "--help") opts.help = true;
    else if (a === "-y" || a === "--yes") opts.yes = true;
    else if (a === "-v" || a === "--version") opts.version = true;
    else if (a === "-o" || a === "--out") opts.out = take();
    else if (a === "-m" || a === "--message" || a === "--version-name") opts.versionName = take();
    else if (a === "--tag") opts.tags.push(take());
    else if (a === "--email") opts.emails.push(take());
    else if (a === "--config-dir") (opts.configDir = opts.configDir || []).push(take());
    else if (a === "--folder") (opts.folder = opts.folder || []).push(take());
    else if (a === "--on") (opts.on = opts.on || []).push(take());
    else if (a === "--ssh") (opts.ssh = opts.ssh || []).push(take());
    else if (a === "--skip") (opts.skip = opts.skip || []).push(take());
    else if (a.startsWith("--") && a.includes("=")) { const [k, v] = a.slice(2).split(/=(.*)/); opts[camel(k)] = v; }
    else if (FLAGS.has(a)) opts[camel(a.slice(2))] = true;
    else if (a.startsWith("--")) opts[camel(a.slice(2))] = take();
    else opts._.push(a);
  }
  return opts;
}
/** `list` and `versions <space>`, one line a row. A version's sha and name are `id` and
 *  `label` on the new call. */
const spaceLine = (s) => `${(s.emoji || "·").padEnd(2)} ${(s.title || "(untitled)").slice(0, 40).padEnd(42)} ${(s.visibility || "").padEnd(10)} ${s.url || s.id}`;
const versionLine = (v) => `${(v.sha || v.id || "").slice(0, 12).padEnd(13)} ${(v.created_at || "").slice(0, 16).padEnd(17)} ${v.version_name || v.name || v.label || ""}`;
const FLAGS = new Set(["--camera", "--screen", "--test", "--beta", "--system", "--load-test", "--service", "--remove-service", "--new", "--replace", "--no-manifest", "--no-team", "--claude", "--codex", "--antigravity", "--no-memory", "--codex-chain", "--once", "--no-service", "--dry-run", "--no-skill", "--no-login", "--quiet", "--github"]);
const camel = (s) => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
/** --scope as the server names it: stream(s) → "stream", session(s)/ingest → "ingest", full/none → undefined. */
function keyScope(v) {
  if (!v || v === "full") return undefined;
  if (v === "stream" || v === "streams") return "stream";
  if (v === "sessions" || v === "session" || v === "ingest") return "ingest";
  throw new Error(`--scope takes stream, sessions or full (got "${v}")`);
}
function readStdin() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve("");
    let buf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (d) => { if (buf.length < 4096) buf += d; });
    process.stdin.on("end", () => resolve(buf));
  });
}

const log = (...a) => { if (!process.env.SPACESHEEP_QUIET) console.error(...a); };
const out = (v) => console.log(typeof v === "string" ? v : JSON.stringify(v, null, 2));

function client() {
  const k = cfg.resolveKey();
  if (!k) { const e = new Error("not signed in — run `spacesheep login` (or set SPACESHEEP_KEY)"); e.code = "EAUTH"; throw e; }
  return new McpClient(cfg.origin(), k.key);
}

const commands = {
  async login(opts) {
    // `--code ssc_…`: the one-time code in the personal prompt on spacesheep.dev/start.
    // Already approved, so no browser: the code becomes a key named after this machine.
    if (opts.code !== undefined) {
      if (opts.scope) throw new Error("--code signs in with a full key; --scope doesn't apply to it");
      const name = (opts.name || os.hostname().split(".")[0] || "computer").slice(0, 60);
      const origins = cfg.snapshot();
      const { key, username, name: saved } = await redeemCode(origins.app, opts.code, name, log, agentClient(process.env));
      await keepKey(key, { username, machine: saved }, { origins });
      log(`\n  ✓ Signed in${username ? ` as @${username}` : ""} on "${saved}". Key saved to ${cfg.configPath()}`);
      log(`  Publish with: npx -y spacesheep@latest deploy <folder or .html file>\n`);
      return;
    }
    // `--github`: an agent with no browser proves a GitHub account instead (lib/login-github.js).
    // Anything that stops it, except the network being down, ends in the browser sign-in
    // below, so the one command always finishes signed in or with a link to open.
    if (opts.github) {
      if (opts.scope) throw new Error("--github signs in with a full key; --scope doesn't apply to it");
      const name = (opts.name || os.hostname().split(".")[0] || "computer").slice(0, 60);
      const origins = cfg.snapshot();
      let got = null;
      try {
        got = await githubLogin(origins.app, name, log, agentClient(process.env));
      } catch (e) {
        if (e.code === "ENET") throw e;
        log(`\n  GitHub sign-in didn't work: ${e.message}`);
        log(`  Signing in through the browser instead.\n`);
      }
      if (got) {
        // Checked before it is saved, so a bad key never replaces a good one.
        await keepKey(got.key, { username: got.username, machine: got.name }, { origins });
        log(`\n  ✓ Signed in as the GitHub account @${got.github} on "${got.name}"${got.username ? ` (spacesheep @${got.username})` : ""}. Key saved to ${cfg.configPath()}`);
        log(`  Publish with: npx -y spacesheep@latest deploy <folder or .html file>`);
        if (got.claimUrl) {
          log(`\n  Spaces published from here belong to that GitHub account until a person claims them.`);
          log(`  Give this link to the person you are working for. It works once, for 7 days:`);
          log(`    ${got.claimUrl}\n`);
        }
        return;
      }
    }
    // `--scope stream`: a key that can only push to your streams — the kind to leave on a lab box.
    const scope = opts.scope === "stream" || opts.scope === "streams" ? "stream" : undefined;
    if (opts.scope && !scope) throw new Error(`--scope takes "stream" (a streams-only key); without it the key is a full one`);
    // Plain `login`: Versine first, for a person at a terminal as much as an agent, then
    // the browser (lib/login-versine.js). --github that didn't work goes straight to the
    // browser: it asked for GitHub, not Versine.
    if (!scope) {
      const got = await signIn(log, { name: opts.name, versine: !opts.github });
      if (got.via === "versine") {
        if (got.newAccount) log(`\n  Created your spacesheep account.`);
        log(`\n  ✓ Signed in${got.username ? ` as @${got.username}` : ""} on "${got.machine}". Key saved to ${cfg.configPath()}`);
        log(`  Publish with: npx -y spacesheep@latest deploy <folder or .html file>\n`);
      } else {
        log(`\n  ✓ Signed in${got.username ? ` as @${got.username}` : ""}. Key saved to ${cfg.configPath()}\n`);
      }
      // The code that finishes a sign-in started in a browser, when Versine's library
      // can make one (lib/login-versine.js browserCode; nothing with today's 0.2.0).
      const code = await browserCode({ log });
      if (code) log(`  To finish, enter this code on the sign-in page: ${code}\n`);
      return;
    }
    // A streams-only key can't open the tools by design, so it isn't checked there.
    const origins = cfg.snapshot();
    const { key, username } = await deviceLogin(origins.mcp, log, { scope, name: (opts.name || os.hostname().split(".")[0] || "machine").slice(0, 60) });
    cfg.writeConfig({ ...cfg.readConfig(), key, username, origin: origins.origin, appOrigin: origins.appOrigin });
    log(`\n  ✓ Signed in${username ? ` as @${username}` : ""}. Key saved to ${cfg.configPath()}\n`);
  },
  // `authenticate --code <CODE>`: what Versine's agent sign-in page on spacesheep.dev
  // tells the agent to run. It approves the code, so the person's browser waiting
  // there signs in; then it signs this computer in too, if it has no working key.
  async authenticate(opts) {
    if (opts.code === undefined) { console.error("\n  ✗ usage: spacesheep authenticate --code <CODE> — the code is on spacesheep.dev's agent sign-up page\n"); process.exit(2); }
    try {
      await approveCode(opts.code);
    } catch (e) {
      if (e.code === "ENOVERSINE") {
        throw new Error("this copy of spacesheep can't approve sign-in codes (its optional @versine/cli isn't installed) — run `npx -y spacesheep@latest authenticate --code …`, or sign in on the page another way");
      }
      if (e.code === "EUSAGE") { console.error(`\n  ✗ ${e.message}\n`); process.exit(2); }
      throw Object.assign(new Error(e.hint ? `${e.message}\n  ${e.hint}` : e.message), { code: e.code });
    }
    log(`\n  ✓ Approved. The sign-in in the browser will continue on its own.`);
    const origins = cfg.snapshot();
    if (await hasWorkingKey(origins)) return;
    log(`  Signing this computer in too…`);
    const got = await signIn(log, { name: opts.name, origins });
    if (got.newAccount) log(`\n  Created your spacesheep account.`);
    log(`\n  ✓ Signed in${got.username ? ` as @${got.username}` : ""}${got.machine ? ` on "${got.machine}"` : ""}. Key saved to ${cfg.configPath()}`);
    log(`  Publish with: npx -y spacesheep@latest deploy <folder or .html file>\n`);
  },
  async connect(opts) {
    const parent = cfg.cleanKey(opts._[0]);
    const given = opts._[1];
    if (!parent || !parent.startsWith("ss_")) throw new Error("usage: spacesheep connect <ss_key> [name] — create the key at https://spacesheep.dev/settings/api-keys#create (or skip connect and set SPACESHEEP_KEY=ss_… in the environment)");
    const name = (given || os.hostname().split(".")[0] || "machine").slice(0, 60);
    const scope = keyScope(opts.scope);
    const { key, username } = await connectWithKey(cfg.appOrigin(), parent, name, log, scope);
    cfg.writeConfig({
      ...cfg.readConfig(), key, username, machine: name,
      origin: process.env.SPACESHEEP_ORIGIN || undefined,
      appOrigin: process.env.SPACESHEEP_APP_ORIGIN || undefined,
    });
    // Prove the stored key works before saying so: a streams-only key against the
    // stream routes (MCP refuses it by design), anything else against the MCP server.
    if (scope === "stream") await require("../lib/stream").checkKey(cfg, key);
    else await client().call("list_spaces").catch((e) => { if (e.code === "EAUTH" || e.code === "ENET") throw e; });
    log(`\n  ✓ Connected${username ? ` as @${username}` : ""} on "${name}"${scope === "stream" ? " with a streams-only key" : ""}. Key saved to ${cfg.configPath()}\n`);
  },
  async logout() {
    const c = cfg.readConfig(); delete c.key; delete c.username; delete c.machine; cfg.writeConfig(c);
    log(`  ✓ Signed out.`);
  },
  async whoami(opts) {
    const k = cfg.resolveKey();
    if (!k) throw Object.assign(new Error("not signed in"), { code: "EAUTH" });
    const c = cfg.readConfig();
    if (opts.json) return out({ username: c.username || null, key_prefix: k.key.slice(0, 8), source: k.source, machine: c.machine || null });
    out(k.source === "env" ? `key from SPACESHEEP_KEY (${k.key.slice(0, 8)}…)` : `@${c.username || "?"}${c.machine ? ` on "${c.machine}"` : ""} (${k.key.slice(0, 8)}…, ${cfg.configPath()})`);
  },
  async deploy(opts) {
    const r = await deploy(client(), opts._[0], { ...opts, via: process.env.GITHUB_ACTIONS ? "GitHub Actions" : "CLI" }, log);
    if (opts.json) return out(r);
    if (r.unchanged) {
      log(`\n  = Already live: these files are the live version of ${r.url || r.uuid} (${String(r.sha).slice(0, 12)}, published by ${r.who}). Nothing was deployed; this folder now builds on that version.`);
      out(r.url || r.uuid);
      if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `url=${r.url || ""}\nuuid=${r.uuid}\nsha=${r.sha}\n`);
      return;
    }
    log(`\n  ✓ ${r.is_update ? "Updated" : "Created"} ${r.url}`);
    // Every push says who can read it because of where it lives, team or personal.
    if (r.lives_in) log(`  ⌂ Lives in ${r.lives_in}${r.team_from && !r.is_update ? ` (team from ${r.team_from === "--team" ? "--team" : path.relative(process.cwd(), r.team_from) || ".spacesheep.json"})` : ""}`);
    if (r.team_missed) log(`  ! ${r.team_missed}`);
    if (r.skill_missed) log(`  ! ${r.skill_missed}`);
    // Built on an older version: what landed since was merged in, line by line.
    if (r.merged) {
      const m = r.merged, merged = m.merged || [], kept = m.kept || [];
      log(`  ⇄ Merged with what was published since your version (${String(m.base_sha || "").slice(0, 12)} → ${String(m.server_sha || "").slice(0, 12)}): ${merged.length} file(s) merged${merged.length ? ` (${merged.slice(0, 5).join(", ")}${merged.length > 5 ? ", …" : ""})` : ""}, ${kept.length} kept as they are on the server. Read the page back before saying what it says. This folder doesn't have the server's part, so the next deploy from it merges that in again (spacesheep read ${r.uuid || "<space>"} -o <folder> brings it here).`);
    }
    if (r.replaced) log(`  ! Replaced the live version ${String(r.replaced).slice(0, 12)} on purpose (${r.base_latest ? "--base latest" : "--replace"}).`);
    if (r.team_unchanged) log(`  ! ${r.team_from === "--team" ? "--team names" : `${path.relative(process.cwd(), r.team_from || "") || ".spacesheep.json"} names`} a team this space isn't in. A deploy never moves a live space, so nothing moved: move it from the space's Share → Lives in, or check you are publishing the page you mean.`);
    for (const w of r.warnings || []) log(`  ! ${w}`);
    if (r.metadata_warning) log(`  ! ${r.metadata_warning.split(".")[0]}. Pass --emoji and --description.`);
    const local = require("../lib/mirror").localNote(r.url);
    if (local) log(`  ↓ ${local}`);
    const nudge = require("../lib/talk").deployNudge(r);
    if (nudge) log("\n" + nudge);
    out(r.url);
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `url=${r.url}\nuuid=${r.uuid}\nsha=${r.sha}\n`);
  },
  async list(opts) {
    const r = await client().call("list_spaces");
    const rows = Array.isArray(r) ? r : r.spaces || [];
    if (opts.json) return out(rows);
    for (const s of rows) out(spaceLine(s));
  },
  async read(opts) {
    const [space, file] = opts._;
    if (!space) throw new Error("usage: spacesheep read <space> [path] [-o dir]");
    const { files, text } = await require("../lib/read").read(client(), space, { file, dir: opts.json ? null : opts.out, log });
    if (opts.json) return out(files.length ? files.map((f) => ({ path: f.path, content: f.content.toString("utf-8") })) : text);
    if (!opts.out) return process.stdout.write(text.endsWith("\n") ? text : text + "\n");
  },
  async versions(opts) {
    if (!opts._[0]) throw new Error("usage: spacesheep versions <space>");
    const r = await client().call("list_versions", { uuid: opts._[0] });
    if (opts.json) return out(r);
    const rows = Array.isArray(r) ? r : r.versions || [];
    for (const v of rows) out(versionLine(v));
  },
  async share(opts) {
    if (!opts._[0]) throw new Error("usage: spacesheep share <space> [--visibility v] [--email a@b.c ...]");
    const args = { uuid: opts._[0], emails: opts.emails };
    if (opts.visibility) args.visibility = opts.visibility;
    const r = await client().call("share_space", args);
    out(r);
  },
  async delete(opts) {
    const space = opts._[0];
    if (!space) throw new Error("usage: spacesheep delete <space> [--yes]   (a uuid, a spacesheep.dev link, or one of your slugs)");
    // A person at a terminal confirms; an agent's shell is not a terminal, and it was
    // asked to delete by the person it works for.
    if (process.stdin.isTTY && process.stdout.isTTY && !opts.yes) {
      const rl = require("readline").createInterface({ input: process.stdin, output: process.stderr });
      const answer = await new Promise((r) => rl.question(`  Delete ${space} and every version of it? This can't be undone. [y/N] `, r));
      rl.close();
      if (!/^y(es)?$/i.test(answer.trim())) return log("  Nothing deleted.");
    }
    const t = require("../lib/tools");
    const r = await t.deleteSpace(client(), space);
    const unpinned = t.unpin(process.cwd(), r.uuid);
    if (opts.json) return out({ deleted: r.uuid, message: r.message, unpinned });
    log(`  ✓ ${r.message}`);
    if (unpinned) log("  This folder's .spacesheep.json no longer points at it; the next deploy here makes a new space.");
  },
  async tools(opts) {
    const t = require("../lib/tools");
    const all = await client().listTools();
    const name = opts._[0];
    if (name) {
      const tool = all.find((x) => x.name === name);
      if (!tool) throw new Error(`no tool named ${name} — \`spacesheep tools\` lists them`);
      return out(opts.json ? tool : t.toolHelp(tool));
    }
    if (opts.json) return out(all);
    for (const tool of all.slice().sort((a, b) => a.name.localeCompare(b.name))) out(t.toolLine(tool));
    log(`\n  ${all.length} tools. \`spacesheep tools <name>\` shows one's arguments; \`spacesheep call <name> …\` runs it.`);
  },
  async call(opts) {
    const t = require("../lib/tools");
    const [name, ...words] = opts._;
    if (!name) throw new Error("usage: spacesheep call <tool> [key=value | key:=json ...] | '<json>' | -   (`spacesheep tools` lists them)");
    const args = words.length === 1 && words[0] === "-" ? t.callArgs([await t.readAll()]) : t.callArgs(words);
    let result;
    try { result = await client().callRaw(name, args); }
    catch (e) { if (/not found|unknown tool/i.test(e.message)) e.message += " — `spacesheep tools` lists the tools"; throw e; }
    const shown = t.render(name, result, opts);
    if (opts.json) out(shown.json);
    const refusal = result.isError ? callRefusal(result) : null;
    if (opts.json) { if (result.isError) process.exitCode = refusal && refusal.code === "stop_retrying" ? EXIT_STOP_RETRYING : 1; return; }
    if (result.isError) { const e = new Error(shown.text || `${name} failed`); e.code = "ETOOL"; if (refusal) e.refusal = refusal; throw e; }
    if (shown.text) out(shown.text);
  },
  async feedback(opts) {
    const args = require("../lib/inspection").feedbackArgs(opts);
    out(await client().call("submit_feedback", args));
  },
  async talk(opts) {
    return require("../lib/talk").run(opts, (name, args) => client().call(name, args), out, log, newCall);
  },
  async machine(opts) {
    const mc = require("../lib/machine");
    const sub = opts._[0];
    // The listener runs until it is told to stop, then exits 0 so its service stays down.
    if (sub === "run") process.exit(await mc.run(opts));
    // Moved to sessionpipe (lib/sessionpipe.js): its install, its control pairing, then the old listener off.
    if (sub === "on") return require("../lib/sessionpipe").moveTo("machine", opts, log);
    if (sub === "pair") return mc.pair(opts, log);
    if (sub === "off") return mc.off(opts, log);
    if (sub === "status" || !sub) return mc.status(opts, out);
    throw new Error("usage: spacesheep machine on [--folder DIR]... [--mode safe|auto] [--name NAME] [--no-service] | status | pair | off | run");
  },
  // `keys create`: mint a key with the one this machine holds — no browser. Only the key
  // goes to stdout, so it pipes straight into another machine's `keys save`:
  //   spacesheep keys create --scope stream --name lab-1 | ssh lab-1 spacesheep keys save
  async keys(opts) {
    const sub = opts._[0];
    if (sub === "create") {
      const scope = keyScope(opts.scope);
      const k = cfg.resolveKey();
      if (!k) throw Object.assign(new Error("not signed in — `spacesheep login` first (keys create mints from the key this machine holds)"), { code: "EAUTH" });
      const name = String(opts.name || `${scope === "stream" ? "streams" : "key"} · ${os.hostname().split(".")[0]}`).slice(0, 60);
      const { key } = await connectWithKey(cfg.appOrigin(), k.key, name, () => {}, scope);
      if (opts.json) return out({ key, name, scope: scope || "full" });
      process.stdout.write(key + "\n");
      log(`  ✓ Created ${scope === "stream" ? "a streams-only" : scope === "ingest" ? "a sessions-only" : "a full"} key "${name}" (revoke it in Settings → API keys or with the MCP api_keys tool)`);
      return;
    }
    if (sub === "save") {
      const raw = cfg.cleanKey(opts._[1] || (await readStdin()));
      if (!raw.startsWith("ss_")) throw new Error("usage: … | spacesheep keys save   (reads an ss_ key from stdin)");
      await require("../lib/stream").checkKey(cfg, raw);
      cfg.writeConfig({ ...cfg.readConfig(), key: raw, machine: opts.name || os.hostname().split(".")[0], origin: process.env.SPACESHEEP_ORIGIN || undefined, appOrigin: process.env.SPACESHEEP_APP_ORIGIN || undefined });
      log(`  ✓ Key saved to ${cfg.configPath()}`);
      return;
    }
    throw new Error("usage: spacesheep keys create [--scope stream|sessions|full] [--name NAME] [--json] | keys save   (reads a key from stdin)");
  },
  async stream(opts) {
    if (require("../lib/video").sourceOf(opts)) return require("../lib/video").run(opts, cfg, log);
    if (opts.removeService) return require("../lib/stream-service").remove(opts, log);
    if (opts.service) return require("../lib/stream-service").install(opts, log);
    return require("../lib/stream").run(opts, cfg, log);
  },
  async streams(opts) { return require("../lib/stream").list(opts, cfg, out); },
  async mirror(opts) {
    const mirror = require("../lib/mirror");
    const sub = opts._[0];
    if (sub === "on") return mirror.on(opts, log);
    if (sub === "off") return mirror.off(opts, log);
    if (sub === "status") return mirror.status(opts, out);
    if (sub === "run" || !sub) return mirror.run(opts, log);
    throw new Error("usage: spacesheep mirror [--dir DIR] [--port N] [--every 15s] [--recent N] | on | off | status");
  },
  async install(opts) { return require("../lib/install").run(opts, log, out); },
  async mcp(opts) {
    const ins = require("../lib/install");
    const sub = opts._[0];
    if (sub === "install") return ins.run(opts, log, out);
    if (sub === "add") return ins.add(opts, log, out);
    if (sub === "status") return ins.status(opts, out, log);
    if (sub === "uninstall") return ins.uninstall(opts, log, out);
    throw new Error("usage: spacesheep mcp (the stdio server harnesses run) | mcp add codex|claude | mcp install | mcp status | mcp uninstall [--only …] [--dry-run]");
  },
  async update() { return selfUpdate(log); },
  async memory(opts) {
    const mem = require("../lib/memory");
    const sub = opts._[0];
    if (sub === "install") return require("../lib/sessionpipe").moveTo("hooks", opts, log);
    if (sub === "uninstall") return mem.uninstall(opts, log);
    if (sub === "status") return mem.status(opts, out);
    throw new Error("usage: spacesheep memory install [--claude] [--codex] [--codex-chain] | uninstall | status");
  },
  async sessions(opts) {
    const subcommand = opts._[0];
    if (subcommand === "export") return require("../lib/session-export").run(opts, (name, args) => client().call(name, args), log, out, undefined, newCall);
    if (subcommand === "list" || subcommand === "get") {
      const args = require("../lib/inspection").sessionArgs(opts);
      return out(await client().call(subcommand === "list" ? "list_sessions" : "get_session", args));
    }
    const ses = require("../lib/sessions");
    const sub = opts._[0];
    if (sub === "install") return require("../lib/sessionpipe").moveTo("hooks", opts, log);
    if (sub === "uninstall") return ses.uninstall(opts, log);
    if (sub === "status") return ses.status(opts, out, cfg.resolveKey() ? (name, args) => client().call(name, args) : null);
    if (sub === "backfill") { const all = !opts.claude && !opts.codex && !opts.antigravity; return ses.backfill(log, undefined, { claude: all || !!opts.claude, codex: all || !!opts.codex, antigravity: all || !!opts.antigravity }); }
    if (sub === "forget") return ses.forget(opts, log);
    if (sub === "help") return log(`  spacesheep sessions list [--source SOURCE] [--state STATE] [--machine NAME] [--since MS] [--offset N] [--limit N]\n  spacesheep sessions get <id> --source SOURCE [--limit N]\n  spacesheep sessions export [-o DIR] [--since MS] [--zip FILE] [--json]\n  spacesheep sessions install [--machine NAME] [--ssh HOST] [--config-dir DIR ...] [--claude] [--codex] [--antigravity] [--codex-chain]\n  spacesheep sessions status | uninstall | backfill [--claude|--codex|--antigravity] | forget --source codex [--machine NAME]`);
    throw new Error("usage: spacesheep sessions list | get <id> --source SOURCE | export [-o DIR] | install [--machine NAME] [--ssh HOST] [--no-memory] | status | uninstall | backfill | forget --source codex");
  },
};

// Today's commands the doors table names too. They run here until the table says its
// command replaces them (a `replaces` entry with their own name): then the door runs the
// table's, with today's flags mapped by that entry (`--offset` → after).
const SAME = new Set(["sessions list", "sessions get", "sessions export"]);
// Today's commands that stay here even where the table replaces them: each is more than
// one request, or does work at this end. `talk listen` keeps polling the link
// `talk-listeners create` answers, and Pointman reads every line it prints; `sessions
// export -o DIR` writes the zip the new call links to into a folder (both on the new call,
// newCall below). `deploy` reads the folder, uploads and pins it; `read -o` writes files;
// `share` with --visibility and --email is two calls; `delete` asks at a terminal and
// unpins the folder. `list` and `versions <space>` aren't here: the door runs them, and
// prints today's one line a row (OLD_LINES).
// Commands that run here before the table is asked for, whatever it says: `skills lint` reads
// a folder on this machine (in CI as much as at a desk) and never waits on the server. The
// rest of `skills …` is the table's, so `skills` isn't one of today's commands: a word that
// is hides the table's verbs for it behind a cached copy from before they existed.
const LOCAL = {
  "skills lint": (opts) => {
    if (opts.help) return out("  spacesheep skills lint [folder] [--json]");
    process.exitCode = require("../lib/skill-lint").run(opts._[2], { json: opts.json });
  },
  // The official skills `install` put here, brought to the store's version (what a harness
  // start runs once a day). Local: it writes folders on this machine.
  "skills refresh": async (opts) => {
    if (opts.help) return out("  spacesheep skills refresh [--dry-run] [--json]   bring the official skills install put here to the store's version");
    return require("../lib/install").refresh(opts, log, out);
  },
};
const HELD = new Set(["talk listen", "sessions export", "deploy", "read", "share", "delete"]);
// Held too, on the new call: `talk on|off` write this machine's opt-in, and `talk` and `talk
// status` say whether it's set. Apart from HELD, whose one-word names skip the table outright:
// `talk reply` still runs on the door.
const TALK_HERE = new Set(["talk", "talk status", "talk on", "talk off"]);
// One line a row, as today's commands print them, for today's tools and the new calls alike.
const OLD_LINES = new Map([
  ["list", (a) => (a.spaces || []).map(spaceLine)],
  ["versions", (a) => (a.versions || []).map(versionLine)],
]);

// The table door() fetched in this run (null: the server has none), or undefined when
// door() didn't ask. newCall uses it as it came, not the cache file: a config dir that
// can't be written never holds it, and a cached copy can be older than the server's.
let fetched;

/** A call of the table's by its command (`talk-listeners create`), for the HELD commands:
 *  null when this server's table doesn't have it yet, and then today's MCP tool runs
 *  instead. The table is the one door() just fetched; where door() didn't ask (a cached
 *  table that doesn't name the word), it's fetched here, once. */
async function newCall(command, inputs) {
  const doors = require("../lib/doors");
  if (fetched === undefined) fetched = await doors.loadTable({ origin: cfg.origin(), configDir: cfg.configDir() }).catch(() => null);
  const table = fetched;
  if (!table) return null;
  return doors.call(table, command, inputs, {
    origin: cfg.origin(), version: pkg.version,
    key: () => { const k = cfg.resolveKey(); if (!k) throw Object.assign(new Error("not signed in — run `spacesheep login` (or set SPACESHEEP_KEY)"), { code: "EAUTH" }); return k.key; },
  });
}

/** `spacesheep <noun> <verb>` from the server's doors table (lib/doors.js). Resolves
 *  the exit code, or null for a command line the table doesn't take: then today's
 *  commands run, as they do against a server with no /v1/doors.json. A word that is
 *  one of today's commands costs no request once a table is cached that doesn't name
 *  it. With no table cached (a fresh config, or a 404 older than MISSING_TTL), it asks
 *  once, for at most PROBE_TIMEOUT: else `versions list --space x` on a fresh install
 *  would run today's `versions <space>` for a space called "list". When the next word
 *  reads like one of the table's verbs (`list`), it waits FETCH_TIMEOUT: a cold server's
 *  first answer can take longer than the probe. */
async function door(argv) {
  const word = argv[0];
  if (!word || word.startsWith("-") || word === "help") return null;
  if (commands[word] && HELD.has(word)) return null;   // held whatever the table says: no request for it
  const doors = require("../lib/doors");
  const where = { origin: cfg.origin(), configDir: cfg.configDir() };
  let table, trouble = null;
  try {
    let probe = false;
    if (commands[word]) {
      const known = await doors.loadTable({ ...where, offline: true });
      if (known && !doors.namesWord(known, word)) return null;
      probe = !known;
    }
    // A word that isn't one of today's commands runs from the table or not at all: with
    // no cached copy that runs this line, it waits out a slow server, and says so if the
    // table still doesn't come.
    const verbNext = /^[a-z][a-z-]*$/.test(argv[1] || "");
    table = fetched = await doors.loadTable(probe ? { ...where, timeout: verbNext ? doors.FETCH_TIMEOUT : doors.PROBE_TIMEOUT }
      : commands[word] ? where
      : { ...where, timeout: doors.NEED_TIMEOUT, trouble: (t) => { trouble = t; }, can: (t) => doors.canRun(t, argv) });
  } catch (e) { console.error(`\n  ✗ ${e.message}\n`); return 1; }
  const didntCome = () => {
    console.error(`\n  ✗ The server's list of commands didn't come: ${trouble.why}, from ${trouble.url}.\n    "${word}" isn't one of this CLI's own commands, so it needs that list. Try again in a moment;\n    \`spacesheep --help\` lists this CLI's own commands.\n`);
    return 1;
  };
  // No fresh table, and the copy here can't run this line (an older one: no answer about the new one).
  if (trouble) return didntCome();
  if (!table) return null;
  const found = doors.match(table, argv);
  if (!found) {
    if (commands[word]) return null;
    const verbs = doors.nounHelp(table, word);
    if (!verbs) return null;
    process.stdout.write(verbs);
    return argv.includes("--help") || argv.includes("-h") ? 0 : 2;
  }
  const first = Array.isArray(found) ? found[0] : found;
  const said = argv.slice(0, first.used).join(" ");
  if (commands[word] && TALK_HERE.has(said)) return null;
  if (commands[word] && (HELD.has(said) || (SAME.has(said) && !first.via))) return null;
  return doors.run(found, argv.slice(first.used), {
    out: (s) => console.log(s), err: (s) => console.error(s),
    origin: where.origin, key: () => (cfg.resolveKey() || {}).key, version: pkg.version,
    readStdin: () => require("../lib/tools").readAll(),
    lines: OLD_LINES.get(said),
    meanings: table.error_meanings,
  });
}

(async () => {
  const local = LOCAL[process.argv.slice(2, 4).join(" ")];
  if (local) {
    try { return await local(parse(process.argv.slice(2))); } catch (e) { console.error(`\n  ✗ ${e.message}\n`); process.exit(1); }
  }
  const code = await door(process.argv.slice(2));
  if (code !== null) { process.exitCode = code; return; }
  let opts;
  try { opts = parse(process.argv.slice(2)); } catch (e) { console.error(`\n  ✗ ${e.message}\n`); process.exit(2); }
  const cmd = opts._.shift();
  if (opts.version) return out(pkg.version);
  if (!cmd || opts.help || !commands[cmd]) {
    process.stdout.write(HELP);
    // The table's commands, as last fetched: --help never waits on the network.
    const known = await require("../lib/doors").loadTable({ origin: cfg.origin(), configDir: cfg.configDir(), offline: true }).catch(() => null);
    if (known) process.stdout.write(require("../lib/doors").tableHelp(known, cfg.origin()) + "\n");
    process.exitCode = cmd && !commands[cmd] ? 1 : 0;
    return;
  }
  try {
    await commands[cmd](opts);
    if (!opts.json && cmd !== "update") { const n = await updateNotice(); if (n) log(`\n${n}`); }
  } catch (e) {
    // A refusal is never run again here: its words, the one line on what to do, and an
    // exit code of its own for stop_retrying (lib/refusals.js).
    const { errorWords, exitCodeFor } = require("../lib/refusals");
    console.error(`\n  ✗ ${errorWords(e, { space: opts.space || (["read", "versions", "share", "delete"].includes(cmd) ? opts._[0] : undefined) })}\n`);
    process.exit(exitCodeFor(e));
  }
})();
