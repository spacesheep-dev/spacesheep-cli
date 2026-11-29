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
function store({ origin, configDir, key, version, fetchImpl, table }) {
  const doors = require("./doors");
  const loadTable = async () => {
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

/** Replaces `dest` with `from` in two renames, so a harness never reads half a folder. */
function swapIn(from, dest) {
  const old = `${dest}.${process.pid}.old`;
  if (exists(dest)) fs.renameSync(dest, old);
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
    if (exists(folder) && !mark) { if (!only) results.push(row(t, { action: "skipped", error: "a different skill is already there" })); continue; }
    if (only && !mark) continue;
    if (mark && mark.skill === name && mark.number === card.number && exists(path.join(folder, "SKILL.md"))) { results.push(row(t, { action: "unchanged", version: card.label })); continue; }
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
      fs.mkdirSync(x.t.dir, { recursive: true });
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.cpSync(stage, tmp, { recursive: true });
      swapIn(tmp, x.folder);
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
 *  there). The stamp is moved on first, so harnesses starting together start one refresh.
 *  Never throws, never prints (stdout is the MCP protocol). */
function startRefresh({ configDir, script, env = process.env, now = Date.now(), run = spawn } = {}) {
  try {
    if (env.CI || env.SPACESHEEP_NO_UPDATE_CHECK || env.SPACESHEEP_NO_SKILL_REFRESH) return false;
    let last;
    try { last = JSON.parse(fs.readFileSync(stampPath(configDir), "utf8")).checked || 0; } catch (_) { return false; }
    if (now - last < REFRESH_EVERY_MS) return false;
    fs.writeFileSync(stampPath(configDir), JSON.stringify({ checked: now }) + "\n");
    const child = run(process.execPath, [script, "skills", "refresh", "--quiet"], { detached: true, stdio: "ignore", env });
    if (child && child.unref) child.unref();
    return true;
  } catch (_) { return false; }
}

module.exports = { OFFICIAL, isOfficialWord, namesAfterSkip, MARKER, REFRESH_EVERY_MS, slugOf, officialTargets, readMarker, store, installOfficial, uninstallOfficial, officialStatus, startRefresh, markChecked, stampPath };
