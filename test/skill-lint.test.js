"use strict";
// `spacesheep skills lint`: the published half of Spacesheep's skill checker
// (lib/skill-check.gen.js), a folder or a repo read from disk, and the import's words for
// the three ways a repo can't hold a skill.
const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { execFileSync, spawn } = require("child_process");
const { lint, run, SAID } = require("../lib/skill-lint");

const GEN = path.join(__dirname, "..", "lib", "skill-check.gen.js");
const BIN = path.join(__dirname, "..", "bin", "spacesheep.js");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ss-skill-"));

const SKILL_MD = (name = "my-skill") =>
  `---\nname: ${name}\ndescription: Says hello. Use when someone asks for a hello.\n---\n\n# Hello\n\nSay hello. See [the example](references/example.md).\n`;

/** Files under a new folder: { "a/b.md": "text" }. */
function write(files, root = tmp()) {
  for (const [p, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
    fs.writeFileSync(path.join(root, p), text);
  }
  return root;
}
const skill = (name = "my-skill") => ({ [`${name}/SKILL.md`]: SKILL_MD(name), [`${name}/references/example.md`]: "Hello.\n" });

/** sha256sum's lines over the files, sorted by path: the version hash, worked out here. */
function hashOf(dir) {
  const walk = (rel) => fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(rel ? `${rel}/${e.name}` : e.name) : [rel ? `${rel}/${e.name}` : e.name]);
  const lines = walk("").sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
    .map((p) => `${crypto.createHash("sha256").update(fs.readFileSync(path.join(dir, p))).digest("hex")}  ${p}\n`).join("");
  return crypto.createHash("sha256").update(lines).digest("hex");
}

test("the published file holds the format and none of the server's rules about what a skill may ask for or do", () => {
  const text = fs.readFileSync(GEN, "utf8");
  // Functions and lists of shared/skill-package.ts, skill-scopes.ts, outside-host.ts and
  // packages/app/src/skills-slice.ts, and words only they say.
  const forbidden = [
    "checkSkillFolder", "checkCeiling", "parseScope", "parseHost", "parseHosts", "cronProblem",
    "readTrigger", "readTools", "sliceProblems", "SKILL_SCOPES", "LEGACY_SETS", "TEAM_NEVER", "INTEGRATION_IDS",
    "SPACESHEEP_DOMAINS", "SPECIAL_USE_NAMES", "SKILL_TRIGGER_EVENTS", "SCHEDULE_SCOPE", "NOT_TONIGHT",
    "not in tonight's slice", "bad_host", "builtin tools are for official skills only", "spaces.read.private",
    "form.answered", "spacesheep.app",
  ];
  assert.deepStrictEqual(forbidden.filter((w) => text.includes(w)), []);
  // Nor any folder of the machine that built it: every path in it is relative.
  assert.doesNotMatch(text, /(^|[\s'"(])\/(Users|home|var|private|tmp|root)\//m);
  assert.deepStrictEqual([...new Set([...text.matchAll(/^\/\/ ((?:node_modules\/)?[a-z]+)\//gm)].map((m) => m[1]))].sort(), ["node_modules/yaml", "shared"]);
  const header = text.slice(0, text.indexOf("/* eslint-disable */"));
  assert.deepStrictEqual([...header.matchAll(/^\/\/ {3}(shared\/\S+|packages\/\S+)$/gm)].map((m) => m[1]), ["shared/skill-files.ts", "shared/skill-format.ts"]);
  const { BUILT_FROM } = require("../lib/skill-check.gen");
  assert.deepStrictEqual(BUILT_FROM.files, ["shared/skill-files.ts", "shared/skill-format.ts"]);
  assert.match(BUILT_FROM.commit, /^[0-9a-f]{40}$/);
});

test("the published file is the one the app's repo builds (where a checkout of it sits beside this one)", async (t) => {
  const { build, corePath, OUT } = await import("../scripts/skill-check-bundle.mjs");
  const core = corePath([], process.env);
  const rev = process.env.SPACESHEEP_CORE_REV || "origin/main";
  let has = false;
  try { execFileSync("git", ["-C", core, "cat-file", "-e", `${rev}:shared/skill-format.ts`], { stdio: "ignore" }); has = true; } catch (_) { /* no checkout, or not there yet */ }
  if (!has) return t.skip(`no app repo at ${core} with shared/skill-format.ts at ${rev} (set SPACESHEEP_CORE, SPACESHEEP_CORE_REV)`);
  assert.strictEqual(fs.readFileSync(OUT, "utf8"), await build(core, rev), "stale: run node scripts/skill-check-bundle.mjs");
});

test("a well-formed folder passes, with the hash worked out the same way here", () => {
  const root = write(skill());
  const c = lint(path.join(root, "my-skill"));
  assert.strictEqual(c.ok, true, c.problems.join("; "));
  assert.strictEqual(c.name, "my-skill");
  assert.strictEqual(c.files, 2);
  assert.strictEqual(c.hash, hashOf(path.join(root, "my-skill")));
  assert.deepStrictEqual(c.declares, []);
});

test("a repo: the one top-level skill folder is checked, and the repo's own files never enter it", () => {
  const root = write({
    ...skill(),
    "README.md": "# My skill\n", "CHANGELOG.md": "## v1.0.0\n", "LICENSE": "MIT\n",
    ".github/workflows/check.yml": "on: pull_request\n", "notes/todo.txt": "later\n",
  });
  const c = lint(root);
  assert.strictEqual(c.ok, true, c.problems.join("; "));
  assert.strictEqual(c.folder, path.relative(process.cwd(), path.join(root, "my-skill")));
  assert.strictEqual(c.hash, lint(path.join(root, "my-skill")).hash);
});

test("the repo's CHANGELOG.md is held to Keep a Changelog 1.1, with its tags: warnings, never a refusal", () => {
  const good = "# Changelog\n\n## [Unreleased]\n\n## [1.0.0] - 2026-11-27\n\n### Added\n\n- The first release.\n\n[1.0.0]: https://example.com\n";
  const root = write({ ...skill(), "CHANGELOG.md": good });
  const git = (...a) => execFileSync("git", ["-C", root, ...a], { stdio: "ignore" });
  execFileSync("git", ["init", "-q", root]);
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "one");
  git("tag", "v1.0.0");
  assert.deepStrictEqual(lint(root).warnings.filter((w) => w.startsWith("CHANGELOG.md")), []);
  git("tag", "v1.1.0");
  fs.appendFileSync(path.join(root, "CHANGELOG.md"), "\n## v2.0.0\n- x\n");
  const c = lint(root);
  assert.strictEqual(c.ok, true);
  assert.deepStrictEqual(c.warnings.filter((w) => w.startsWith("CHANGELOG.md")), [
    'CHANGELOG.md: "## v2.0.0" isn\'t a release heading: write ## [X.Y.Z] - YYYY-MM-DD',
    "CHANGELOG.md: the tag v1.1.0 has no ## [1.1.0] section",
  ]);
});

test("docs/ is checked as the Docs tab reads it: SUMMARY.md's dead links and pages it leaves out are warnings", () => {
  const root = write({
    ...skill(),
    "my-skill/docs/index.md": "# Start\n", "my-skill/docs/extra.md": "# Extra\n",
    "my-skill/docs/SUMMARY.md": "# Summary\n\n- [Start](index.md)\n- [Gone](gone.md)\n",
  });
  const c = lint(root);
  assert.strictEqual(c.ok, true, c.problems.join("; "));
  assert.deepStrictEqual(c.warnings.filter((w) => w.startsWith("docs/")), [
    "docs/SUMMARY.md links gone.md, which isn't in the folder: Docs skips it",
    "docs/extra.md isn't in docs/SUMMARY.md, so Docs doesn't show it (it's still in Files)",
  ]);
});

test("spacesheep.yaml's makes: is one line of up to 140 characters", () => {
  const ok = lint(write({ ...skill(), "my-skill/spacesheep.yaml": "makes: A hello, said back to you\n" }));
  assert.strictEqual(ok.ok, true, ok.problems.join("; "));
  const long = lint(write({ ...skill(), "my-skill/spacesheep.yaml": `makes: ${"x".repeat(141)}\n` }));
  assert.deepStrictEqual([long.ok, long.problems], [false, ["spacesheep.yaml: makes is over 140 characters"]]);
});

test("spacesheep.yaml's space: is a space's address or its link", () => {
  for (const space of ["@ana/hello", "https://spacesheep.dev/@ana/hello"]) {
    const ok = lint(write({ ...skill(), "my-skill/spacesheep.yaml": `space: "${space}"\n` }));
    assert.strictEqual(ok.ok, true, ok.problems.join("; "));
  }
  const bad = lint(write({ ...skill(), "my-skill/spacesheep.yaml": "space: hello\n" }));
  assert.deepStrictEqual([bad.ok, bad.problems], [false, ['spacesheep.yaml: space must be a space\'s address in quotes, like "@you/its-name", or its link']]);
});

test("the three refusals are the import's words, and refuse", () => {
  const none = lint(write({ "README.md": "# Nothing\n", "docs/a.md": "a\n" }));
  assert.deepStrictEqual([none.ok, none.problems], [false, [SAID.none]]);
  assert.strictEqual(SAID.none, "No skill here: the repo needs one top-level folder with a SKILL.md.");

  const several = lint(write({ ...skill("bravo"), ...skill("alpha") }));
  assert.deepStrictEqual(several.problems, ["More than one skill here (alpha, bravo): a repo holds one skill."]);

  const root = write({ "my-skill/SKILL.md": SKILL_MD("other-name") });
  assert.deepStrictEqual(lint(root).problems, ['The folder "my-skill" and the skill\'s name "other-name" differ: they must match.']);
  let said = "";
  assert.strictEqual(run(root, {}, (s) => { said += s; }), 1);
  assert.match(said, /can't become a version: 1 problem\n {4}- The folder "my-skill"/);
});

test("the checker's own problems come through as it says them", () => {
  const c = lint(write({ ...skill(), "my-skill/tool.exe": "MZ" }));
  assert.strictEqual(c.ok, false);
  assert.deepStrictEqual(c.problems, ["bad_path: tool.exe: this kind of file isn't accepted in a skill"]);
});

test("what spacesheep.yaml declares it may ask for is taken, and left to Spacesheep", () => {
  const root = write({ ...skill(), "my-skill/spacesheep.yaml": "title: Hello\nscopes:\n  any.scope: why\nsends_to:\n  - example.com\n" });
  const c = lint(root);
  assert.strictEqual(c.ok, true, c.problems.join("; "));
  assert.deepStrictEqual(c.declares, ["scopes", "sends_to"]);
  let said = "";
  run(root, {}, (s) => { said += s; });
  assert.match(said, /declares scopes, sends_to: Spacesheep checks what it may ask for when it takes a release/);
  assert.match(said, /checks it again when it takes a release/);
});

test("in a git repo, files git ignores aren't checked: a release is read from the commit", () => {
  const root = write({ ...skill(), ".gitignore": ".DS_Store\n", "my-skill/.DS_Store": "junk" });
  execFileSync("git", ["init", "-q", root]);
  assert.strictEqual(lint(root).ok, true);
  // Outside git, every file is read, as it would be uploaded.
  fs.rmSync(path.join(root, ".git"), { recursive: true });
  assert.deepStrictEqual(lint(root).problems, ["bad_path: .DS_Store: this kind of file isn't accepted in a skill"]);
});

test("`spacesheep skills lint` asks the server nothing, and exits 0 or 1", async () => {
  const asked = [];
  const server = http.createServer((req, res) => { asked.push(req.url); res.writeHead(404).end(); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const env = {
    ...process.env, SPACESHEEP_ORIGIN: `http://127.0.0.1:${server.address().port}`, SPACESHEEP_CONFIG_DIR: tmp(),
    SPACESHEEP_NO_UPDATE_CHECK: "1", SPACESHEEP_KEY: "",
  };
  const exit = (args) => new Promise((resolve) => {
    const p = spawn(process.execPath, [BIN, ...args], { env, stdio: "ignore" });
    p.on("exit", resolve);
  });
  try {
    const good = write(skill());
    assert.strictEqual(await exit(["skills", "lint", good]), 0);
    assert.strictEqual(await exit(["skills", "lint", write({ "README.md": "x\n" }), "--json"]), 1);
    assert.deepStrictEqual(asked, []);
    // Every other `skills …` is the server's: it asks for the doors table, not this command.
    assert.strictEqual(await exit(["skills", "add", "owner/name"]), 1);
    assert.ok(asked.some((u) => u.startsWith("/v1/doors.json")), `asked: ${asked.join(", ")}`);
  } finally {
    server.close();
  }
});

test("in a git repo, a skill folder git ignores is no second skill: it never enters the commit", () => {
  const root = write({ ...skill(), ...skill("draft"), ".gitignore": "draft/\n" });
  execFileSync("git", ["init", "-q", root]);
  const c = lint(root);
  assert.strictEqual(c.ok, true, c.problems.join("; "));
  assert.strictEqual(c.name, "my-skill");
  // Not ignored, it is a second skill.
  fs.rmSync(path.join(root, ".gitignore"));
  assert.deepStrictEqual(lint(root).problems, [SAID.several(["draft", "my-skill"])]);
});

test("a symlink is refused as the import refuses it, in git or not, and what it points at is never read", () => {
  const root = write({ ...skill(), "shared.txt": "Example text.\n" });
  fs.symlinkSync("../shared.txt", path.join(root, "my-skill/example.txt"));
  fs.symlinkSync("../nowhere.txt", path.join(root, "my-skill/gone.txt"));
  const said = ["example.txt is a symlink: a skill holds its own files.", "gone.txt is a symlink: a skill holds its own files."];
  assert.deepStrictEqual(said, [SAID.link("example.txt"), SAID.link("gone.txt")]);
  for (const inGit of [false, true]) {
    if (inGit) execFileSync("git", ["init", "-q", root]);
    const c = lint(root);
    assert.deepStrictEqual([c.ok, c.hash, c.problems], [false, null, said], inGit ? "in git" : "outside git");
  }
  let out = "";
  assert.strictEqual(run(root, {}, (s) => { out += s; }), 1);
  assert.match(out, /can't become a version: 2 problems\n {4}- example\.txt is a symlink: a skill holds its own files\./);
});

test("a repo inside the skill folder is refused as a submodule, not skipped", () => {
  const root = write({ ...skill(), "my-skill/vendor/lib.md": "Vendored.\n" });
  execFileSync("git", ["init", "-q", path.join(root, "my-skill/vendor")]);
  execFileSync("git", ["init", "-q", root]);
  assert.deepStrictEqual(lint(root).problems, ["vendor is a submodule: a skill holds its own files."]);
});
