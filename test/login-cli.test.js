// `spacesheep login` as a person or an agent runs it: the real bin/spacesheep.js in a
// child process, a stand-in @versine/cli in a copy's own node_modules (no switch in the
// CLI for tests), and a local server for the app, the MCP and the browser sign-in.
// What is pinned: a key is saved only once it works, only Versine's own failures end in
// the browser, the flags that pick another way never reach Versine, and neither the
// ID token nor the key shows on stdout or stderr, even in debug mode.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { spawn } = require("node:child_process");

const ID_TOKEN = "eyJhbGciOiJFUzI1NiJ9." + "p".repeat(80) + "." + "s".repeat(86);
const KEY = "ss_" + "a1".repeat(24);
const OLD_KEY = "ss_" + "0f".repeat(24);

// The stand-in library: what the real one does at its edges. It writes its own lines
// on stderr, notes each call in a file, and proves or fails as FAKE_VERSINE says.
const FAKE = `
import fs from "node:fs";
const note = (s) => process.env.FAKE_VERSINE_LOG && fs.appendFileSync(process.env.FAKE_VERSINE_LOG, s + "\\n");
export function configureNetwork() { note("configureNetwork"); }
export async function idToken({ platform }) {
  note("idToken " + platform);
  process.stderr.write("  versine  Proving your identity\\n");
  if (process.env.FAKE_VERSINE === "proof") {
    const e = new Error("No sign-in on this machine proves who you are.");
    e.code = "no_method"; e.hint = "Sign in to GitHub with gh auth login.";
    throw e;
  }
  process.stderr.write("  versine  Signed in as a***@example.com\\n");
  return { platform: { name: "Spacesheep", domain: platform }, identity: "idn_1", idToken: ${JSON.stringify(ID_TOKEN)} };
}
`;

let root, cli;
test.before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "ss-login-cli-"));
  cli = path.join(root, "cli");
  const repo = path.join(__dirname, "..");
  for (const part of ["bin", "lib", "package.json"]) fs.cpSync(path.join(repo, part), path.join(cli, part), { recursive: true });
  const mod = path.join(cli, "node_modules", "@versine", "cli");
  fs.mkdirSync(mod, { recursive: true });
  fs.writeFileSync(path.join(mod, "package.json"), JSON.stringify({ name: "@versine/cli", version: "0.2.0", type: "module", exports: { ".": "./index.js" } }));
  fs.writeFileSync(path.join(mod, "index.js"), FAKE);
});
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

/** The app, the MCP and the browser sign-in's start, on one local port. */
async function server(exchange = () => [200, { key: KEY, username: "ada", name: "devbox", key_prefix: "ss_a1a1", new_account: true }]) {
  const hits = [];
  const srv = http.createServer((req, res) => {
    let b = "";
    req.on("data", (d) => (b += d));
    req.on("end", () => {
      hits.push(req.url);
      const send = (status, body, headers = {}) => { res.writeHead(status, { "Content-Type": "application/json", ...headers }); res.end(body === undefined ? "" : JSON.stringify(body)); };
      if (req.url === "/api/cli/versine/exchange") { const [s, body, type] = exchange(); if (type) { res.writeHead(s, { "Content-Type": type }); return res.end(body); } return send(s, body); }
      if (req.url === "/mcp") {
        if (req.headers.authorization !== `Bearer ${KEY}`) return send(401, { error: "invalid_token" }, { "WWW-Authenticate": 'Bearer resource_metadata="x"' });
        const msg = JSON.parse(b || "{}");
        if (msg.id === undefined) return send(202);
        if (msg.method === "initialize") return send(200, { jsonrpc: "2.0", id: msg.id, result: {} });
        return send(200, { jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "[]" }] } });
      }
      // The browser sign-in, refused at once: reaching it is what these tests look for.
      if (req.url === "/cli/start") return send(500, { error: "no browser in tests" });
      send(404, { error: "not found", code: "not_found" });
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return { hits, origin: `http://127.0.0.1:${srv.address().port}`, close: () => srv.close() };
}

/** Runs `spacesheep <args>` from the copy, with its own config dir. */
function run(args, origin, env = {}) {
  const dir = fs.mkdtempSync(path.join(root, "cfg-"));
  const log = path.join(dir, "versine.log");
  if (env.OLD_CONFIG) fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ key: OLD_KEY, username: "old" }));
  const childEnv = {
    PATH: process.env.PATH, HOME: dir, SPACESHEEP_CONFIG_DIR: dir, SPACESHEEP_ORIGIN: origin, SPACESHEEP_APP_ORIGIN: origin,
    SPACESHEEP_NO_UPDATE_CHECK: "1", SPACESHEEP_KEY: "", FAKE_VERSINE_LOG: log, ...env,
  };
  delete childEnv.OLD_CONFIG;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(cli, "bin", "spacesheep.js"), ...args], { env: childEnv, cwd: dir });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (status) => {
      let config = null;
      try { config = JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8")); } catch {}
      const versine = fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "";
      resolve({ status, stdout, stderr, config, versine });
    });
  });
}
const clean = (r) => {
  const all = r.stdout + r.stderr;
  assert.ok(!all.includes(ID_TOKEN) && !/eyJ[\w-]{4,}\./.test(all), "an ID token was printed");
  assert.ok(!all.includes(KEY) && !all.includes(OLD_KEY), "a key was printed");
};

test("Versine signs in: the key is checked, then saved, and the account's creation said", async () => {
  const s = await server();
  try {
    const r = await run(["login", "--name", "devbox"], s.origin, { SPACESHEEP_DEBUG: "1" });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.versine, /configureNetwork\nidToken spacesheep\.dev/);
    assert.equal(r.config.key, KEY);
    assert.equal(r.config.username, "ada");
    assert.equal(r.config.machine, "devbox");
    assert.match(r.stderr, /Created your spacesheep account\./);
    assert.match(r.stderr, /✓ Signed in as @ada on "devbox"/);
    assert.match(r.stderr, /versine {2}Signed in/);
    assert.ok(!s.hits.includes("/cli/start"));
    assert.equal(r.stdout, "");
    clean(r);
  } finally { s.close(); }
});

test("a key the MCP refuses is never saved: the old sign-in stays, and no browser opens", async () => {
  const s = await server(() => [200, { key: "ss_" + "9".repeat(48), username: "ada", name: "devbox" }]);
  try {
    const r = await run(["login"], s.origin, { OLD_CONFIG: "1" });
    assert.equal(r.status, 3);
    assert.equal(r.config.key, OLD_KEY);
    assert.match(r.stderr, /unchanged/);
    assert.ok(!s.hits.includes("/cli/start"));
    clean(r);
  } finally { s.close(); }
});

test("an answer that isn't a key leaves the old sign-in, and no browser opens", async () => {
  const s = await server(() => [200, { key: ID_TOKEN, username: "ada" }]);
  try {
    const r = await run(["login"], s.origin, { OLD_CONFIG: "1", SPACESHEEP_DEBUG: "1" });
    assert.notEqual(r.status, 0);
    assert.equal(r.config.key, OLD_KEY);
    assert.ok(!s.hits.includes("/cli/start"));
    clean(r);
  } finally { s.close(); }
});

for (const [why, env, exchange, line] of [
  ["Versine can't prove who this is", { FAKE_VERSINE: "proof" }, undefined, /^\s*Signing in through the browser instead\./m],
  ["spacesheep hasn't switched it on", {}, () => [404, { error: "not found", code: "versine_off" }], null],
  ["spacesheep refuses the token", {}, () => [403, { error: "That token is for another platform.", code: "wrong_audience" }], /Versine sign-in didn't work: That token is for another platform\. Signing in through the browser instead\./],
]) {
  test(`${why}: the browser sign-in takes over`, async () => {
    const s = await server(exchange);
    try {
      const r = await run(["login"], s.origin, { ...env, SPACESHEEP_DEBUG: "1" });
      assert.match(r.versine, /idToken/);
      assert.ok(s.hits.includes("/cli/start"), "the browser sign-in didn't start");
      if (line) assert.match(r.stderr, line);
      else assert.ok(!/browser instead/.test(r.stderr));
      assert.equal(r.config, null);
      clean(r);
    } finally { s.close(); }
  });
}

test("something in between answers for spacesheep: exits nonzero, no browser", async () => {
  const s = await server(() => [403, "<html>Blocked by policy</html>", "text/html"]);
  try {
    const r = await run(["login"], s.origin);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /proxy or a network allowlist/);
    assert.ok(!s.hits.includes("/cli/start"));
    clean(r);
  } finally { s.close(); }
});

for (const [what, args, env] of [
  ["SPACESHEEP_NO_VERSINE=1", ["login"], { SPACESHEEP_NO_VERSINE: "1" }],
  ["--github", ["login", "--github"], { GH_TOKEN: "gho_" + "t".repeat(36) }],
  ["--code", ["login", "--code", "ssc_" + "0".repeat(32)], {}],
  ["--scope stream", ["login", "--scope", "stream"], {}],
]) {
  test(`${what} never calls Versine`, async () => {
    const s = await server();
    try {
      const r = await run(args, s.origin, env);
      assert.equal(r.versine, "");
      assert.ok(!s.hits.includes("/api/cli/versine/exchange"));
      clean(r);
    } finally { s.close(); }
  });
}

test("without the library, login goes to the browser with nothing said about Versine", async () => {
  const s = await server();
  const mod = path.join(cli, "node_modules");
  fs.renameSync(mod, `${mod}.off`);
  try {
    const r = await run(["login"], s.origin);
    assert.ok(s.hits.includes("/cli/start"));
    assert.ok(!/Versine/.test(r.stderr));
  } finally { fs.renameSync(`${mod}.off`, mod); s.close(); }
});
