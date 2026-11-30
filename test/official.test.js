"use strict";
// The official skills `install` puts beside /sheep (lib/official.js): fetched as `skills get -o` writes them, one marker
// file of ours, replaced only when the store's version moves, never over a folder that isn't ours, and refreshed once a
// day from a harness start.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const O = require("../lib/official");
const S = require("../lib/skills");
const { chosen } = require("../lib/install");
const H = require("../lib/harnesses");

const tmp = (p = "ss-off-") => fs.mkdtempSync(path.join(os.tmpdir(), p));
const flag = (input, type = "text") => ({ flag: `--${input}`, input, type });
const at = (name, ref) => ({ name, type: name === "version" || name === "offset" ? "integer" : "text", at: [name === "skill_id" ? "skill" : name], ...(ref ? { ref, either: "skill" } : {}) });
// GetSkill as the server's doors.json has it (test/answer-folder.test.js).
const TABLE = { services: [{ methods: [{
  method: "GetSkill", verb: "Get", http: "GET", path: "/v1/skills/{skill.id}", where: "query", errors: ["not_found"],
  cli: { command: "spacesheep skills get", usage: "spacesheep skills get <skill> [flags]", args: ["skill"], flags: [flag("view", "one of card, full"), flag("path"), flag("version", "integer"), flag("offset", "integer")] },
  inputs: [at("skill", "name"), at("skill_id", "id"), at("view"), at("path"), at("version"), at("offset")],
  answer_folder: { list: "files", list_with: { input: "view", value: "full" }, path: "path", file: "file", text: "text", bytes: "data", offset: "offset", next: "next_offset", served: "served", number: "number", label: "label", pin: "version" },
}] }] };

/** A store with one skill per name: `live.n` is its current version, each version has its own files. */
function fakeStore(live, seen = []) {
  const files = (n) => (n === 1 ? { "SKILL.md": "---\nname: design\n---\nv1\n", "assets/fold.js": "1" } : { "SKILL.md": `---\nname: design\n---\nv${n}\n`, "references/new.md": "n" });
  const fetchImpl = async (url) => {
    const q = Object.fromEntries(new URL(url).searchParams);
    seen.push(q);
    const reply = (body) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
    const v = Number(q.version) || live.n, served = { number: v, label: `v1.0.${v}`, hash: `h${v}` };
    if (!q.path) return reply({ skill: { name: q.skill, version: served }, served, ...(q.view === "full" ? { files: Object.keys(files(v)) } : {}) });
    return reply({ served, file: { path: q.path, text: files(v)[q.path] }, next_offset: 0 });
  };
  return O.store({ origin: "http://x", key: "ss_test", version: "0", table: TABLE, fetchImpl });
}
const targets = (home) => ["a", "b"].map((n) => ({ id: n, harness: n, dir: path.join(home, n, "skills"), shown: `~/${n}/skills` }));
const ls = (d) => fs.readdirSync(d, { recursive: true }).filter((f) => fs.statSync(path.join(d, f)).isFile()).sort();

test("official: each harness gets the folder skills get -o writes, plus our marker; a re-run leaves it; a new version replaces it", async () => {
  const home = tmp(), live = { n: 1 }, seen = [], st = fakeStore(live, seen), stageDir = path.join(home, "stage");
  const names = ["@spacesheep/design"];
  const first = await O.installOfficial(targets(home), { st, names, stageDir });
  assert.deepStrictEqual(first.map((r) => [r.harness, r.action, r.version]), [["a", "added", "v1.0.1"], ["b", "added", "v1.0.1"]]);
  const folder = path.join(home, "a", "skills", "design");
  assert.deepStrictEqual(ls(folder), [O.MARKER, "SKILL.md", "assets/fold.js"]);
  assert.deepStrictEqual(O.readMarker(folder), { skill: "@spacesheep/design", version: "v1.0.1", number: 1, hash: "h1", installed_by: "spacesheep install" });
  assert.deepStrictEqual(fs.readdirSync(stageDir), [], "the staging copy is cleaned up");
  // Fetched once for both harnesses: one card, one listing, one call a file.
  assert.strictEqual(seen.filter((q) => q.view === "full").length, 1);

  seen.length = 0;
  const again = await O.installOfficial(targets(home), { st, names, stageDir });
  assert.deepStrictEqual(again.map((r) => r.action), ["unchanged", "unchanged"]);
  assert.deepStrictEqual(seen.map((q) => q.view), ["card"], "a re-run at the same version asks only which version is current");

  live.n = 2;
  const dry = await O.installOfficial(targets(home), { st, names, stageDir, dryRun: true });
  assert.deepStrictEqual(dry.map((r) => [r.action, r.from, r.version]), [["updated", "v1.0.1", "v1.0.2"], ["updated", "v1.0.1", "v1.0.2"]]);
  assert.strictEqual(O.readMarker(folder).number, 1, "--dry-run writes nothing");
  const up = await O.installOfficial(targets(home), { st, names, stageDir });
  assert.deepStrictEqual(up.map((r) => r.action), ["updated", "updated"]);
  assert.deepStrictEqual(ls(folder), [O.MARKER, "SKILL.md", "references/new.md"], "the old version's files are gone, not mixed in");
  assert.ok(seen.filter((q) => q.path).every((q) => q.version === "2"), "every file is the version the card named");
});

test("official: a folder that isn't ours is never written; refresh only touches ours and adds none", async () => {
  const home = tmp(), st = fakeStore({ n: 1 }), stageDir = path.join(home, "stage"), names = ["@spacesheep/design"];
  const mine = path.join(home, "a", "skills", "design");
  fs.mkdirSync(mine, { recursive: true });
  fs.writeFileSync(path.join(mine, "SKILL.md"), "my own design skill");
  const r = await O.installOfficial(targets(home), { st, names, stageDir });
  assert.deepStrictEqual(r.map((x) => [x.harness, x.action, x.error || null]), [["a", "skipped", "a different skill is already there"], ["b", "added", null]]);
  assert.strictEqual(fs.readFileSync(path.join(mine, "SKILL.md"), "utf8"), "my own design skill");

  const other = tmp();
  assert.deepStrictEqual(await O.installOfficial(targets(other), { st, names, stageDir, only: true }), []);
  assert.ok(!fs.existsSync(path.join(other, "a")), "refresh adds no skill install didn't put there");
});

test("official: uninstall takes out only the folders install put there", async () => {
  const home = tmp(), st = fakeStore({ n: 1 }), names = ["@spacesheep/design"];
  await O.installOfficial(targets(home), { st, names, stageDir: path.join(home, "stage") });
  const mine = path.join(home, "b", "skills", "docs");
  fs.mkdirSync(mine, { recursive: true });
  const dry = O.uninstallOfficial(targets(home), { dryRun: true });
  assert.strictEqual(dry.length, 2);
  assert.ok(fs.existsSync(path.join(home, "a", "skills", "design", "SKILL.md")));
  const r = O.uninstallOfficial(targets(home));
  assert.deepStrictEqual(r.map((x) => [x.skill, x.harness, x.action]), [["@spacesheep/design", "a", "removed"], ["@spacesheep/design", "b", "removed"]]);
  assert.ok(!fs.existsSync(path.join(home, "a", "skills", "design")));
  assert.ok(fs.existsSync(mine), "a folder without our marker stays");
});

test("official: they go wherever /sheep goes, a Claude home with the plugin or the command copy included", () => {
  const home = tmp();
  for (const d of [".claude/commands", ".codex/skills", ".gemini/config/skills"]) fs.mkdirSync(path.join(home, d), { recursive: true });
  fs.writeFileSync(path.join(home, ".claude", "commands", "sheep.md"), "<!-- spacesheep-skill-version: 1 -->");
  const t = O.officialTargets(S.skillTargets({ home, env: {} }));
  assert.deepStrictEqual(t.map((x) => [x.id, path.relative(home, x.dir)]), [["claude-code", ".claude/skills"], ["codex", ".codex/skills"], ["antigravity", ".gemini/config/skills"]]);
  const plugin = tmp();
  fs.mkdirSync(path.join(plugin, ".claude", "plugins"), { recursive: true });
  fs.writeFileSync(path.join(plugin, ".claude", "plugins", "installed_plugins.json"), JSON.stringify({ plugins: { "spacesheep@spacesheep": [] } }));
  assert.deepStrictEqual(O.officialTargets(S.skillTargets({ home: plugin, env: {} })).map((x) => path.relative(plugin, x.dir)), [".claude/skills"]);
});

test("official: --skip design leaves that skill out, and isn't taken for a harness", () => {
  const home = tmp();
  fs.mkdirSync(path.join(home, ".codex"));
  const all = H.harnesses({ home, platform: "linux", env: {} });
  assert.deepStrictEqual(chosen(all, { skip: "design" }).map((h) => h.id), ["codex"]);
  assert.throws(() => chosen(all, { skip: "desing" }), /no harness called desing.*or a skill: design, docs, sheets/);
  assert.deepStrictEqual(O.namesAfterSkip(["design", "@spacesheep/sheets"]), ["@spacesheep/docs"]);
});

test("official: a harness start refreshes once a day, in the background, and only where install put them", () => {
  const dir = tmp("ss-cfg-"), runs = [], run = (cmd, args, o) => { runs.push({ cmd, args, o }); return { unref() {} }; };
  const go = (now, env = {}) => O.startRefresh({ configDir: dir, script: "/x/spacesheep.js", env, now, run });
  assert.strictEqual(go(1e12), false, "nothing installed: no stamp, no refresh");
  O.markChecked(dir, 1e12);
  assert.strictEqual(go(1e12 + 60_000), false, "checked a minute ago");
  assert.strictEqual(go(1e12 + O.REFRESH_EVERY_MS, { CI: "1" }), false);
  assert.strictEqual(go(1e12 + O.REFRESH_EVERY_MS), true);
  assert.deepStrictEqual(runs.map((r) => [r.args, r.o.detached, r.o.stdio]), [[["/x/spacesheep.js", "skills", "refresh", "--quiet"], true, "ignore"]]);
  assert.strictEqual(go(1e12 + O.REFRESH_EVERY_MS + 1000), false, "the stamp moved first: a second harness starting now starts none");
});

/** The fake store, with `during(name)` run while the folder is being fetched (another process at work). */
function racing(live, during) {
  const st = fakeStore(live);
  return { card: st.card, fetch: async (name, dir, n) => { const got = await st.fetch(name, dir, n); await during(name); return got; } };
}

test("official: a folder marked for another skill is never written", async () => {
  const home = tmp(), folder = path.join(home, "a", "skills", "design");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, O.MARKER), JSON.stringify({ skill: "@someone/design", version: "v9", number: 9 }));
  const r = await O.installOfficial(targets(home).slice(0, 1), { st: fakeStore({ n: 1 }), names: ["@spacesheep/design"], stageDir: path.join(home, "stage") });
  assert.deepStrictEqual(r.map((x) => [x.action, x.error]), [["skipped", "@someone/design is installed there"]]);
  assert.deepStrictEqual(fs.readdirSync(folder), [O.MARKER]);
  assert.strictEqual(O.uninstallOfficial(targets(home)).length, 0, "nor taken out");
});

test("official: what changed during the fetch is checked again at the swap", async () => {
  const names = ["@spacesheep/design"];
  // A folder of the person's own made while it fetched: left as it is.
  let home = tmp();
  const mine = path.join(home, "a", "skills", "design");
  let r = await O.installOfficial(targets(home).slice(0, 1), { names, stageDir: path.join(home, "stage"), st: racing({ n: 1 }, () => { fs.mkdirSync(mine, { recursive: true }); fs.writeFileSync(path.join(mine, "SKILL.md"), "mine"); }) });
  assert.deepStrictEqual(r.map((x) => [x.action, x.error]), [["skipped", "a different skill is already there"]]);
  assert.strictEqual(fs.readFileSync(path.join(mine, "SKILL.md"), "utf8"), "mine");
  // A refresh whose folder was taken out (uninstall) while it fetched: not put back.
  home = tmp();
  await O.installOfficial(targets(home).slice(0, 1), { names, stageDir: path.join(home, "stage"), st: fakeStore({ n: 1 }) });
  const ours = path.join(home, "a", "skills", "design");
  r = await O.installOfficial(targets(home).slice(0, 1), { names, only: true, stageDir: path.join(home, "stage"), st: racing({ n: 2 }, () => fs.rmSync(ours, { recursive: true })) });
  assert.deepStrictEqual(r.map((x) => [x.action, x.error]), [["skipped", "it was taken out meanwhile"]]);
  assert.ok(!fs.existsSync(ours));
  assert.deepStrictEqual(fs.readdirSync(path.join(home, "a", "skills")), [], "no tmp or old copy left behind");
});

test("official: one install, refresh or uninstall at a time", async () => {
  const dir = tmp("ss-cfg-");
  let inside = 0;
  const first = O.withLock(dir, async () => { inside++; await new Promise((r) => setTimeout(r, 300)); return "a"; });
  const busy = await O.withLock(dir, async () => "b", { wait: 0 });
  assert.strictEqual(busy.busy, true, "a refresh finds it held and leaves it");
  assert.strictEqual(busy.running, true);
  assert.match(O.lockAdvice(busy), /another spacesheep \(pid \d+ since .*\) is changing/);
  assert.strictEqual(O.abandonedLock(dir), null, "a lock whose owner runs isn't reported");
  const waited = O.withLock(dir, async () => { assert.strictEqual(inside, 1); return "c"; }, { wait: 5000 });
  assert.deepStrictEqual([await first, await waited], [{ value: "a" }, { value: "c" }]);
  assert.deepStrictEqual(fs.readdirSync(dir), [], "no lock or temp file left behind");
  // Held, the lock is the whole record and nothing else: its temp file is gone already.
  await O.withLock(dir, async () => {
    assert.deepStrictEqual(fs.readdirSync(dir), ["official-skills.lock"]);
    assert.strictEqual(JSON.parse(fs.readFileSync(O.lockPath(dir), "utf8")).pid, process.pid);
  });
});

test("official: a lock is never taken over: not half-written, not old, not one whose owner is gone", async () => {
  const dir = tmp("ss-cfg-"), file = O.lockPath(dir);
  let ran = 0;
  const fn = async () => ran++;
  // A contender that opened the lock (wx) and paused before writing its record.
  fs.writeFileSync(file, "", { flag: "wx" });
  const unread = await O.withLock(dir, fn, { wait: 0 });
  assert.deepStrictEqual([unread.busy, unread.pid, unread.running], [true, null, null]);
  assert.strictEqual(fs.readFileSync(file, "utf8"), "", "the paused writer's lock is still there");
  // One this user can't read (mode 000) is held too, and named, rather than spun on as if gone.
  if (process.getuid && process.getuid() !== 0) {
    fs.chmodSync(file, 0o000);
    const t0 = Date.now();
    const denied = await O.withLock(dir, fn, { wait: 0 });
    assert.ok(Date.now() - t0 < 1000, "answers at once");
    assert.deepStrictEqual([denied.busy, denied.pid, denied.running], [true, null, null]);
    assert.match(O.abandonedLock(dir), /lock can't be read/);
    fs.chmodSync(file, 0o600);
  }
  // A live holder whose lock is past any age: the clock 16 minutes on doesn't free it.
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, at: Date.now() }));
  const later = () => Date.now() + 16 * 60 * 1000;
  assert.strictEqual((await O.withLock(dir, fn, { wait: 0, now: later })).running, true);
  // An owner that's gone is reported at once, not waited on, and its lock stays.
  fs.writeFileSync(file, JSON.stringify({ pid: 2 ** 22 + 12345, at: Date.parse("2026-11-29T14:00:00Z") }));
  const t = Date.now();
  const gone = await O.withLock(dir, fn, { wait: 60000 });
  assert.ok(Date.now() - t < 1000, "not waited on");
  assert.deepStrictEqual([gone.busy, gone.running], [true, false]);
  assert.strictEqual(ran, 0, "the critical section never ran");
  assert.ok(fs.existsSync(file));
  // What install, uninstall and status say: who, since when, and the file to delete.
  const line = O.abandonedLock(dir);
  assert.strictEqual(line, O.lockAdvice(gone));
  assert.match(line, /pid 4206649 since 2026-11-29T14:00:00\.000Z, which isn't running any more/);
  assert.ok(line.includes(`delete ${file}`));
  // Deleted by the person, it's free again.
  fs.unlinkSync(file);
  assert.deepStrictEqual(await O.withLock(dir, fn, { wait: 0 }), { value: 0 });
  assert.deepStrictEqual(fs.readdirSync(dir), []);
});

test("official: the daily claim is won once per stamp, and a spawn that fails doesn't reach the harness", async () => {
  const dir = tmp("ss-cfg-"), { EventEmitter } = require("events"), kids = [];
  const run = () => { const k = new EventEmitter(); k.unref = () => {}; kids.push(k); return k; };
  O.markChecked(dir, 1000);
  const later = 1000 + O.REFRESH_EVERY_MS;
  assert.strictEqual(O.startRefresh({ configDir: dir, script: "/x", env: {}, now: later, run }), true);
  // A second harness that read the old stamp before the first moved it on.
  O.markChecked(dir, 1000);
  assert.strictEqual(O.startRefresh({ configDir: dir, script: "/x", env: {}, now: later, run }), false);
  assert.strictEqual(kids.length, 1);
  assert.doesNotThrow(() => kids[0].emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" })));
});

test("official: --dry-run reads the server's table without caching it", async () => {
  const dir = tmp("ss-cfg-"), seen = [];
  const fetchImpl = async (url) => {
    seen.push(String(url));
    if (String(url).endsWith("/v1/doors.json")) return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(TABLE) };
    return { ok: true, status: 200, text: async () => JSON.stringify({ served: { number: 3, label: "v1.0.3" } }) };
  };
  const st = O.store({ origin: "http://x", configDir: dir, key: "ss_test", version: "0", fetchImpl, cache: false });
  assert.deepStrictEqual(await st.card("@spacesheep/design"), { number: 3, label: "v1.0.3", hash: null });
  assert.ok(seen[0].endsWith("/v1/doors.json"));
  assert.deepStrictEqual(fs.readdirSync(dir), [], "nothing written to the config folder");
});
