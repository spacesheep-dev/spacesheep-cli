// The official skills (@spacesheep/design, docs, sheets), put beside /sheep in every
// harness that reads skills, as native skill folders (`~/.claude/skills/design`,
// `~/.codex/skills/design`, …). The harness's own skill picker then routes "design me a
// landing page" to Design, with nothing to fetch first: before this, the agent had to
// follow sheep.md's "a skill from the library comes first" step, and Codex skipped it.
//
// Each folder is exactly what `skills get <name> -o <dir>` writes (doors.takeFolder, the
// same code), at the store's current version, plus one file of ours, MARKER, which says
// which skill and version it is. A folder is only ever replaced or removed when it has
// that file, so a skill the person made or installed by hand is never touched.
//
// Kept current the way /sheep is: compare the copy's version with the store's, and
// replace the copy when they differ. /sheep's agent does that at the start of a run; a
// folder of ~20 files takes ~25 s to fetch, which would come before the first canvas, so
// here the CLI does it instead, outside any turn: `install` (each run), and once a day at
// a harness start (`mcp` and `mcp headers` call startRefresh, which runs `skills refresh`
// in the background).
"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawn } = require("child_process");
const crypto = require("crypto");

const OFFICIAL = ["@spacesheep/design", "@spacesheep/docs", "@spacesheep/sheets"];
const MARKER = ".spacesheep-skill.json";
const REFRESH_EVERY_MS = 24 * 60 * 60 * 1000;

/** `@spacesheep/design` → `design`: the folder's name, and the name in its SKILL.md. */
const slugOf = (name) => String(name).replace(/^@[^/]+\//, "");

/** The skills folders the official skills go in: each harness's `skillsDir` from
 *  skillTargets, where its /sheep is (a Claude home whose /sheep is a command, or comes
 *  from the plugin, still reads `<home>/skills`). → [{ id, harness, dir, shown }] */
function officialTargets(targets) {
  const seen = new Set();
  const out = [];
  for (const t of targets) {
    if (!t.skillsDir || seen.has(t.skillsDir)) continue;
    seen.add(t.skillsDir);
    out.push({ id: t.id, harness: t.harness, dir: t.skillsDir, shown: tilde(t.skillsDir) });
  }
  return out;
}
const tilde = (p) => { const h = os.homedir(); return p.startsWith(h + path.sep) ? "~" + p.slice(h.length) : p; };

/** `--skip design` (or @spacesheep/design) leaves that skill out, beside the harnesses. */
const isOfficialWord = (w) => OFFICIAL.some((n) => w === n || w === slugOf(n));
const namesAfterSkip = (skip) => OFFICIAL.filter((n) => !skip.some((w) => w === n || w === slugOf(n)));

/** What our marker says about a folder, or null: a folder without it isn't ours. */
function readMarker(folder) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(folder, MARKER), "utf8"));
    return m && typeof m.skill === "string" ? m : null;
  } catch (_) { return null; }
}
const exists = (p) => { try { fs.lstatSync(p); return true; } catch (_) { return false; } };

/** The store's side, through the doors table: `card` is one short call (which version is
 *  current), `fetch` writes the whole folder, as `skills get <name> -o <dir>` does. */
function store({ origin, configDir, key, version, fetchImpl, table, cache = true }) {
  const doors = require("./doors");
  const loadTable = async () => {
    // `cache: false` (--dry-run) writes nothing: the cached table if there is one, else the server's, read and dropped.
    if (table === undefined && !cache) table = (await doors.loadTable({ origin, configDir, offline: true })) || (await tableUncached(origin, fetchImpl || fetch));
    if (table === undefined) table = await doors.loadTable({ origin, configDir, ...(fetchImpl ? { fetchImpl } : {}) });
    if (!table) throw new Error("this server has no skills store (no /v1/doors.json)");
    return table;
  };
  const ctx = { origin, key: () => key, version, ...(fetchImpl ? { fetchImpl } : {}) };
  return {
    async card(name) {
      const r = await doors.call(await loadTable(), "skills get", { skill: name, view: "card" }, ctx);
      if (!r) throw new Error("this server's table has no `skills get`");
      if (r.error) throw new Error(doors.refusalWords(r.error, { word: true }));
      const v = (r.answer && (r.answer.served || (r.answer.skill && r.answer.skill.version))) || {};
      if (!v.number) throw new Error(`the store didn't say which version of ${name} is current`);
      return { number: v.number, label: v.label || `v${v.number}`, hash: v.hash || null };
    },
    async fetch(name, dir, number) {
      const t = await loadTable();
      const found = doors.match(t, ["skills", "get"]);
      const method = found && [].concat(found)[0].method;
      if (!method || !method.answer_folder) throw new Error("this server's `skills get` can't write a folder (-o)");
      let said = null;
      const inputs = { skill: name };
      if (number) inputs.version = number;   // the version the card named, so every copy is the same one
      await doors.takeFolder(method, { inputs, global: { out: dir, json: true } }, { ...ctx, out: (s) => { said = s; } });
      return JSON.parse(said);
    },
  };
}

async function tableUncached(origin, fetchImpl) {
  const r = await fetchImpl(`${String(origin).replace(/\/+$/, "")}/v1/doors.json`, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(10000) });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`couldn't read the server's table (HTTP ${r.status})`);
  const t = JSON.parse(await r.text());
  return t && Array.isArray(t.services) ? t : null;
}

/** Whether `folder` may be written for `name` now: ours for this skill, or (unless `only`) not there.
 *  → null when it may, else why not. Asked when the work is chosen and again just before the swap. */
function mayWrite(folder, name, { only = false } = {}) {
  const mark = readMarker(folder);
  if (mark) return mark.skill === name ? null : `${mark.skill} is installed there`;
  if (exists(folder)) return "a different skill is already there";
  return only ? "it was taken out meanwhile" : null;
}

/** Replaces `dest` with `from` in two renames, so a harness never reads half a folder. The folder
 *  moved aside is checked again once it's aside (nothing can change it there): not ours for
 *  `name`, and it goes back untouched. */
function swapIn(from, dest, name) {
  const old = `${dest}.${process.pid}.old`;
  if (exists(dest)) {
    fs.renameSync(dest, old);
    const mark = readMarker(old);
    if (!mark || mark.skill !== name) { fs.renameSync(old, dest); throw new Error("a different skill is already there"); }
  }
  try { fs.renameSync(from, dest); }
  catch (e) { if (exists(old)) fs.renameSync(old, dest); throw e; }
  fs.rmSync(old, { recursive: true, force: true });
}

/**
 * Puts each official skill in each target at the store's current version.
 * `only` (refresh): touch only folders that are ours already, never add one.
 * → [{ skill, harness, file, action, version, from, error }]
 */
async function installOfficial(targets, { st, names = OFFICIAL, dryRun = false, only = false, stageDir }) {
  // The skills side by side: each is a fetch of its own (~25 s for Design), the harnesses' copies one after another.
  const each = await Promise.all(names.map((name) => installOne(name, targets, { st, dryRun, only, stageDir })));
  return each.flat();
}

async function installOne(name, targets, { st, dryRun, only, stageDir }) {
  const results = [];
  const slug = slugOf(name);
  const row = (t, more) => ({ skill: name, harness: t.harness, file: path.join(t.shown, slug), ...more });
  let card;
  try { card = await st.card(name); }
  catch (e) { for (const t of targets) results.push(row(t, { action: "skipped", error: e.message })); return results; }
  // Which targets need this version written, and what each has now.
  const todo = [];
  for (const t of targets) {
    const folder = path.join(t.dir, slug);
    const mark = readMarker(folder);
    if (only && (!mark || mark.skill !== name)) continue;   // refresh: only what install put there
    const no = mayWrite(folder, name);
    if (no) { results.push(row(t, { action: "skipped", error: no })); continue; }
    if (mark && mark.number === card.number && exists(path.join(folder, "SKILL.md"))) { results.push(row(t, { action: "unchanged", version: card.label })); continue; }
    todo.push({ t, folder, from: mark ? mark.version || null : null, added: !mark });
  }
  if (!todo.length) return results;
  if (dryRun) { for (const x of todo) results.push(row(x.t, { action: x.added ? "added" : "updated", from: x.from, version: card.label })); return results; }
  // Fetched once, then copied into each harness.
  const stage = path.join(stageDir, `${slug}.${process.pid}.${Date.now()}`);
  let got;
  try {
    fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });
    got = await st.fetch(name, stage, card.number);
    fs.writeFileSync(path.join(stage, MARKER), JSON.stringify({ skill: name, version: got.version || card.label, number: card.number, hash: card.hash, installed_by: "spacesheep install" }, null, 2) + "\n");
  } catch (e) {
    fs.rmSync(stage, { recursive: true, force: true });
    for (const x of todo) results.push(row(x.t, { action: "skipped", error: `couldn't fetch it: ${e.message}` }));
    return results;
  }
  for (const x of todo) {
    const tmp = `${x.folder}.${process.pid}.tmp`;
    try {
      // The fetch took a while: a folder made, changed or taken out since is left as it is now.
      const no = mayWrite(x.folder, name, { only });
      if (no) { results.push(row(x.t, { action: "skipped", error: no })); continue; }
      fs.mkdirSync(x.t.dir, { recursive: true });
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.cpSync(stage, tmp, { recursive: true });
      swapIn(tmp, x.folder, name);
      results.push(row(x.t, { action: x.added ? "added" : "updated", from: x.from, version: got.version || card.label }));
    } catch (e) {
      fs.rmSync(tmp, { recursive: true, force: true });
      results.push(row(x.t, { action: "skipped", error: e.message }));
    }
  }
  fs.rmSync(stage, { recursive: true, force: true });
  return results;
}

/** Takes out the folders this installed (those with our marker), and nothing else. */
function uninstallOfficial(targets, { names = OFFICIAL, dryRun = false } = {}) {
  const out = [];
  for (const name of names) for (const t of targets) {
    const folder = path.join(t.dir, slugOf(name));
    const mark = readMarker(folder);
    if (!mark || mark.skill !== name) continue;
    if (!dryRun) {
      try { fs.rmSync(folder, { recursive: true, force: true }); }
      catch (e) { out.push({ skill: name, harness: t.harness, file: path.join(t.shown, slugOf(name)), action: "skipped", error: e.message }); continue; }
    }
    out.push({ skill: name, harness: t.harness, file: path.join(t.shown, slugOf(name)), action: "removed" });
  }
  return out;
}

/** Which version each harness has. → [{ skill, harness, file, version }] */
function officialStatus(targets, { names = OFFICIAL } = {}) {
  const out = [];
  for (const name of names) for (const t of targets) {
    const mark = readMarker(path.join(t.dir, slugOf(name)));
    out.push({ skill: name, harness: t.harness, file: path.join(t.shown, slugOf(name)), version: mark && mark.skill === name ? mark.version : null });
  }
  return out;
}

const lockPath = (configDir) => path.join(configDir, "official-skills.lock");
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };

/** Runs `fn` holding this machine's lock on the official skills' folders, so an install, a
 *  refresh and an uninstall never interleave (a refresh can't put back what an uninstall just
 *  took out). `wait`: how long to wait for another holder; past it, `fn` doesn't run and this
 *  resolves `busy` with what's known of the holder (lockAdvice words it).
 *  The lock appears whole: its record is written to a file of this process's own and then
 *  hard-linked into place (`link` fails if the lock is there), so nobody reads it half-written.
 *  A lock is never taken over, however old, or whatever its owner: only the person can tell
 *  that it's abandoned, so it stays until its owner or they delete it. One whose owner isn't
 *  running is reported at once, rather than waited on. */
async function withLock(configDir, fn, { wait = 120000, now = Date.now } = {}) {
  const file = lockPath(configDir);
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const until = now() + wait;
  const mine = JSON.stringify({ pid: process.pid, at: now(), id: crypto.randomBytes(8).toString("hex") }) + "\n";
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, mine, { flag: "wx" });
  try {
    for (;;) {
      try { fs.linkSync(tmp, file); break; }
      catch (e) {
        if (e.code !== "EEXIST") throw e;
        const held = readLock(file);
        if (!held) continue;   // released between link and read: try again
        const busy = { busy: true, file, pid: held.pid, since: held.at, running: held.pid ? alive(held.pid) : null };
        if (busy.running === false || now() >= until) return busy;
        await new Promise((r) => setTimeout(r, 250));
      }
    }
  } finally { try { fs.unlinkSync(tmp); } catch (_) {} }
  try { return { value: await fn() }; }
  finally { try { if (fs.readFileSync(file, "utf8") === mine) fs.unlinkSync(file); } catch (_) {} }
}

/** The lock's owner as it says: { pid, at } (both null when it can't be read, a permission
 *  error included), or null only when there's no lock. */
function readLock(file) {
  let text;
  try { text = fs.readFileSync(file, "utf8"); }
  catch (e) { return e.code === "ENOENT" ? null : { pid: null, at: null }; }
  try { const r = JSON.parse(text); if (r && Number.isInteger(r.pid) && r.pid > 0) return { pid: r.pid, at: Number(r.at) || null }; } catch (_) {}
  return { pid: null, at: null };
}

/** What to tell the person when withLock is busy: who holds it, and how to clear it if nobody does. */
function lockAdvice(held) {
  const since = held.since ? ` since ${new Date(held.since).toISOString()}` : "";
  const clear = `If no spacesheep is running, delete ${held.file} and try again.`;
  if (held.running) return `another spacesheep (pid ${held.pid}${since}) is changing the official skills; try again when it's done. ${clear}`;
  if (held.running === false) return `the official skills are locked by pid ${held.pid}${since}, which isn't running any more. ${clear}`;
  return `the official skills' lock can't be read, so it's left alone. ${clear}`;
}

/** The lock, when it outlived its owner (or can't be read): lockAdvice's line for it. Null when
 *  there's none, or its owner is still running. What `status` shows, so a crashed install doesn't
 *  leave the daily refresh skipping with nobody seeing it. */
function abandonedLock(configDir) {
  const file = lockPath(configDir), held = readLock(file);
  if (!held) return null;
  const running = held.pid ? alive(held.pid) : null;
  return running ? null : lockAdvice({ file, pid: held.pid, since: held.at, running });
}

const refreshLogPath = (configDir) => path.join(configDir, "official-skills-refresh.log");

/** A refresh that skipped says so here, its last skip only (a detached refresh has no terminal). */
function logRefreshSkip(configDir, text, now = Date.now()) {
  try { fs.writeFileSync(refreshLogPath(configDir), `${new Date(now).toISOString()} skipped: ${text}\n`); } catch (_) {}
}

const stampPath = (configDir) => path.join(configDir, "official-skills-check.json");

/** Says the official skills were just checked; `install` and `skills refresh` write it.
 *  Its being there is also what turns startRefresh on: no file, nothing installed. */
function markChecked(configDir, now = Date.now()) {
  try {
    fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(stampPath(configDir), JSON.stringify({ checked: now }) + "\n");
  } catch (_) {}
}

/** At a harness start: once a day, `skills refresh` in the background, detached, so the
 *  harness never waits on it. Only where install put the official skills (its stamp is
 *  there). Harnesses starting together start one: each stamp is claimed once, by creating
 *  a claim file named for it (`wx`, so only one creator wins), and the winner moves the
 *  stamp on. Never throws, never prints (stdout is the MCP protocol). */
function startRefresh({ configDir, script, env = process.env, now = Date.now(), run = spawn } = {}) {
  try {
    if (env.CI || env.SPACESHEEP_NO_UPDATE_CHECK || env.SPACESHEEP_NO_SKILL_REFRESH) return false;
    let last;
    try { last = Number(JSON.parse(fs.readFileSync(stampPath(configDir), "utf8")).checked) || 0; } catch (_) { return false; }
    if (now - last < REFRESH_EVERY_MS) return false;
    const claim = `official-skills-refresh.${last}.claim`;
    try { fs.writeFileSync(path.join(configDir, claim), `${process.pid}\n`, { flag: "wx" }); }
    catch (_) { return false; }   // another harness claimed this one
    fs.writeFileSync(stampPath(configDir), JSON.stringify({ checked: now }) + "\n");
    // Older claims go; this one stays, so a start that read the same stamp late still loses.
    for (const f of fs.readdirSync(configDir)) if (/^official-skills-refresh\.\d+\.claim$/.test(f) && f !== claim) { try { fs.unlinkSync(path.join(configDir, f)); } catch (_) {} }
    const child = run(process.execPath, [script, "skills", "refresh", "--quiet"], { detached: true, stdio: "ignore", env });
    // A spawn that fails (no node at that path, EAGAIN) says so on `error`: unheard, it would end the harness's process.
    if (child && child.on) child.on("error", () => {});
    if (child && child.unref) child.unref();
    return true;
  } catch (_) { return false; }
}

module.exports = { OFFICIAL, isOfficialWord, namesAfterSkip, MARKER, REFRESH_EVERY_MS, slugOf, officialTargets, readMarker, store, installOfficial, uninstallOfficial, officialStatus, startRefresh, markChecked, stampPath, withLock, lockPath, readLock, lockAdvice, abandonedLock, refreshLogPath, logRefreshSkip };
