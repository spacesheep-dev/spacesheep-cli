"use strict";
// deploy on the calls that replaced the old tools (1.49): create_upload for the upload link,
// create_space for a new space, create_version for an update, update_space for a new title,
// emoji or description, and (owner only, a call of its own) a new address or organization. The old `stage_begin` and `deploy` names are never called, and what
// the command prints (and --json says) keeps the old answer's names: url, uuid, sha, is_update.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { spawn } = require("child_process");

const conf = fs.mkdtempSync(path.join(os.tmpdir(), "ss-calls-conf-"));
process.env.SPACESHEEP_CONFIG_DIR = conf;
const { deploy, clientOf, publishedAs, stagedSha } = require("../lib/deploy");
const { savedBase } = require("../lib/bases");

const ORIGIN = "https://mcp.example/mcp";
const HTML = "<html><head><title>Q3</title></head><body>q3</body></html>";
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ss-calls-"));
function page(pin) {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "index.html"), HTML);
  fs.writeFileSync(path.join(dir, "logo.svg"), "<svg/>");
  if (pin) fs.writeFileSync(path.join(dir, ".spacesheep.json"), JSON.stringify(pin));
  return dir;
}
const UPLOAD = { upload: { id: "up1", upload_url: "https://stage.example/u", browser_upload_url: "https://stage.example/b", expires_at: "2026-12-28T10:00:00Z" }, preflight: [], already_staged: [] };
const SPACE = { id: "11111111-2222-4333-8444-555555555555", name: "@y/q3", title: "Q3", visibility: "private", url: "https://spacesheep.dev/@y/q3", head: { id: "aaa111aaa111" } };

async function run(dir, opts, answers) {
  const calls = [];
  const client = { url: ORIGIN, call: async (name, args) => {
    calls.push([name, args]);
    const a = name === "create_upload" ? UPLOAD : answers[name];
    if (a === undefined) throw new Error(`Tool ${name} not found`);
    return typeof a === "function" ? a(args) : a;
  } };
  const realFetch = global.fetch;
  const puts = [];
  global.fetch = async (url, init) => {
    const p = new URL(url).searchParams.get("path");
    puts.push(p);
    return { ok: true, json: async () => ({ path: p, sha: stagedSha(p, Buffer.from(init.body)), size: init.body.length }) };
  };
  const prev = process.env.GITHUB_ACTIONS;
  delete process.env.GITHUB_ACTIONS;
  try {
    const r = await deploy(client, dir, opts, () => {});
    return { r, calls, puts, names: calls.map(([n]) => n) };
  } catch (e) {
    e.calls = calls;
    throw e;
  } finally { global.fetch = realFetch; if (prev !== undefined) process.env.GITHUB_ACTIONS = prev; }
}

test("a new space: create_upload with the file list, then create_space in its own words", async () => {
  const dir = page();
  const { r, calls, names, puts } = await run(dir, { title: "Q3", emoji: "📊", description: "The quarter", slug: "q3", visibility: "members", message: "First cut" }, {
    create_space: { space: SPACE },
  });
  assert.deepEqual(names, ["create_upload", "create_space"]);
  assert.deepEqual(puts.sort(), ["index.html", "logo.svg"]);
  const [, upload] = calls[0];
  assert.deepEqual(Object.keys(upload).sort(), ["files", "title", "visibility"]);
  assert.equal(upload.title, "Q3");
  assert.equal(upload.visibility, "members");
  assert.deepEqual(upload.files.find((f) => f.path === "index.html"), { path: "index.html", size: HTML.length, staged_sha: stagedSha("index.html", Buffer.from(HTML)) });
  const [, sent] = calls[1];
  for (const old of ["uuid", "access", "version_name", "session", "base_sha"]) assert.equal(old in sent, false, `no ${old}`);
  assert.equal(sent.title, "Q3");
  assert.equal(sent.emoji, "📊");
  assert.equal(sent.description, "The quarter");
  assert.equal(sent.slug, "q3");
  assert.equal(sent.visibility, "members");
  assert.equal(sent.label, "First cut");
  assert.deepEqual(sent.files.map((f) => Object.keys(f).sort()), [["path", "staged_sha"], ["path", "staged_sha"]]);
  assert.equal(typeof sent.client.name, "string");
  assert.equal("agent" in sent.client, false, "the stamp's agent is the client's name");
  assert.equal(r.uuid, SPACE.id);
  assert.equal(r.url, SPACE.url);
  assert.equal(r.sha, "aaa111aaa111", "a new space's sha is its head");
  assert.equal(r.is_update, false);
  assert.equal(r.team, null);
  assert.match(r.lives_in, /^Personal: in no team/);
  const pin = JSON.parse(fs.readFileSync(path.join(dir, ".spacesheep.json"), "utf-8"));
  assert.deepEqual(pin, { space: SPACE.id, url: SPACE.url, page_title: "Q3" });
  assert.equal(savedBase({ origin: ORIGIN, space: SPACE.id, dir }), "aaa111aaa111");
});

test("an update: create_version on the pinned space with its parent, then update_space for the new words, then its address and org", async () => {
  const dir = page({ space: SPACE.id, url: SPACE.url, page_title: "Q3" });
  await run(dir, {}, { list_versions: null, create_version: { version: { id: "bbb222bbb222" }, space: SPACE, outcome: "saved" } });
  const renamed = { ...SPACE, title: "Q3 final", emoji: "📈" };
  const { r, calls, names } = await run(dir, { title: "Q3 final", emoji: "📈", description: "Final", slug: "q3", org: "acme", visibility: "public" }, {
    create_version: { version: { id: "ccc333ccc333" }, space: SPACE, outcome: "saved" },
    update_space: (args) => ({ space: args.slug ? { ...renamed, name: "@y/q3", url: SPACE.url } : renamed }),
  });
  assert.deepEqual(names, ["create_upload", "create_version", "update_space", "update_space"]);
  assert.deepEqual(Object.keys(calls[0][1]).sort(), ["files", "space", "title"], "an update's upload names the space, not a visibility");
  const [, sent] = calls[1];
  assert.equal(sent.space, SPACE.id);
  assert.equal(sent.parent, "bbb222bbb222", "built on what this folder published last");
  assert.equal(sent.label, "Deploy from CLI");
  for (const k of ["title", "emoji", "description", "slug", "org", "visibility", "team", "uuid", "base_sha", "version_name", "session"]) assert.equal(k in sent, false, `create_version takes no ${k}`);
  assert.deepEqual(calls[2][1], { space: SPACE.id, title: "Q3 final", emoji: "📈", description: "Final" });
  assert.deepEqual(calls[3][1], { space: SPACE.id, slug: "q3", org: "acme" }, "--slug wins over the title's; --org goes with it");
  assert.equal(r.is_update, true);
  assert.equal(r.sha, "ccc333ccc333");
  assert.equal(r.uuid, SPACE.id);
  assert.equal(r.space.title, "Q3 final");
  assert.equal(r.warnings, undefined, "nothing refused, nothing said");
  assert.equal(savedBase({ origin: ORIGIN, space: SPACE.id, dir }), "ccc333ccc333");
});

test("a refused rename or move never fails the published version, and each is said", async () => {
  const dir = page({ space: SPACE.id });
  const { r } = await run(dir, { slug: "q4", title: "Q4", base: "bbb222bbb222" }, {
    create_version: { version: { id: "ddd444ddd444" }, space: SPACE, outcome: "saved" },
    update_space: (args) => {
      const why = args.slug ? "Only the owner can change who can open a space, its address or where it lives." : "A space needs a title.";
      throw Object.assign(new Error(why), { info: { code: args.slug ? "forbidden" : "invalid", message: why, violations: [] } });
    },
  });
  assert.equal(r.sha, "ddd444ddd444");
  assert.equal(r.url, SPACE.url);
  assert.match(r.warnings[0], /^the new title wasn't saved \(A space needs a title\.\): the version was published/);
  assert.equal(r.warnings[1], `--slug wasn't applied (Only the owner can change who can open a space, its address or where it lives.): the version was published at ${SPACE.url}.`);
});

test("a new title moves the address with it, as the old deploy did; an editor's keeps the link, said nothing", async () => {
  const dir = page({ space: SPACE.id });
  const moved = { ...SPACE, title: "Q4 plan", name: "@y/q4-plan", url: "https://spacesheep.dev/@y/q4-plan" };
  const owner = await run(dir, { title: "Q4 plan", base: "bbb222bbb222" }, {
    create_version: { version: { id: "ddd444ddd444" }, space: SPACE, outcome: "saved" },
    update_space: (args) => ({ space: args.slug ? moved : { ...SPACE, title: "Q4 plan" } }),
  });
  assert.deepEqual(owner.calls.filter(([n]) => n === "update_space").map(([, a]) => a), [{ space: SPACE.id, title: "Q4 plan" }, { space: SPACE.id, slug: "Q4 plan" }]);
  assert.equal(owner.r.url, moved.url);
  const editor = await run(dir, { title: "Q4 plan", base: "bbb222bbb222" }, {
    create_version: { version: { id: "eee444eee444" }, space: SPACE, outcome: "saved" },
    update_space: (args) => {
      if (!args.slug) return { space: { ...SPACE, title: "Q4 plan" } };
      throw Object.assign(new Error("Only the owner can change…"), { info: { code: "forbidden", message: "Only the owner can change…", violations: [] } });
    },
  });
  assert.equal(editor.r.url, SPACE.url);
  assert.equal(editor.r.warnings, undefined);
  // The same title as now moves nothing: no second call.
  const same = await run(dir, { title: "Q3", base: "bbb222bbb222" }, {
    create_version: { version: { id: "fff444fff444" }, space: SPACE, outcome: "saved" },
    update_space: { space: SPACE },
  });
  assert.deepEqual(same.calls.filter(([n]) => n === "update_space").map(([, a]) => a), [{ space: SPACE.id, title: "Q3" }]);
});

test("--org '' on an update makes the space personal", async () => {
  const dir = page({ space: SPACE.id });
  const { calls } = await run(dir, { org: "", base: "bbb222bbb222" }, {
    create_version: { version: { id: "ddd444ddd444" }, space: SPACE, outcome: "saved" },
    update_space: { space: SPACE },
  });
  assert.deepEqual(calls.filter(([n]) => n === "update_space").map(([, a]) => a), [{ space: SPACE.id, org: "" }]);
});

test("a merged save says so and keeps the version it was built on as the folder's base", async () => {
  const dir = page({ space: SPACE.id });
  const { r } = await run(dir, { base: "bbb222bbb222" }, { create_version: { version: { id: "eee555eee555" }, space: SPACE, outcome: "merged" } });
  assert.deepEqual(r.merged, { outcome: "merged", merged: [], kept: [], base_sha: "bbb222bbb222" });
  assert.equal(r.outcome, "merged");
  assert.equal(savedBase({ origin: ORIGIN, space: SPACE.id, dir }), "bbb222bbb222");
});

test("a merge with no base sent keeps the base the server took, so the folder isn't held", async () => {
  const dir = page({ space: SPACE.id });
  const { r } = await run(dir, {}, {
    list_versions: null,
    create_version: { version: { id: "eee555eee555" }, space: SPACE, outcome: "merged", merged_files: ["index.html"], kept_files: ["logo.svg"], merge_base: "abc123abc123" },
  });
  assert.deepEqual(r.merged, { outcome: "merged", merged: ["index.html"], kept: ["logo.svg"], base_sha: "abc123abc123" });
  assert.equal(savedBase({ origin: ORIGIN, space: SPACE.id, dir }), "abc123abc123");
});

test("a refused preflight stops before any upload or publish", async () => {
  const dir = page();
  const refused = { ...UPLOAD, preflight: ["6,000 files — the Free plan holds at most 200 per space."] };
  const calls = [];
  const client = { url: ORIGIN, call: async (name, args) => { calls.push([name, args]); return name === "create_upload" ? refused : { space: SPACE }; } };
  await assert.rejects(deploy(client, dir, {}, () => {}), /this deploy would be refused — nothing was uploaded:\n  • 6,000 files — the Free plan holds at most 200 per space\./);
  assert.deepEqual(calls.map(([n]) => n), ["create_upload"]);
});

test("the session stamp becomes the client: agent is its name, everything else as it is", () => {
  assert.deepEqual(clientOf({ agent: "codex", machine: "mac-1", session_id: "s1", extra: { cli: "spacesheep-cli/1.49.0" } }),
    { name: "codex", machine: "mac-1", session_id: "s1", extra: { cli: "spacesheep-cli/1.49.0" } });
  assert.equal(clientOf(null), null);
  assert.equal(clientOf({}), null);
});

test("the new answers read as the old names", () => {
  const team = { ...SPACE, team: { id: "t-1", name: "Acme" }, team_access: "view" };
  assert.deepEqual(
    (({ uuid, url, sha, is_update, team: t, lives_in }) => ({ uuid, url, sha, is_update, team: t, lives_in }))(publishedAs({ space: team }, false)),
    { uuid: SPACE.id, url: SPACE.url, sha: "aaa111aaa111", is_update: false, team: { id: "t-1", name: "Acme" }, lives_in: "Acme: its members can view it." });
  const v = publishedAs({ version: { id: "fff666fff666" }, space: SPACE, outcome: "replayed" }, true);
  assert.equal(v.sha, "fff666fff666");
  assert.deepEqual(v.merged, { outcome: "replayed", merged: [], kept: [] });
  assert.equal(publishedAs({ version: { id: "x" }, space: SPACE, outcome: "saved" }, true).merged, undefined);
});

test("the server's warnings, lives_in and talk ride through", () => {
  const r = publishedAs({ space: SPACE, warnings: ["Image hero.png has no alt text."], lives_in: "Acme (12 members, acme.com): its members can view it.", talk: "Talk is on." }, false);
  assert.deepEqual(r.warnings, ["Image hero.png has no alt text."]);
  assert.equal(r.lives_in, "Acme (12 members, acme.com): its members can view it.");
  assert.equal(r.talk, "Talk is on.");
  const none = publishedAs({ space: SPACE, warnings: [], lives_in: "", talk: "" }, false);
  assert.equal(none.warnings, undefined);
  assert.match(none.lives_in, /^Personal: in no team/);
  assert.equal(none.talk, undefined);
});

// ---------------------------------------------------------------- what the command prints

function server(answers) {
  const seen = [];
  const table = new Map(Object.entries(answers));
  const s = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      const send = (status, o) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(o === undefined ? "" : JSON.stringify(o)); };
      if (req.method === "PUT") { const p = new URL(req.url, "http://x").searchParams.get("path"); return send(200, { path: p, sha: stagedSha(p, Buffer.from(body)), size: body.length }); }
      if (req.url === "/v1/doors.json") return send(404, { code: "not_found", message: "none" });
      const m = JSON.parse(body);
      if (m.method === "notifications/initialized") return send(202);
      if (m.method === "initialize") return send(200, { jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "t", version: "0" } } });
      const { name, arguments: args } = m.params;
      seen.push(name);
      const a = name === "create_upload" ? { ...UPLOAD, upload: { ...UPLOAD.upload, upload_url: `http://127.0.0.1:${s.address().port}/up` } } : table.get(name);
      if (a === undefined) return send(200, { jsonrpc: "2.0", id: m.id, result: { isError: true, content: [{ type: "text", text: `Tool ${name} not found` }] } });
      const answer = typeof a === "function" ? a(args) : a;
      // As the server's door answers (packages/mcp/src/doors/register.ts toolResult): JSON text and structuredContent.
      return send(200, { jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: JSON.stringify(answer, null, 2) }], structuredContent: answer } });
    });
  });
  return new Promise((r) => s.listen(0, "127.0.0.1", () => r({ s, seen, origin: `http://127.0.0.1:${s.address().port}` })));
}
function cli(args, env, cwd) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(__dirname, "..", "bin", "spacesheep.js"), ...args], { cwd, env: { PATH: process.env.PATH, SPACESHEEP_QUIET: "1", ...env } });
    let out = "", err = "";
    p.stdout.on("data", (d) => { out += d; });
    p.stderr.on("data", (d) => { err += d; });
    p.on("close", (code) => resolve({ code, out, err }));
  });
}

test("end to end: Created, then Updated, the URL on stdout and the old names in --json", async () => {
  const { s, seen, origin } = await server({
    create_space: { space: SPACE },
    create_version: { version: { id: "bbb222bbb222" }, space: SPACE, outcome: "saved" },
    list_versions: { versions: [] },
  });
  const env = { SPACESHEEP_ORIGIN: origin, SPACESHEEP_KEY: "ss_test", SPACESHEEP_CONFIG_DIR: tmp(), HOME: tmp() };
  try {
    const dir = page();
    // Not quiet: the lines a person reads go to stderr.
    const made = await cli(["deploy", dir], { ...env, SPACESHEEP_QUIET: "", SPACESHEEP_NO_UPDATE_CHECK: "1" }, dir);
    assert.equal(made.code, 0, made.err);
    assert.equal(made.out, `${SPACE.url}\n`);
    assert.match(made.err, new RegExp(`✓ Created ${SPACE.url}\\n  ⌂ Lives in Personal: in no team\\.`));
    const again = await cli(["deploy", dir, "--json"], env, dir);
    assert.equal(again.code, 0, again.err);
    const r = JSON.parse(again.out);
    assert.deepEqual({ url: r.url, uuid: r.uuid, sha: r.sha, is_update: r.is_update }, { url: SPACE.url, uuid: SPACE.id, sha: "bbb222bbb222", is_update: true });
    assert.deepEqual(seen.filter((n) => n !== "list_versions"), ["create_upload", "create_space", "create_upload", "create_version"]);
    assert.ok(!seen.includes("deploy") && !seen.includes("stage_begin"));
  } finally { s.close(); }
});
