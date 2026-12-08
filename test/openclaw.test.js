"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const H = require("../lib/harnesses");
const S = require("../lib/skills");

const ARGV = ["/usr/local/bin/node", "/home/me/.config/spacesheep/cli/bin/spacesheep.js", "mcp"];
const ENTRY = { command: ARGV[0], args: ARGV.slice(1), requestTimeoutMs: 300000 };
const tmpHome = () => fs.mkdtempSync(path.join(os.tmpdir(), "ss-claw-"));
const claw = (home, env = {}) => H.harnesses({ home, platform: "linux", env }).find((h) => h.id === "openclaw");

test("OpenClaw is found by its state dir, and absent without one", () => {
  const home = tmpHome();
  assert.strictEqual(claw(home).present, false);
  fs.mkdirSync(path.join(home, ".openclaw"));
  assert.strictEqual(claw(home).present, true);
  assert.strictEqual(claw(home).file, path.join(home, ".openclaw", "openclaw.json"));
});

test("OpenClaw: the server goes at mcp.servers, the rest of openclaw.json stays", () => {
  const home = tmpHome();
  const dir = path.join(home, ".openclaw");
  fs.mkdirSync(dir);
  const file = path.join(dir, "openclaw.json");
  const before = { agents: { defaults: { model: "x" } }, mcp: { sessionIdleTtlMs: 0, servers: { "old sheep": { url: "https://mcp.spacesheep.dev/mcp", transport: "streamable-http" }, docs: { command: "uvx", args: ["mcp-server-fetch"] } } } };
  fs.writeFileSync(file, JSON.stringify(before, null, 2));
  const r = H.install(claw(home), ARGV);
  assert.strictEqual(r.action, "replaced");
  assert.deepStrictEqual(r.replaced, ["old sheep"]);
  const after = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepStrictEqual(after.agents, before.agents);
  assert.strictEqual(after.mcp.sessionIdleTtlMs, 0);
  assert.deepStrictEqual(after.mcp.servers.docs, before.mcp.servers.docs);
  assert.deepStrictEqual(after.mcp.servers.spacesheep, ENTRY);
  assert.strictEqual(H.install(claw(home), ARGV).action, "unchanged");
  const st = H.status(claw(home));
  assert.deepStrictEqual(st.entries.map((e) => e.via), ["bridge"]);
  assert.strictEqual(H.uninstall(claw(home)).action, "removed");
  assert.deepStrictEqual(Object.keys(JSON.parse(fs.readFileSync(file, "utf8")).mcp.servers), ["docs"]);
});

test("OpenClaw with no config yet: the file is made with mcp.servers", () => {
  const home = tmpHome();
  fs.mkdirSync(path.join(home, ".openclaw"));
  assert.strictEqual(H.install(claw(home), ARGV).action, "added");
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(home, ".openclaw", "openclaw.json"), "utf8")), { mcp: { servers: { spacesheep: ENTRY } } });
});

test("OPENCLAW_STATE_DIR and OPENCLAW_CONFIG_PATH move it, as in OpenClaw", () => {
  const home = tmpHome();
  const state = path.join(home, "claw-state");
  fs.mkdirSync(state);
  assert.strictEqual(claw(home, { OPENCLAW_STATE_DIR: state }).file, path.join(state, "openclaw.json"));
  assert.strictEqual(claw(home, { OPENCLAW_STATE_DIR: state, OPENCLAW_CONFIG_PATH: "/etc/claw.json" }).file, "/etc/claw.json");
  assert.strictEqual(claw(home, { OPENCLAW_STATE_DIR: state }).present, true);
});

test("a JSON5 openclaw.json is never rewritten here: OpenClaw writes the entry itself", () => {
  const home = tmpHome();
  fs.mkdirSync(path.join(home, ".openclaw"));
  const file = path.join(home, ".openclaw", "openclaw.json");
  const text = "{\n  // mine\n  mcp: { servers: {} },\n}\n";
  fs.writeFileSync(file, text);
  const calls = [];
  const ok = H.install(claw(home), ARGV, { run: (cmd, args) => { calls.push([cmd, ...args]); return { status: 0, stdout: "" }; } });
  assert.strictEqual(ok.action, "added");
  assert.deepStrictEqual(calls, [["openclaw", "mcp", "set", "spacesheep", JSON.stringify(ENTRY)]]);
  assert.strictEqual(fs.readFileSync(file, "utf8"), text);
  const missing = H.install(claw(home), ARGV, { run: () => ({ error: Object.assign(new Error("nope"), { code: "ENOENT" }) }) });
  assert.strictEqual(missing.action, "skipped");
  assert.match(missing.error, /openclaw command isn't on PATH/);
  assert.match(missing.error, /openclaw mcp set spacesheep '/);
  assert.strictEqual(H.install(claw(home), ARGV, { dryRun: true, run: () => { throw new Error("ran on a dry run"); } }).action, "added");
});

test("the /sheep skill goes into OpenClaw's skills folder once its state dir exists", () => {
  const home = tmpHome();
  assert.ok(!S.skillTargets({ home, env: {} }).some((t) => t.id === "openclaw"));
  fs.mkdirSync(path.join(home, ".openclaw"));
  const t = S.skillTargets({ home, env: {} }).find((x) => x.id === "openclaw");
  assert.strictEqual(t.file, path.join(home, ".openclaw", "skills", "sheep", "SKILL.md"));
  const skill = `# sheep\n<!-- ${S.MARK}: 9.9.9 -->\n`;
  const [r] = S.installSkills(skill, [t]);
  assert.strictEqual(r.action, "added");
  assert.match(fs.readFileSync(t.file, "utf8"), /^---\nname: sheep\ndescription: "/);
});
