// deploy: stage every file with PUT (bytes never travel through tool arguments),
// then publish with staged_sha references — the same fast path the /sheep skill
// uses. The upload link comes from `create_upload`; a new space is `create_space`,
// an update is `create_version` (and `update_space` for a new title, emoji or
// description). Until 1.49 these were the `stage_begin` and `deploy` tools, which the
// server retired. The space id is remembered in .spacesheep.json next to the files,
// so the second run updates instead of creating.
"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { collectSession } = require("./session");
const { savedBase, savedAt, saveBase, heldBase, holdBase, mergedInto, bareName } = require("./bases");
const { refusalOf } = require("./refusals");

const SKIP_DIRS = new Set(["node_modules", ".git", ".wrangler", ".claude"]);
// The file cap is the SERVER's, per plan: create_upload's preflight refuses a tree over
// the account's cap BEFORE eleven thousand uploads, in the server's words. A copy of the
// Pro cap lived here until 1.13.0 and went stale (7,000 against the server's 12,000): it
// turned away a site the plan allowed. stage_begin also answered the plan's caps (`plan`,
// `limits.max_files`); create_upload doesn't, so the check here only stops what no plan
// allows (the fallback), in case the preflight says nothing.
const FALLBACK_MAX_FILES = 12000;

// Every deploy asks the server first. create_upload takes the file list (path, size,
// content address) and answers every reason the deploy would refuse — file count,
// sizes, the text budget, a root worker.js, the daily budget — plus which files
// need no upload: already staged, or already in the space's current version. An
// 11,206-file site used to find each of those walls only after its last upload
// (@yaroslavvb, 2026-09-29), and until 1.34 a small or mid-size redeploy uploaded
// every file again: 25 edits of one page beside 70 MB of video spent a Max plan's
// day (2026-10-22). A big site says so before it hashes.
const PREFLIGHT_FILES = 200;
const PREFLIGHT_BYTES = 50 * 1024 * 1024;
const wantsPreflight = (files) =>
  files.length > PREFLIGHT_FILES || files.reduce((n, f) => n + f.size, 0) > PREFLIGHT_BYTES;

/** The server's staged address: sha256(path \0 bytes \0), first 12 hex. */
function stagedSha(relPath, bytes) {
  return crypto.createHash("sha256")
    .update(Buffer.from(relPath + "\0", "utf8")).update(bytes).update(Buffer.from([0]))
    .digest("hex").slice(0, 12);
}

/** create_upload's `preflight` (one sentence per reason the publish would refuse these
 *  files) as the error that stops the deploy, or null. */
function preflightError(begin) {
  const pre = begin && begin.preflight;
  const lines = (Array.isArray(pre) ? pre : []).filter((m) => typeof m === "string" && m.trim()).map((m) => `  • ${m}`);
  if (!lines.length) return null;
  return `this deploy would be refused — nothing was uploaded:\n${lines.join("\n")}`;
}

/** The link create_upload answered to PUT files to, or null. */
const uploadUrlOf = (begin) => (begin && begin.upload && typeof begin.upload.upload_url === "string" && begin.upload.upload_url) || null;

/** A tool result that is a refusal ({error, message}), as a thrown error. The
 *  publish guards answer in JSON rather than as an MCP error, and a CLI that read
 *  the refusal as a result printed "Created undefined". */
function refusalError(result, what) {
  if (result && typeof result === "object" && typeof result.error === "string") {
    // stop_retrying is the server's last word on a call sent again and again: as it wrote it.
    const err = new Error(result.error === "stop_retrying" && result.message ? result.message
      : `${what} refused — ${result.error}: ${result.message || "no message"}${result.retry_after ? ` (retry in ${result.retry_after}s)` : ""}`);
    err.code = "EREFUSED";
    err.refusal = refusalOf(result);
    return err;
  }
  if (typeof result === "string") {
    const err = Object.assign(new Error(`${what} failed: ${result.slice(0, 500)}`), { code: "EREFUSED" });
    const r = refusalOf(result);
    if (r) err.refusal = r;
    return err;
  }
  return null;
}

/** The error for a tree the account's plan cannot hold, or null when it fits.
 *  `begin` names the plan's caps when the server says them (`plan`, `limits.max_files`);
 *  create_upload's answer doesn't, so the fallback holds. */
function fileCapError(count, begin) {
  const limits = (begin && begin.limits) || {};
  const cap = Number(limits.max_files) > 0 ? Number(limits.max_files) : FALLBACK_MAX_FILES;
  if (count <= cap) return null;
  const plan = begin && typeof begin.plan === "string" ? begin.plan : null;
  const who = plan ? `the ${plan.charAt(0).toUpperCase()}${plan.slice(1)} plan` : "this plan";
  const more = plan === "free" ? " (Pro holds 12,000 — spacesheep.dev/pricing)" : "";
  return `${count.toLocaleString("en-US")} files — ${who} holds at most ${cap.toLocaleString("en-US")} per space${more}; deploy the built output, not the source tree`;
}

function collect(root) {
  const stat = fs.statSync(root);
  if (stat.isFile()) {
    // A single file deploys as the page itself.
    const name = path.basename(root);
    return { dir: path.dirname(root), files: [{ path: /\.html?$/i.test(name) ? "index.html" : name, abs: root }] };
  }
  const files = [];
  const walk = (dir, rel) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name.startsWith(".") || SKIP_DIRS.has(ent.name)) continue;
      const abs = path.join(dir, ent.name);
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(abs, r);
      else if (ent.isFile()) files.push({ path: r, abs });
    }
  };
  walk(root, "");
  return { dir: root, files };
}

// The page's own <title>, as a reader sees it: what a folder's pin is checked
// against, so a different document can't go out over the space the pin names.
function pageTitle(html) {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html || "");
  if (!m) return null;
  const t = m[1].replace(/<[^>]*>/g, "")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&amp;/g, "&")
    .replace(/\s+/g, " ").trim();
  return t || null;
}
const sameTitle = (a, b) => a.toLowerCase().replace(/\s+/g, " ").trim() === b.toLowerCase().replace(/\s+/g, " ").trim();

/** The pin names a space whose page had another title: the error that stops the
 *  publish, or null. A stale .spacesheep.json once put a new report over an
 *  unrelated brief with no question asked (2026-09-22); a page under another
 *  title is another document until the caller says otherwise. A pin written
 *  before the title was recorded can't be checked, and passes. */
function pinMismatch(manifest, title) {
  if (!manifest || !manifest.space || !manifest.page_title || !title) return null;
  if (sameTitle(manifest.page_title, title)) return null;
  const where = manifest.url || manifest.space;
  return `this folder is pinned to ${where} ("${manifest.page_title}"), but index.html is now "${title}" — publishing would replace that page. To update it anyway: --space ${where}. To publish this as a new space: --new.`;
}

const manifestPath = (dir) => path.join(dir, ".spacesheep.json");
function readManifest(dir) {
  try { return JSON.parse(fs.readFileSync(manifestPath(dir), "utf-8")); } catch { return {}; }
}

/** Which team a page from this folder is published for. A team is an audience, so
 *  this is never a guess and never "your default team": --team, else this folder's
 *  own .spacesheep.json (where its space lives), else the nearest .spacesheep.json
 *  above it that names a team, no higher than the repository's root — a repo says
 *  `{ "team": "Acme" }` once at its root and every new page from it goes there.
 *  --no-team publishes personal. The server checks the team (one you are on, not a
 *  name two of your teams share) and only ever applies it to a NEW space. */
function teamFor(dir, manifest, opts) {
  if (opts.noTeam) return null;
  const ref = (t) => typeof t === "string" ? t.trim() : t && typeof t === "object" ? String(t.id || t.name || "").trim() : "";
  if (typeof opts.team === "string" && opts.team.trim()) return { ref: opts.team.trim(), from: "--team" };
  if (ref(manifest.team)) return { ref: ref(manifest.team), from: manifestPath(dir) };
  for (let d = dir; ;) {
    if (fs.existsSync(path.join(d, ".git"))) return null; // the repository's root: no higher
    const up = path.dirname(d);
    // Never the home folder or above: a team named there would be a default team.
    if (up === d || path.relative(up, require("os").homedir()).split(path.sep)[0] !== "..") return null;
    d = up;
    const m = readManifest(d);
    if (ref(m.team)) return { ref: ref(m.team), from: manifestPath(d) };
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Past this many skipped files, one summary line instead of one line each. */
const SKIP_LINES = 40;
const MAX_RATE_WAITS = 6;

/** Upload every file not already staged. A 429 pauses every uploader for the
 *  server's retry_after and carries on where it stopped; an expired link (a big
 *  site can outlast its hour) is renewed with one create_upload. `begin` is
 *  create_upload's answer ({upload: {upload_url}, preflight, already_staged}). */
async function stageAll(client, files, log, begin, opts = {}) {
  if (!begin) begin = await client.call("create_upload", {});
  let uploadUrl = uploadUrlOf(begin);
  if (!uploadUrl) throw new Error("create_upload returned no upload_url");
  const skip = new Set(opts.alreadyStaged || []);
  const out = [];
  const queue = [];
  for (const f of files) {
    if (f.sha && skip.has(f.sha)) out.push({ path: f.path, staged_sha: f.sha });
    else queue.push(f);
  }
  if (out.length > SKIP_LINES) log(`  = ${out.length.toLocaleString("en-US")} file(s) unchanged — not uploading them again`);
  else for (const f of out) log(`  = ${f.path} unchanged`);
  let pausedUntil = 0;
  let waits = 0;
  let renewing = null;
  const renew = () => (renewing ||= client.call("create_upload", {}).then((b) => {
    if (!uploadUrlOf(b)) throw new Error("create_upload returned no upload_url");
    uploadUrl = uploadUrlOf(b);
  }).finally(() => { renewing = null; }));
  const worker = async () => {
    while (queue.length) {
      const f = queue.shift();
      const bytes = fs.readFileSync(f.abs);
      for (let attempt = 0; ; attempt++) {
        const wait = pausedUntil - Date.now();
        if (wait > 0) await sleep(wait);
        const url = uploadUrl;
        const r = await fetch(`${url}?path=${encodeURIComponent(f.path)}`, {
          method: "PUT", body: bytes, headers: { "Content-Type": "application/octet-stream" },
        });
        const body = await r.json().catch(() => ({}));
        if (r.ok) {
          out.push({ path: f.path, staged_sha: body.sha });
          log(`  ↑ ${f.path} (${bytes.length} bytes)`);
          break;
        }
        if (r.status === 429 && waits < MAX_RATE_WAITS) {
          const secs = Number(body.retry_after) || Number(r.headers.get("retry-after")) || 60;
          const until = Date.now() + secs * 1000;
          if (until > pausedUntil) {
            pausedUntil = until;
            waits++;
            const done = out.length;
            log(`  … upload rate limit (${body.message || "rate_limited"}). ${done.toLocaleString("en-US")} of ${files.length.toLocaleString("en-US")} staged; resuming in ${Math.ceil(secs / 60)} min — leave this running.`);
          }
          continue;
        }
        if (r.status === 401 && attempt < 2) {
          if (url === uploadUrl) await renew();
          continue;
        }
        const reason = body.error || r.status;
        throw new Error(`upload of ${f.path} failed: ${reason}${body.retry_after ? ` (retry in ${body.retry_after}s)` : ""}. ${out.length.toLocaleString("en-US")} file(s) are staged and stay valid for 24h — running the same command again uploads only the rest.`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, queue.length) }, worker));
  return out;
}

/** The sha of a space's newest version, read just before a deploy that replaces it
 *  (`--replace`) or a read into a folder (`read -o`). list_versions answers newest
 *  first, today's tool with `sha` and the new call with `id`. */
/** The space's newest version, and its id when the answer says it (`space.uuid`), so a
 *  read by link or @handle/slug can save its base under the id a deploy names too. */
async function newestOf(client, space) {
  const r = await client.call("list_versions", { uuid: space });
  const rows = (r && typeof r === "object" && r.versions) || [];
  const v = rows.find((x) => x && x.latest) || rows[0];
  const sha = v && (v.sha || v.id);
  if (!sha) throw new Error(`--replace reads the space's newest version first, and none came back${typeof r === "string" ? `: ${r.slice(0, 200)}` : ""}. Nothing was deployed.`);
  const uuid = r.space && typeof r.space.uuid === "string" && r.space.uuid ? r.space.uuid : null;
  return { sha, uuid };
}
const newestVersion = async (client, space) => (await newestOf(client, space)).sha;

/** --base as one of the space's version ids: a short one (as `versions` and the merge line
 *  print it) is the newest version whose id starts with it, when only one does. */
async function fullVersion(client, space, id) {
  if (!/^[0-9a-f]{4,11}$/i.test(id)) return id;
  const r = await client.call("list_versions", { uuid: space });
  const ids = ((r && typeof r === "object" && r.versions) || []).map((v) => v && (v.sha || v.id)).filter((v) => typeof v === "string" && v.startsWith(id.toLowerCase()));
  if (ids.length === 1) return ids[0];
  throw new Error(ids.length ? `--base ${id} is the start of ${ids.length} versions (${ids.join(", ")}): give more of it. Nothing was deployed.`
    : `--base ${id} is the start of none of this space's newest versions (spacesheep versions list --space ${space}). Nothing was deployed.`);
}

/** A refusal for a folder with no version of the space to build on: today's `reason`, or
 *  a door's violation on `parent`. */
const noBase = (info) => info.reason === "no_base" || (info.violations || []).some((v) => v && v.field === "parent" && v.message === "no_base");

/** What a deploy that the server couldn't place on the live version says: the server's
 *  words (`said`), the live sha, the parts that clashed, and the two ways on, keeping both
 *  first (`read -o` saves the version it read as the folder's base, so a plain deploy from
 *  it merges). `refusal` is today's {error: "conflict", reason?, server_sha, conflicts?} or
 *  a door's ErrorInfo; `merged`, the version this folder's last deploy merged into. */
function clashWords(refusal, again, space, merged, said = "") {
  const lines = [];
  if (refusal.server_sha) lines.push(`live version: ${refusal.server_sha}${refusal.base_sha ? ` (yours was built on ${refusal.base_sha})` : ""}`);
  for (const c of refusal.conflicts || []) {
    const where = (c.lines || []).map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(", ");
    lines.push(`${c.path}: ${c.why === "both_changed" ? `changed on both sides${where ? ` (lines ${where})` : ""}` : c.why === "deleted_here_changed_there" ? "deleted here, changed on the server" : "can't be merged (not text)"}`);
  }
  if (merged) lines.push(`This folder's last deploy was merged with changes made on the server (into ${merged.slice(0, 12)}), and this folder doesn't have them: yours sit next to them.`);
  const sp = space || "<space>";
  const keep = `To keep both: spacesheep read ${sp} -o <folder>, put your changes in, then spacesheep deploy <folder> --space ${sp}`;
  const over = `To publish yours over the live version, erasing the changes made there: ${again} --replace`;
  // A fresh folder's refusal says what's wrong and the way that keeps both in its first
  // line: an agent runs the first command it's given, and --replace would erase what was
  // changed on the page, which is what the refusal is for.
  if (noBase(refusal)) return [`this folder has no version of ${sp} to build on, and its live version was published from elsewhere, so nothing was deployed. ${keep}`, over, said, ...lines].filter(Boolean).join("\n  ");
  return said + [...lines, keep, over].map((l) => `\n  ${l}`).join("");
}

/** A refusal about the base this deploy was built on: today's `{error: "conflict"}`
 *  (`reason: "no_base"` for one it couldn't place), or a door's ErrorInfo with code
 *  `conflict` and a violation on `parent` (`conflict` or `no_base`). */
const isClash = (info) => !!info && (info.error === "conflict" || info.code === "conflict" ||
  (info.violations || []).some((v) => v && v.field === "parent"));

// ---------------------------------------------------------------- a deploy that names no base
// A folder with no version of the space to build on (none saved on this machine, no
// deployed_sha in its .spacesheep.json) sends no base_sha, and the server refuses it when
// someone else wrote the live version. Agents ran that refused deploy again and again (one
// space, two Claude Code sessions on two Macs, ~500 times a day for two weeks), uploading
// the site each time. So before any upload the CLI reads who wrote the live version, the
// server's way (packages/mcp/src/deploy-base.ts), and what its files are: the same files
// are already live, and different ones stop here with the three ways on.

/** A live link's placeholder: nothing anyone wrote, so the server publishes over it. */
const LIVE_LINK_VERSION_NAME = "Live link started";
const MCP_VIAS = new Set(["mcp", "automation"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A list_versions row against this caller (its `session`): "mine", "other" (certainly not
 *  this caller, as the server judges it), or "unsure" (the server decides). Only versions the
 *  caller's own account pushed carry `pushed_by`; a door other than MCP is never a CLI's. */
function writerOf(row, me) {
  if (!MCP_VIAS.has(String(row.via || "").toLowerCase())) return "other";
  const p = row.pushed_by;
  if (!p || typeof p !== "object") return "other";
  const a = String(p.session_id || "").trim().toLowerCase();
  const b = String((me && me.session_id) || "").trim().toLowerCase();
  if (a && b) return a === b ? "mine" : "other";
  return "unsure";
}

/** Who wrote a version, in words: "another session (Claude Code on mac-2, session …)". */
function writerWords(row) {
  const via = String(row.via || "").toLowerCase();
  if (!MCP_VIAS.has(via)) {
    const doors = { viewer: "Shepherd", edit: "an edit in the browser", dashboard: "the dashboard agent", tg: "the Telegram agent", work: "the work board", memory: "the memory board" };
    return doors[via] || (via ? `the ${via} path` : "someone else");
  }
  const p = row.pushed_by;
  if (!p || typeof p !== "object") return "someone else (another account)";
  const where = [p.label, p.machine && `on ${p.machine}`].filter(Boolean).join(" ");
  const bits = [where, p.session_id && `session ${p.session_id}`].filter(Boolean).join(", ");
  return `another session${bits ? ` (${bits})` : ""}`;
}

/** The live version's files as path → staged sha, from list_files, or null when they
 *  can't be read (an older server, a viewer): then the server decides, as before. */
async function liveFiles(client, space, sha) {
  const files = new Map();
  let after;
  for (let page = 0; page < 100; page++) {
    const args = { [UUID_RE.test(space) ? "space_id" : "space"]: space, version: sha, limit: 200 };
    if (after) args.after = after;
    const r = await client.call("list_files", args).catch(() => null);
    if (!r || typeof r !== "object" || !Array.isArray(r.files)) return null;
    for (const f of r.files) if (f && typeof f.path === "string") files.set(f.path, typeof f.staged_sha === "string" ? f.staged_sha : null);
    after = r.page && r.page.next;
    if (!after) return files;
  }
  return null;
}

/** For a deploy onto `space` that names no base: null when the server would build it on
 *  this caller's own version (or might: it decides), else the live version — its sha, who
 *  wrote it, and whether its files are exactly `files` (each with its staged `sha`). */
async function liveCheck(client, space, files, me) {
  const r = await client.call("list_versions", { uuid: space, limit: 50 }).catch(() => null);
  const rows = r && typeof r === "object" && Array.isArray(r.versions) ? r.versions.filter((v) => v && typeof v === "object") : [];
  const head = rows.find((v) => v.latest) || rows[0];
  // Today's rows name `sha`, `via` and `pushed_by`; a shape without them says nothing about who.
  if (!head || typeof head.sha !== "string" || !head.sha) return null;
  if (String(head.via || "").toLowerCase() === "blank" || head.name === LIVE_LINK_VERSION_NAME) return null;
  if (rows.some((v) => writerOf(v, me) !== "other")) return null;
  const live = await liveFiles(client, space, head.sha);
  if (!live) return null;
  const same = live.size === files.length && files.every((f) => live.get(f.path) === f.sha);
  const id = r.space && typeof r.space.uuid === "string" && r.space.uuid ? r.space.uuid : null;
  return { sha: head.sha, who: writerWords(head), same, id };
}

/** The stop for a folder with no base onto a space someone else published last. */
function liveElsewhere(live, space, dir) {
  const folder = path.relative(process.cwd(), dir) || ".";
  const err = new Error(`The live version (${live.sha.slice(0, 12)}) was published by ${live.who}, and this folder has no version of ${space} to build on, so nothing was uploaded or deployed. Pull it first with \`spacesheep read ${space} -o <dir>\` and merge your changes into that folder, then deploy from it; or re-run with --base <sha> (the version your files came from) to merge onto it; or with --replace (the same as --base latest) to replace it, erasing what was published there: spacesheep deploy ${folder} --space ${space} --replace`);
  err.code = "EREFUSED";
  err.refusal = { code: "conflict", message: err.message, local: true };
  err.space = space;
  return err;
}

/** A .spacesheep.json's deployed_sha (the /sheep skill writes it beside `uuid`), when it is a sha. */
const pinnedSha = (m) => (typeof m.deployed_sha === "string" && /^[0-9a-f]{7,64}$/i.test(m.deployed_sha) ? m.deployed_sha : null);

async function deploy(client, target, opts, log) {
  // --base latest: the live version's own sha, read just before the deploy. A base that IS
  // the live version merges nothing: the files sent become the live version (--replace).
  if (opts.base === "latest") opts = { ...opts, base: undefined, replace: true, latest: true };
  const { dir, files } = collect(path.resolve(target || "."));
  if (!files.length) throw new Error(`nothing to deploy in ${dir}`);
  if (!files.some((f) => f.path === "index.html")) {
    throw new Error(`no index.html in ${dir} — point spacesheep deploy at the folder (or file) that has the page`);
  }
  const manifest = readManifest(dir);
  const index = files.find((f) => f.path === "index.html");
  const title = index ? pageTitle(fs.readFileSync(index.abs, "utf-8")) : null;
  // Not in GitHub Actions: there the pin is committed with the site on purpose, and a
  // site that retitles itself in a commit is still the same site.
  if (!opts.space && !opts.new && !process.env.GITHUB_ACTIONS) {
    const pinned = pinMismatch(manifest, title);
    if (pinned) throw new Error(pinned);
  }
  // --new: the page is its own document — no pin, and none of the pinned space's
  // metadata carried over to it.
  const pin = opts.new ? {} : manifest;
  // The /sheep skill pins a folder with `uuid` (and its deployed_sha); this CLI with `space`.
  const pinSpace = pin.space || (typeof pin.uuid === "string" && pin.uuid) || undefined;
  const uuid = opts.space || pinSpace || undefined;
  const flag = opts.latest ? "--base latest" : opts.replace ? "--replace" : "--base";
  if ((opts.replace || opts.base) && !uuid) throw new Error(`${flag} is for updating a space, and this deploy makes a new one. Pass --space <uuid|url>, or deploy from the folder that published it.`);
  if (opts.replace && opts.base) throw new Error("--replace and --base both name the version yours is built on: pass one");
  if (opts.base !== undefined && typeof opts.base !== "string") throw new Error("--base needs a version's sha (spacesheep versions <space>)");
  const given = opts.base && await fullVersion(client, uuid, opts.base);
  // Every name this folder's space goes by here: as typed, and as pinned when the pin is
  // the same space. `read <url> -o` saves the folder's base under the URL (and the id, where
  // the server says it) and a deploy under the id, so a deploy that read only the name typed
  // kept sending the version read, and the second deploy from the folder clashed with the
  // first. The base is the newest record under any of them: a read by @handle/slug after a
  // deploy is newer than the deploy's.
  const pinIsSpace = !!uuid && [pinSpace, pin.url].some((n) => n && bareName(n) === bareName(uuid));
  const names = pinIsSpace ? [uuid, pinSpace, pin.url] : [uuid];
  const where = { origin: client.url, space: names, dir };
  // What this folder's files are built on when nothing names it: the newer of the version
  // saved on this machine and the pin's deployed_sha (the /sheep skill's record, kept in the
  // folder), so a folder the skill published updates onto that version, not with no base.
  let ownBase = null, merged = null;
  if (uuid && !opts.replace && !opts.base) {
    const saved = savedBase(where);
    const pinned = pinIsSpace ? pinnedSha(pin) : null;
    const pinnedNewer = pinned && (!saved || (typeof pin.deployed_at === "string" && savedAt(where) && pin.deployed_at > savedAt(where)));
    if (pinnedNewer) ownBase = pinned;
    else if (saved) { ownBase = saved; merged = mergedInto(where); }
  }
  const held = uuid && !opts.replace && !opts.base && !ownBase ? heldBase(where) : null;
  if (held) throw new Error(`the last deploy from this folder was merged with changes made on the server, into version ${held}, and this folder doesn't have them. The server didn't say which version the merge was built on, so a deploy from here could erase them. Nothing was deployed. To keep them: spacesheep read ${uuid} -o <folder>, put your changes in, then spacesheep deploy <folder> --space ${uuid}. To publish this folder over them, erasing them: --replace.`);

  // Started before the uploads and awaited after them, so it costs no wall time.
  const sessionP = collectSession(dir).catch(() => null);
  // One create_upload: it opens the upload window AND, from the file list, says every
  // reason the publish would refuse (a tree over the plan's cap among them) before a
  // single upload, and what is already staged from an earlier attempt or live already.
  for (const f of files) f.size = fs.statSync(f.abs).size;
  const beginArgs = { title: opts.title || title || pin.title || path.basename(dir) };
  if (uuid) beginArgs.space = uuid;
  else if (opts.visibility) beginArgs.visibility = opts.visibility;
  if (wantsPreflight(files)) log(`  checking ${files.length.toLocaleString("en-US")} files with the server before uploading…`);
  for (const f of files) f.sha = stagedSha(f.path, fs.readFileSync(f.abs));
  // No base for an update: who wrote the live version, before a single upload.
  let liveSame = null;
  if (uuid && !opts.replace && !opts.base && !ownBase) {
    const live = await liveCheck(client, uuid, files, await sessionP);
    if (live && !live.same) throw liveElsewhere(live, uuid, dir);
    if (live) liveSame = live;
  }
  // The same files are live already: a deploy would add nothing but a version. With new
  // metadata it goes out, built on the live version (nothing in it is lost).
  const metaAsked = ["title", "slug", "emoji", "description", "visibility", "org", "team", "teamAccess", "skill"].some((k) => opts[k] !== undefined && opts[k] !== false);
  if (liveSame && !metaAsked) {
    const id = liveSame.id || (UUID_RE.test(uuid) ? uuid : null);
    saveBase({ ...where, space: [...names, id].filter(Boolean) }, liveSame.sha);
    const url = (pinIsSpace && pin.url) || (/^https?:\/\//.test(uuid) ? uuid : null);
    if (!opts.noManifest && id) {
      const next = { ...pin, space: id };
      if (url) next.url = url;
      if (title) next.page_title = title;
      if (pinnedSha(pin)) { next.deployed_sha = liveSame.sha; next.deployed_at = new Date().toISOString(); }
      fs.writeFileSync(manifestPath(dir), JSON.stringify(next, null, 2) + "\n");
    }
    return { unchanged: true, uuid: id || uuid, url, sha: liveSame.sha, who: liveSame.who };
  }
  beginArgs.files = files.map((f) => ({ path: f.path, size: f.size, staged_sha: f.sha }));
  const begin = await client.call("create_upload", beginArgs);
  // The preflight's list names every wall at once; the plain cap check is for a
  // preflight that says nothing.
  const preError = preflightError(begin);
  if (preError) throw new Error(preError);
  const capError = fileCapError(files.length, begin);
  if (capError) throw new Error(capError);
  const staged = await stageAll(client, files, log, begin, { alreadyStaged: begin && begin.already_staged });
  const team = teamFor(dir, manifest, opts);
  const label = opts.versionName || opts.message || (uuid ? `Deploy from ${opts.via || "CLI"}` : "First deploy");
  // What pushed this version — shown in the space's version history. A failure
  // here is swallowed, never a failed deploy.
  const stamp = clientOf(await sessionP);

  // A new space is create_space; an update is create_version, and the title, emoji,
  // description, address and organization it changes go to update_space once the version
  // is saved (create_version takes none of them).
  const tool = uuid ? "create_version" : "create_space";
  const args = { files: staged };
  const meta = {};
  const notes = [];
  if (uuid) {
    args.space = uuid;
    for (const k of ["title", "emoji", "description"]) if (opts[k]) meta[k] = opts[k];
  } else {
    args.title = opts.title || pin.title || (opts.new && title) || path.basename(dir);
    if (opts.slug) args.slug = opts.slug;
    if (opts.emoji || pin.emoji) args.emoji = opts.emoji || pin.emoji;
    if (opts.description || pin.description) args.description = opts.description || pin.description;
    if (opts.visibility) args.visibility = opts.visibility;
    if (opts.org !== undefined) args.org = opts.org;
    if (team) {
      args.team = team.ref;
      if (opts.teamAccess) args.team_access = opts.teamAccess;
    }
  }
  args.label = label;
  // The skill whose template this page came from (@handle/slug): the skill counts the page as made with it.
  if (typeof opts.skill === "string" && opts.skill.trim()) args.skill = opts.skill.trim();
  if (stamp) args.client = stamp;

  // The version these files are built on: --base, the newest one read just now
  // (--replace), else what this folder was last published as from this machine. With
  // none, the server works it out from who wrote the live version.
  let base = null;
  if (uuid) {
    if (opts.replace) base = await newestVersion(client, uuid);
    else if (opts.base) base = given;
    else base = ownBase || (liveSame && liveSame.sha) || null;
  }
  if (base) args.parent = base;
  const again = `spacesheep deploy ${path.relative(process.cwd(), dir) || "."}${opts.space ? ` --space ${opts.space}` : ""}`;

  let answer, skillMissed = false;
  try {
    answer = await client.call(tool, args).catch((e) => {
      // A server from before `skill` refuses it as a field it doesn't take: the page still goes out, without it.
      if (!args.skill || !(e && e.info && (e.info.violations || []).some((v) => v && v.field === "skill"))) throw e;
      delete args.skill;
      skillMissed = true;
      return client.call(tool, args);
    });
  } catch (e) {
    if (e && e.info && isClash(e.info)) e.message = clashWords(e.info, again, uuid, merged, e.message);
    if (e && typeof e === "object") e.space = uuid;
    throw e;
  }
  const refused = refusalError(answer, "deploy");
  if (refused) {
    if (isClash(answer)) refused.message = clashWords(answer, again, uuid, merged, refused.message);
    refused.space = uuid;
    throw refused;
  }
  const result = publishedAs(answer, !!uuid);
  const id = result.uuid;
  if (!id || !result.url) {
    throw new Error(`deploy answered without a space link, so it is unclear whether anything was published — run \`spacesheep list\` to check. Server said: ${JSON.stringify(answer).slice(0, 400)}`);
  }
  // Merged (or laid again on a save that landed meanwhile): the live version also holds
  // what landed on the server, which this folder lacks. The server says what it took
  // these files as built on when none was sent (merge_base).
  if (result.merged) result.merged.base_sha = base || result.merged.base_sha || null;
  // Its address and organization are the owner's to change, so they go in a call of their
  // own: an editor's new title still lands. A new title moves the address with it, as the
  // old deploy did, unless --slug names one; only when the title really changed.
  const move = {};
  if (uuid) {
    const before = result.space && result.space.title;
    if (opts.slug) move.slug = opts.slug;
    else if (opts.title && opts.title !== before) move.slug = opts.title;
    if (opts.org !== undefined && opts.org !== false) move.org = opts.org === true ? "" : String(opts.org);
  }
  if (Object.keys(meta).length) {
    // The version is saved: a refused rename is said, never a failed deploy.
    const updated = await client.call("update_space", { space: id, ...meta }).catch((e) => ({ error: (e && e.message) || String(e) }));
    if (updated && updated.space && typeof updated.space === "object") {
      result.space = updated.space;
      if (updated.space.url) result.url = updated.space.url;
    } else {
      const asked = Object.keys(meta);
      notes.push(`the new ${asked.join(", ")} ${asked.length > 1 ? "weren't" : "wasn't"} saved (${(updated && (updated.message || updated.error)) || "no answer"}): the version was published; set ${asked.length > 1 ? "them" : "it"} from the space's settings, or deploy again with ${asked.length > 1 ? "them" : "it"}.`);
    }
  }
  if (Object.keys(move).length) {
    const moved = await client.call("update_space", { space: id, ...move }).catch((e) => ({ error: (e && e.message) || String(e), code: e && e.info && e.info.code }));
    if (moved && moved.space && typeof moved.space === "object") {
      result.space = { ...result.space, ...moved.space };
      if (moved.space.url) result.url = moved.space.url;
    } else if (opts.slug || move.org !== undefined) {
      // A slug that only followed the title isn't asked for: an editor's rename keeps the link, as before.
      const asked = [opts.slug ? "--slug" : null, move.org !== undefined ? "--org" : null].filter(Boolean).join(" and ");
      notes.push(`${asked} ${asked.includes(" and ") ? "weren't" : "wasn't"} applied (${(moved && (moved.message || moved.error)) || "no answer"}): the version was published at ${result.url}.`);
    }
  }
  // A team only ever applies to a new space: a folder that names another team is told so.
  if (uuid && team && !inTeam(result.space, team.ref)) result.team_unchanged = true;
  if (notes.length) result.warnings = [...(result.warnings || []), ...notes];

  // The next deploy's base is the version this folder's files are. Merged, it keeps the
  // version the merge was built on, so the next deploy merges that in again instead of
  // replacing it; when no answer says which version that was (a server before merge_base),
  // the folder is held until one is named.
  const after = { ...where, space: [...names, id] };
  const builtOn = result.merged && result.merged.base_sha;
  if (result.merged) {
    if (builtOn) saveBase(after, builtOn, result.sha);
    else holdBase(after, result.sha);
  } else if (result.sha) saveBase(after, result.sha);
  if (opts.replace && base && !result.merged) result.replaced = base;
  if (opts.latest) result.base_latest = true;
  if (!opts.noManifest) {
    const next = { ...pin, space: id };
    if (result.url) next.url = result.url;
    // What this folder last published, so the next run can tell a different page.
    if (title) next.page_title = title; else delete next.page_title;
    // A pin that keeps deployed_sha (the /sheep skill's) keeps it current, as bases.json is:
    // the version this folder's files are (after a merge, the version the merge was built on).
    if (pinnedSha(pin)) {
      const ownSha = result.merged ? builtOn : result.sha;
      if (ownSha) { next.deployed_sha = ownSha; next.deployed_at = new Date().toISOString(); }
    }
    // Where its space lives, read back from the server, so the next new page from
    // this folder (--new) goes to the same team.
    if (result.team && result.team.id) next.team = { id: result.team.id, name: result.team.name };
    else delete next.team;
    fs.writeFileSync(manifestPath(dir), JSON.stringify(next, null, 2) + "\n");
  }
  if (team) result.team_from = team.from;
  if (skillMissed) result.skill_missed = `the server didn't take --skill (it is older than this CLI): ${result.url} was published, but not counted as made with ${opts.skill.trim()}.`;
  return result;
}

/** The session stamp (lib/session.js) as create_space's and create_version's `client`:
 *  the harness is `name` there (today's stamp says `agent`). */
function clientOf(session) {
  if (!session || typeof session !== "object") return null;
  const { agent, ...rest } = session;
  const out = { ...(agent ? { name: agent } : {}), ...rest };
  return Object.keys(out).length ? out : null;
}

/** Who can read the page because of where it lives, as the old deploy's `lives_in` said it. */
function livesIn(space) {
  const t = space && space.team;
  if (!t || !(t.id || t.name)) return "Personal: in no team. Who can open it is its visibility and the people it is shared with.";
  return `${t.name || t.id}: its members can ${space.team_access === "edit" ? "view and edit" : "view"} it.`;
}

const slugOf = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
/** The space lives in the team a folder names: by its id, its name, or a slug made from the name. */
function inTeam(space, ref) {
  const t = space && space.team;
  if (!t) return false;
  const r = String(ref).trim().toLowerCase();
  return [t.id, t.name].some((v) => typeof v === "string" && v.toLowerCase() === r) || (!!t.name && slugOf(t.name) === slugOf(ref));
}

const strings = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string" && x) : []);

/** create_space's answer ({space}) or create_version's ({version, space, outcome}) as the
 *  fields the CLI prints and --json shows, the same names the old deploy answered with:
 *  uuid, url, sha, is_update, team, lives_in; plus the new answer's space, version and outcome. */
function publishedAs(answer, isUpdate) {
  const a = answer && typeof answer === "object" ? answer : {};
  const space = a.space && typeof a.space === "object" ? a.space : {};
  const version = a.version && typeof a.version === "object" ? a.version : null;
  const sha = (version && version.id) || (space.head && space.head.id) || null;
  const out = {
    uuid: space.id || null,
    url: space.url || null,
    sha,
    is_update: isUpdate,
    team: space.team && (space.team.id || space.team.name) ? { id: space.team.id, name: space.team.name } : null,
    // The server's words (its members and domains), else ours from the team.
    lives_in: (typeof a.lives_in === "string" && a.lives_in) || livesIn(space),
    visibility: space.visibility || null,
    space,
  };
  if (version) out.version = version;
  if (a.outcome) out.outcome = a.outcome;
  // `merged`: whole files merged line by line with a newer version; `replayed`: laid again on
  // a save that landed meanwhile. Either way the live version holds more than these files.
  if (a.outcome === "merged" || a.outcome === "replayed") {
    out.merged = { outcome: a.outcome, merged: strings(a.merged_files), kept: strings(a.kept_files) };
    if (typeof a.merge_base === "string" && a.merge_base) out.merged.base_sha = a.merge_base;
  }
  // The page check's warnings, and Talk (lib/talk.js deployNudge reads it).
  if (strings(a.warnings).length) out.warnings = strings(a.warnings);
  if (typeof a.talk === "string" && a.talk) out.talk = a.talk;
  return out;
}

module.exports = { teamFor, deploy, clientOf, publishedAs, livesIn, clashWords, liveCheck, writerOf, writerWords, newestVersion, newestOf, collect, fileCapError, FALLBACK_MAX_FILES, pageTitle, pinMismatch, stagedSha, preflightError, refusalError, stageAll, wantsPreflight };
