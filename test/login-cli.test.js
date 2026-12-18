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
const BAD_KEY = "ss_" + "9".repeat(48);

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
// 0.3.0 has browserCode and finishLine (PROD-538), 0.2.0 neither; FAKE_VERSINE_BCODE stands
// in for a release that has them: the code it returns, or "throw". FAKE_VERSINE_NO_FINISHLINE
// leaves finishLine out.
export const browserCode = process.env.FAKE_VERSINE_BCODE ? async ({ platform }) => {
  note("browserCode " + platform);
  if (process.env.FAKE_VERSINE_BCODE === "throw") throw new Error("no browser sign-in is waiting");
  return { code: process.env.FAKE_VERSINE_BCODE, expiresAt: "2026-12-17T20:02:00Z", platform: { name: "Spacesheep", domain: platform }, identity: "idn_1" };
} : undefined;
export const finishLine = process.env.FAKE_VERSINE_BCODE && !process.env.FAKE_VERSINE_NO_FINISHLINE
  ? (code) => { note("finishLine " + code); return "To finish, enter this code on the sign-in page: " + code; }
  : undefined;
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

const ISSUED = () => [200, { key: KEY, username: "ada", name: "devbox", key_prefix: "ss_a1a1", new_account: true }];
const WORD = "ssg_" + "0123456789abcdef".repeat(2);

/**
 * The app, the MCP, GitHub's gist calls and the browser sign-in's start, on one local
 * port. `mcp`: "ok" (KEY and OLD_KEY open it), "500", "drop" (the socket closes), or
 * "empty" (tools/list gets a 200 that is no JSON-RPC answer). `device`: the browser
 * sign-in is approved at once with `issued`, instead of refused. `github: "off"`: the
 * GitHub sign-in isn't switched on (404), so --github falls back to the browser.
 */
async function server({ exchange = ISSUED, issued = KEY, mcp = "ok", device = false, github = "on" } = {}) {
  const hits = [];
  const srv = http.createServer((req, res) => {
    let b = "";
    req.on("data", (d) => (b += d));
    req.on("end", () => {
      hits.push(req.url);
      const send = (status, body, headers = {}) => { res.writeHead(status, { "Content-Type": "application/json", ...headers }); res.end(body === undefined ? "" : JSON.stringify(body)); };
      if (req.url === "/api/cli/versine/exchange") { const [st, body, type] = exchange(); if (type) { res.writeHead(st, { "Content-Type": type }); return res.end(body); } return send(st, body); }
      if (req.url === "/api/account/keys/connect") return send(200, { key: issued, username: "ada" });
      if (req.url === "/api/cli/redeem") return send(200, { key: issued, username: "ada", name: "devbox" });
      if (req.url === "/api/cli/github/start") return github === "off" ? send(404, { error: "not found" }) : send(200, { word: WORD, file: "spacesheep-sign-in.txt" });
      if (req.url === "/api/cli/github/finish") return send(200, { key: issued, username: "gh-1", name: "devbox", github: "octo", new_account: false });
      if (req.url === "/api/streams") return send(200, []);
      if (req.url === "/gists") return send(201, { id: "a".repeat(32) });
      if (req.url.startsWith("/gists/")) { res.writeHead(204); return res.end(); }
      if (req.url === "/mcp") {
        if (mcp === "drop") return req.socket.destroy();
        if (mcp === "500") return send(500, { error: "boom" });
        if (![`Bearer ${KEY}`, `Bearer ${OLD_KEY}`].includes(req.headers.authorization)) return send(401, { error: "invalid_token" }, { "WWW-Authenticate": 'Bearer resource_metadata="x"' });
        const msg = JSON.parse(b || "{}");
        hits.push(`mcp:${msg.method}`);
        if (msg.id === undefined) return send(202);
        if (mcp === "empty" && msg.method !== "initialize") return send(200, { message: "unavailable" });
        if (msg.method === "initialize") return send(200, { jsonrpc: "2.0", id: msg.id, result: {} });
        if (msg.method === "tools/list") return send(200, { jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "list_spaces" }] } });
        return send(200, { jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "[]" }] } });
      }
      // The browser sign-in, refused at once: reaching it is what these tests look for.
      if (req.url === "/cli/start") {
        if (!device) return send(500, { error: "no browser in tests" });
        return send(200, { user_code: "ABCD-EFGH", device_code: "dev", authorize_url: "about:blank", interval: 0, expires_in: 30 });
      }
      if (req.url.startsWith("/cli/poll")) return send(200, { status: "authorized", key: issued, username: "ada" });
      send(404, { error: "not found", code: "not_found" });
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return { hits, origin: `http://127.0.0.1:${srv.address().port}`, close: () => srv.close() };
}

/**
 * Runs `spacesheep <args>` from the copy, with its own config dir. `old`: a config
 * already there (true: a working key for @ada, the account Versine signs in as).
 * `env` may be a function of that dir, for variables that name a folder in it. `originsIn: "config"` puts the origins in that
 * config instead of the environment. GitHub's API is sent to the local server by a
 * preload, since the CLI's GitHub address is a constant.
 */
function run(args, origin, env = {}, { old, originsIn = "env", seed, input } = {}) {
  const dir = fs.mkdtempSync(path.join(root, "cfg-"));
  if (seed) seed(dir);
  if (typeof env === "function") env = env(dir);
  const log = path.join(dir, "versine.log");
  const preload = path.join(dir, "github.js");
  fs.writeFileSync(preload, `const f = globalThis.fetch; globalThis.fetch = (u, i) => f(String(u).replace("https://api.github.com", ${JSON.stringify(origin)}), i);`);
  const start = old ? { key: OLD_KEY, username: "ada", ...(old === true ? {} : old) } : {};
  if (originsIn === "config") Object.assign(start, { origin, appOrigin: origin });
  if (old || originsIn === "config") fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify(start));
  const childEnv = {
    PATH: process.env.PATH, HOME: dir, SPACESHEEP_CONFIG_DIR: dir, SPACESHEEP_NO_UPDATE_CHECK: "1", SPACESHEEP_KEY: "",
    FAKE_VERSINE_LOG: log, NODE_OPTIONS: `--require ${preload}`, ...(originsIn === "env" ? { SPACESHEEP_ORIGIN: origin, SPACESHEEP_APP_ORIGIN: origin } : {}), ...env,
  };
  for (const k of ["CI", "GITHUB_ACTIONS"]) if (!(k in env)) delete childEnv[k];
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(cli, "bin", "spacesheep.js"), ...args], { env: childEnv, cwd: dir, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    if (input !== undefined) child.stdin.end(input);
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (status) => {
      let config = null;
      try { config = JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8")); } catch {}
      const versine = fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "";
      resolve({ status, stdout, stderr, config, versine, dir });
    });
  });
}
const clean = (r) => {
  const all = r.stdout + r.stderr;
  assert.ok(!all.includes(ID_TOKEN) && !/eyJ[\w-]{4,}\./.test(all), "an ID token was printed");
  assert.ok(!all.includes(KEY) && !all.includes(OLD_KEY) && !all.includes(BAD_KEY), "a key was printed");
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
  const s = await server({ exchange: () => [200, { key: BAD_KEY, username: "ada", name: "devbox" }] });
  try {
    const r = await run(["login"], s.origin, {}, { old: true });
    assert.equal(r.status, 3);
    assert.equal(r.config.key, OLD_KEY);
    assert.match(r.stderr, /unchanged/);
    assert.ok(!s.hits.includes("/cli/start"));
    clean(r);
  } finally { s.close(); }
});

test("an answer that isn't a key leaves the old sign-in, and no browser opens", async () => {
  const s = await server({ exchange: () => [200, { key: ID_TOKEN, username: "ada" }] });
  try {
    const r = await run(["login"], s.origin, { SPACESHEEP_DEBUG: "1" }, { old: true });
    assert.notEqual(r.status, 0);
    assert.equal(r.config.key, OLD_KEY);
    assert.ok(!s.hits.includes("/cli/start"));
    clean(r);
  } finally { s.close(); }
});

for (const [why, env, exchange, line] of [
  ["Versine can't prove who this is", { FAKE_VERSINE: "proof" }, undefined, /^\s*Signing in through the browser instead\./m],
  ["spacesheep hasn't switched it on", {}, () => [404, { error: "not found", code: "versine_off" }], null],
  ["spacesheep refuses the token", {}, () => [403, { error: "That token is for another platform.", code: "versine_wrong_audience" }], /Signing in with no browser didn't work: That token is for another platform\. Signing in through the browser instead\./],
]) {
  test(`${why}: the browser sign-in takes over`, async () => {
    const s = await server(exchange ? { exchange } : {});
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
  const s = await server({ exchange: () => [403, "<html>Blocked by policy</html>", "text/html"] });
  try {
    const r = await run(["login"], s.origin);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /proxy or a network allowlist/);
    assert.ok(!s.hits.includes("/cli/start"));
    clean(r);
  } finally { s.close(); }
});

for (const [what, args, env] of [
  ["--github", ["login", "--github"], { GH_TOKEN: "gho_" + "t".repeat(36) }],
  ["--code", ["login", "--code", "ssc_" + "0".repeat(32)], {}],
  ["--scope stream", ["login", "--scope", "stream"], {}],
  ["--browser", ["login", "--browser"], {}],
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
    assert.ok(!/no browser didn't work|browser instead/.test(r.stderr));
  } finally { fs.renameSync(`${mod}.off`, mod); s.close(); }
});

// Each way in that issues a key, checked before it is saved: the old sign-in stays
// whenever the check isn't a plain yes.
const CODE = "ssc_" + "0".repeat(32);
const WAYS = [
  ["Versine", ["login"], {}],
  ["--github", ["login", "--github"], { GH_TOKEN: "gho_" + "t".repeat(36) }],
  ["--code", ["login", "--code", CODE], {}],
];
for (const [way, args, env] of WAYS) {
  test(`${way}: a key that works is saved with the origins it came from`, async () => {
    const s = await server();
    try {
      const r = await run(args, s.origin, env, { originsIn: "config" });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.config.key, KEY);
      assert.equal(r.config.origin, s.origin, "the MCP origin from config was dropped");
      assert.equal(r.config.appOrigin, s.origin, "the app origin from config was dropped");
      clean(r);
    } finally { s.close(); }
  });

  test(`${way}: a key the MCP refuses leaves the old sign-in and exits 3`, async () => {
    const s = await server({ issued: BAD_KEY, exchange: () => [200, { key: BAD_KEY, username: "ada" }] });
    try {
      const r = await run(args, s.origin, env, { old: true });
      assert.equal(r.status, 3, r.stderr);
      assert.equal(r.config.key, OLD_KEY);
      assert.ok(!s.hits.includes("/cli/start"));
      clean(r);
    } finally { s.close(); }
  });

  for (const mcp of ["500", "drop"]) {
    test(`${way}: an MCP that ${mcp === "500" ? "fails" : "drops the connection"} leaves the old sign-in and exits 1`, async () => {
      const s = await server({ mcp });
      try {
        const r = await run(args, s.origin, env, { old: true });
        assert.equal(r.status, 1, r.stderr);
        assert.equal(r.config.key, OLD_KEY);
        assert.match(r.stderr, /nothing was saved/);
        assert.ok(!s.hits.includes("/cli/start"));
        clean(r);
      } finally { s.close(); }
    });
  }

  test(`${way}: SPACESHEEP_KEY doesn't answer for a key the MCP refuses`, async () => {
    const s = await server({ issued: BAD_KEY, exchange: () => [200, { key: BAD_KEY }] });
    try {
      const r = await run(args, s.origin, { ...env, SPACESHEEP_KEY: OLD_KEY });
      assert.equal(r.status, 3, r.stderr);
      assert.equal(r.config, null);
      clean(r);
    } finally { s.close(); }
  });
}

for (const [why, exchange, code] of [
  ["a 200 with no key", () => [200, {}], null],
  ["a 200 with a code and no key", () => [200, { code: "versine_ok" }], null],
  ["a server failure", () => [503, { error: "down", code: "internal" }], /failed while signing in/],
  ["a refusal that isn't Versine's", () => [403, { error: "This account has too many keys.", code: "key_cap" }], /too many keys/],
]) {
  test(`${why}: login stops, without the browser`, async () => {
    const s = await server({ exchange });
    try {
      const r = await run(["login"], s.origin, {}, { old: true });
      assert.equal(r.status, 1, r.stderr);
      assert.equal(r.config.key, OLD_KEY);
      assert.ok(!s.hits.includes("/cli/start"));
      if (code) assert.match(r.stderr, code);
      clean(r);
    } finally { s.close(); }
  });
}

test("a machine name with the issued key in it is never saved or printed", async () => {
  const s = await server({ exchange: () => [200, { key: KEY, username: "ada", name: `box_${KEY}` }] });
  try {
    const r = await run(["login", "--name", "devbox"], s.origin);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.config.machine, "devbox");
    clean(r);
  } finally { s.close(); }
});

for (const [what, args] of [["install", ["install", "--no-skill"]], ["sessions install", ["sessions", "install"]], ["memory install", ["memory", "install"]]]) {
  test(`${what} in CI with no key: exit 3, and no sign-in starts`, async () => {
    const s = await server();
    try {
      const r = await run(args, s.origin, { CI: "1" });
      assert.equal(r.status, 3, r.stderr);
      assert.equal(r.versine, "");
      assert.ok(!s.hits.includes("/cli/start") && !s.hits.includes("/api/cli/versine/exchange"));
      clean(r);
    } finally { s.close(); }
  });
}

test("install signs in through Versine and keeps the key it checked", async () => {
  const s = await server();
  try {
    const r = await run(["install", "--no-skill"], s.origin, {}, { originsIn: "config" });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.versine, /idToken/);
    assert.equal(r.config.key, KEY);
    assert.equal(r.config.appOrigin, s.origin);
    assert.match(r.stderr, /from Versine/);
    clean(r);
  } finally { s.close(); }
});

for (const [flag, value] of [["--code", CODE], ["--key", "ss_" + "c".repeat(48)]]) {
  test(`install ${flag}: a key the MCP refuses is never saved`, async () => {
    const s = await server({ issued: BAD_KEY });
    try {
      const r = await run(["install", "--no-skill", flag, value], s.origin, {}, { old: true });
      assert.notEqual(r.status, 0, r.stderr);
      assert.equal(r.config.key, OLD_KEY);
      clean(r);
    } finally { s.close(); }
  });
}

for (const [way, args, env] of [...WAYS, ["install", ["install", "--no-skill"], {}], ["install --code", ["install", "--no-skill", "--code", CODE], {}]]) {
  test(`${way}: a 200 from the MCP that isn't an answer leaves the old sign-in`, async () => {
    const s = await server({ mcp: "empty" });
    try {
      const r = await run(args, s.origin, env, { old: way.startsWith("install") ? { key: undefined } : true });
      assert.equal(r.status, 1, r.stderr);
      assert.notEqual(r.config && r.config.key, KEY);
      if (!way.startsWith("install")) assert.equal(r.config.key, OLD_KEY);
      clean(r);
    } finally { s.close(); }
  });
}

test("the browser sign-in: a key the MCP refuses is never saved", async () => {
  const s = await server({ issued: BAD_KEY, device: true });
  try {
    const r = await run(["login"], s.origin, { FAKE_VERSINE: "proof" }, { old: true });
    assert.equal(r.status, 3, r.stderr);
    assert.equal(r.config.key, OLD_KEY);
    clean(r);
  } finally { s.close(); }
});

test("the browser sign-in: a key that works is checked once and saved", async () => {
  const s = await server({ device: true });
  try {
    const r = await run(["login"], s.origin, { FAKE_VERSINE: "proof" }, { old: true, originsIn: "config" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.config.key, KEY);
    assert.equal(r.config.origin, s.origin);
    clean(r);
  } finally { s.close(); }
});

test("install --code checks the new key once", async () => {
  const s = await server();
  try {
    const r = await run(["install", "--no-skill", "--code", CODE], s.origin);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.config.key, KEY);
    assert.equal(s.hits.filter((h) => h === "mcp:tools/list").length, 1);
  } finally { s.close(); }
});

test("after login, a library with browserCode adds the code that finishes the browser's sign-in", async () => {
  const s = await server();
  try {
    const r = await run(["login", "--name", "devbox"], s.origin, { FAKE_VERSINE_BCODE: "WXYZ-2345" });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.versine, /browserCode spacesheep\.dev\nfinishLine WXYZ-2345/);
    assert.match(r.stderr, /✓ Signed in as @ada on "devbox"[\s\S]*To finish, enter this code on the sign-in page: WXYZ-2345\n/);
    assert.equal(r.stdout, "");
    clean(r);
  } finally { s.close(); }
});

test("a library with browserCode but no finishLine still prints the same line", async () => {
  const s = await server();
  try {
    const r = await run(["login", "--name", "devbox"], s.origin, { FAKE_VERSINE_BCODE: "K7QM-4PXR", FAKE_VERSINE_NO_FINISHLINE: "1" });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /To finish, enter this code on the sign-in page: K7QM-4PXR\n/);
    clean(r);
  } finally { s.close(); }
});

for (const [why, env] of [
  ["today's library has no browserCode", {}],
  ["browserCode fails", { FAKE_VERSINE_BCODE: "throw" }],
  ["browserCode returns something that isn't a code", { FAKE_VERSINE_BCODE: "not a code" }],
]) {
  test(`${why}: login still succeeds, with no code line`, async () => {
    const s = await server();
    try {
      const r = await run(["login", "--name", "devbox"], s.origin, env);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.config.key, KEY);
      assert.doesNotMatch(r.stderr, /To finish/);
      clean(r);
    } finally { s.close(); }
  });
}

// `mcp add <agent>`: one entry, on the key `login` saved, with no sign-in of its own.
for (const [which, file, check] of [
  ["codex", ".codex/config.toml", (text, bin) => {
    assert.match(text, /\[mcp_servers\.spacesheep\]/);
    assert.ok(text.includes(bin), text);
    assert.match(text, /\[mcp_servers\.other\]/, "another server was dropped");
  }],
  ["claude", ".claude.json", (text, bin) => {
    const j = JSON.parse(text);
    assert.equal(j.mcpServers.spacesheep.type, "http");
    assert.match(j.mcpServers.spacesheep.url, /\/mcp$/);
    assert.ok(j.mcpServers.spacesheep.headersHelper.includes(bin) && / mcp headers$/.test(j.mcpServers.spacesheep.headersHelper), j.mcpServers.spacesheep.headersHelper);
    assert.deepEqual(j.mcpServers.other, { type: "http", url: "https://example.com/mcp" }, "another server was dropped");
    assert.equal(j.numStartups, 3);
  }],
]) {
  test(`mcp add ${which}: writes its spacesheep entry on the saved key, and nothing else`, async () => {
    const s = await server();
    try {
      const seed = (dir) => {
        if (which === "codex") { fs.mkdirSync(path.join(dir, ".codex")); fs.writeFileSync(path.join(dir, file), '[mcp_servers.other]\ncommand = "other"\n'); }
        else { fs.mkdirSync(path.join(dir, ".claude")); fs.writeFileSync(path.join(dir, file), JSON.stringify({ numStartups: 3, mcpServers: { other: { type: "http", url: "https://example.com/mcp" } } })); }
        // Another agent on the same machine stays untouched.
        fs.mkdirSync(path.join(dir, ".cursor"));
      };
      const r = await run(["mcp", "add", which], s.origin, {}, { old: true, seed });
      assert.equal(r.status, 0, r.stderr);
      check(fs.readFileSync(path.join(r.dir, file), "utf8"), path.join(cli, "bin", "spacesheep.js"));
      assert.ok(!fs.existsSync(path.join(r.dir, ".cursor", "mcp.json")), "another agent was connected");
      assert.match(r.stderr, which === "codex" ? /A new Codex task shows the tools\./ : /A new Claude Code session shows the tools\./);
      // The key was checked against the tools; no sign-in, no browser, no Versine.
      assert.ok(s.hits.includes("mcp:tools/list"));
      assert.ok(!s.hits.includes("/cli/start") && !s.hits.includes("/api/cli/versine/exchange"));
      assert.equal(r.versine, "");
      // Nothing that isn't the config entry: no skills.
      assert.ok(!fs.existsSync(path.join(r.dir, ".claude", "skills")) && !fs.existsSync(path.join(r.dir, ".codex", "skills")));
      clean(r);
      // The key itself is in no file mcp add wrote.
      assert.ok(!fs.readFileSync(path.join(r.dir, file), "utf8").includes(OLD_KEY));
    } finally { s.close(); }
  });
}

test("mcp add with no saved key says to run login first, and signs nothing in", async () => {
  const s = await server();
  try {
    const r = await run(["mcp", "add", "codex"], s.origin);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /run `npx spacesheep login` first, then `npx spacesheep mcp add codex`/);
    // Only the doors table every command reads at start: no sign-in, no key check.
    assert.deepEqual(s.hits.filter((h) => h !== "/v1/doors.json"), []);
    assert.equal(r.versine, "");
    assert.ok(!fs.existsSync(path.join(r.dir, ".codex", "config.toml")));
  } finally { s.close(); }
});

test("mcp add names only codex or claude", async () => {
  const s = await server();
  try {
    for (const args of [["mcp", "add"], ["mcp", "add", "cursor"]]) {
      const r = await run(args, s.origin, {}, { old: true });
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /usage: spacesheep mcp add codex \| claude/);
    }
    assert.deepEqual(s.hits.filter((h) => h !== "/v1/doors.json"), []);
  } finally { s.close(); }
});

// The browser code finishes a Versine sign-in, so it is asked for only right after one.
test("a Versine sign-in prints the browser code", async () => {
  const s = await server();
  try {
    const r = await run(["login"], s.origin, { FAKE_VERSINE_BCODE: "WXYZ-2345" });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.versine, /browserCode/);
    assert.match(r.stderr, /To finish, enter this code on the sign-in page: WXYZ-2345/);
    clean(r);
  } finally { s.close(); }
});

for (const [why, args, env, opts] of [
  ["Versine can't prove who this is, so the browser signs in", ["login"], { FAKE_VERSINE: "proof" }, {}],
  ["--github didn't work, so the browser signs in", ["login", "--github"], { GH_TOKEN: "gho_" + "t".repeat(36) }, { github: "off" }],
  ["--browser", ["login", "--browser"], {}, {}],
]) {
  test(`${why}: no browser code is asked for or printed`, async () => {
    const s = await server({ device: true, ...opts });
    try {
      const r = await run(args, s.origin, { ...env, FAKE_VERSINE_BCODE: "WXYZ-2345" });
      assert.equal(r.status, 0, r.stderr);
      assert.ok(s.hits.includes("/cli/start"), "the browser sign-in didn't run");
      assert.equal(r.config.key, KEY);
      assert.doesNotMatch(r.versine, /browserCode/);
      assert.doesNotMatch(r.stderr, /To finish|WXYZ-2345/);
      clean(r);
    } finally { s.close(); }
  });
}

test("--browser never calls Versine and signs in through the browser", async () => {
  const s = await server({ device: true });
  try {
    const r = await run(["login", "--browser"], s.origin);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.versine, "");
    assert.ok(!s.hits.includes("/api/cli/versine/exchange"));
    assert.ok(s.hits.includes("/cli/start"));
    assert.equal(r.config.key, KEY);
  } finally { s.close(); }
});

// A key saved for one account is never swapped for another's by a Versine sign-in.
test("a key saved for another account is kept, and login says how to switch", async () => {
  const s = await server();
  try {
    const r = await run(["login"], s.origin, { FAKE_VERSINE_BCODE: "WXYZ-2345" }, { old: { username: "grace" } });
    assert.equal(r.status, 1, r.stderr);
    assert.equal(r.config.key, OLD_KEY);
    assert.equal(r.config.username, "grace");
    assert.match(r.stderr, /already signed in to spacesheep as @grace, and Versine signed in as @ada/);
    assert.match(r.stderr, /run `spacesheep logout`, then `spacesheep login`/);
    // Never checked, never saved, and no code for a sign-in that wasn't kept.
    assert.ok(!s.hits.includes("mcp:tools/list"));
    assert.doesNotMatch(r.stderr, /To finish/);
    assert.ok(!s.hits.includes("/cli/start"));
    clean(r);
  } finally { s.close(); }
});

test("--json: another account's saved key is a stable error code", async () => {
  const s = await server();
  try {
    const r = await run(["login", "--json"], s.origin, {}, { old: { username: "grace" } });
    assert.equal(r.status, 1, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.ok, false);
    assert.equal(j.error.code, "account_mismatch");
    assert.equal(j.saved_username, "grace");
    assert.equal(j.versine_username, "ada");
    assert.equal(r.config.key, OLD_KEY);
    clean(r);
  } finally { s.close(); }
});

for (const [what, old] of [["the same account", { username: "ada" }], ["the same account, spelled in another case", { username: "Ada" }], ["a saved key with no username", { username: undefined }]]) {
  test(`${what}: the saved key is refreshed`, async () => {
    const s = await server();
    try {
      const r = await run(["login", "--json"], s.origin, { FAKE_VERSINE_BCODE: "WXYZ-2345" }, { old });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.config.key, KEY);
      assert.equal(r.config.username, "ada");
      const j = JSON.parse(r.stdout);
      assert.equal(j.ok, true);
      assert.equal(j.via, "versine");
      assert.equal(j.browser_code, "WXYZ-2345");
      clean(r);
    } finally { s.close(); }
  });
}

test("--browser signs in over a key saved for another account", async () => {
  const s = await server({ device: true });
  try {
    const r = await run(["login", "--browser"], s.origin, {}, { old: { username: "grace" } });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.config.key, KEY);
    assert.equal(r.versine, "");
  } finally { s.close(); }
});

// `mcp add claude` writes only the active Claude config, `mcp add codex` only CODEX_HOME's.
const CLAUDE_HOMES = (dir) => {
  fs.mkdirSync(path.join(dir, ".claude"));
  fs.writeFileSync(path.join(dir, ".claude.json"), JSON.stringify({ numStartups: 1 }));
  fs.mkdirSync(path.join(dir, ".claude-work"));
  fs.writeFileSync(path.join(dir, ".claude-work", ".claude.json"), JSON.stringify({ numStartups: 2 }));
};
const hasEntry = (file) => !!(JSON.parse(fs.readFileSync(file, "utf8")).mcpServers || {}).spacesheep;

test("mcp add claude: only the default Claude home, with another one on the machine", async () => {
  const s = await server();
  try {
    const r = await run(["mcp", "add", "claude"], s.origin, {}, { old: true, seed: CLAUDE_HOMES });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(hasEntry(path.join(r.dir, ".claude.json")));
    assert.ok(!hasEntry(path.join(r.dir, ".claude-work", ".claude.json")), "the other Claude home was changed");
  } finally { s.close(); }
});

test("mcp add claude: only CLAUDE_CONFIG_DIR's home when it is set", async () => {
  const s = await server();
  try {
    const r = await run(["mcp", "add", "claude"], s.origin, (dir) => ({ CLAUDE_CONFIG_DIR: path.join(dir, ".claude-work") }), { old: true, seed: CLAUDE_HOMES });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(hasEntry(path.join(r.dir, ".claude-work", ".claude.json")));
    assert.ok(!hasEntry(path.join(r.dir, ".claude.json")), "the default Claude home was changed");
  } finally { s.close(); }
});

test("mcp add codex: only CODEX_HOME's config when it is set", async () => {
  const s = await server();
  try {
    const seed = (dir) => { fs.mkdirSync(path.join(dir, ".codex")); fs.mkdirSync(path.join(dir, "codex-alt")); };
    const r = await run(["mcp", "add", "codex"], s.origin, (dir) => ({ CODEX_HOME: path.join(dir, "codex-alt") }), { old: true, seed });
    assert.equal(r.status, 0, r.stderr);
    assert.match(fs.readFileSync(path.join(r.dir, "codex-alt", "config.toml"), "utf8"), /\[mcp_servers\.spacesheep\]/);
    assert.ok(!fs.existsSync(path.join(r.dir, ".codex", "config.toml")), "~/.codex was changed");
  } finally { s.close(); }
});

// An entry that couldn't be written is a failure, with the reason.
for (const json of [false, true]) {
  test(`mcp add claude${json ? " --json" : ""}: a config that isn't plain JSON fails and says why`, async () => {
    const s = await server();
    try {
      const seed = (dir) => { fs.mkdirSync(path.join(dir, ".claude")); fs.writeFileSync(path.join(dir, ".claude.json"), "{ // not json\n"); };
      const r = await run(["mcp", "add", "claude", ...(json ? ["--json"] : [])], s.origin, {}, { old: true, seed });
      assert.equal(r.status, 1, r.stderr);
      assert.equal(fs.readFileSync(path.join(r.dir, ".claude.json"), "utf8"), "{ // not json\n");
      if (json) {
        const j = JSON.parse(r.stdout);
        assert.equal(j.ok, false);
        assert.equal(j.error.code, "install_failed");
        assert.match(j.error.message, /isn't plain JSON/);
      } else {
        assert.match(r.stderr, /couldn't add spacesheep to Claude Code .*isn't plain JSON/);
        assert.doesNotMatch(r.stderr, /shows the tools/);
      }
      clean(r);
    } finally { s.close(); }
  });
}

// A saved key for a known account stays when the sign-in names no account, or one
// that isn't a username.
for (const [what, username] of [["no username", undefined], ["a username that isn't one", "not a name!"], ["a username with a control character", "ada\u0007"]]) {
  test(`a Versine sign-in with ${what} keeps a key saved for a known account`, async () => {
    const s = await server({ exchange: () => [200, { key: KEY, name: "devbox", ...(username === undefined ? {} : { username }) }] });
    try {
      const r = await run(["login", "--json"], s.origin, {}, { old: { username: "grace" } });
      assert.equal(r.status, 1, r.stderr);
      const j = JSON.parse(r.stdout);
      assert.equal(j.error.code, "account_mismatch");
      assert.equal(j.saved_username, "grace");
      assert.equal(j.versine_username, null);
      assert.equal(r.config.key, OLD_KEY);
      assert.ok(!s.hits.includes("mcp:tools/list"));
      clean(r);
    } finally { s.close(); }
  });
}

test("a saved key with no username is refreshed by a sign-in that names no account", async () => {
  const s = await server({ exchange: () => [200, { key: KEY, name: "devbox" }] });
  try {
    const r = await run(["login"], s.origin, {}, { old: { username: undefined } });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.config.key, KEY);
  } finally { s.close(); }
});

// `mcp add` replaces only the entry called spacesheep: other connections to spacesheep
// (a work and a personal one) stay.
test("mcp add claude keeps other spacesheep connections", async () => {
  const s = await server();
  try {
    const work = { type: "http", url: "https://mcp.spacesheep.dev/mcp", headers: { Authorization: "Bearer ${WORK}" } };
    const personal = { command: "node", args: ["/opt/spacesheep/bin/spacesheep.js", "mcp"] };
    const seed = (dir) => {
      fs.mkdirSync(path.join(dir, ".claude"));
      fs.writeFileSync(path.join(dir, ".claude.json"), JSON.stringify({ mcpServers: { "spacesheep-work": work, "spacesheep-personal": personal, spacesheep: { type: "http", url: "https://old.example/mcp" } } }));
    };
    const r = await run(["mcp", "add", "claude"], s.origin, {}, { old: true, seed });
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(fs.readFileSync(path.join(r.dir, ".claude.json"), "utf8"));
    assert.deepEqual(j.mcpServers["spacesheep-work"], work);
    assert.deepEqual(j.mcpServers["spacesheep-personal"], personal);
    assert.match(j.mcpServers.spacesheep.headersHelper, / mcp headers$/);
  } finally { s.close(); }
});

test("mcp add codex keeps other spacesheep connections", async () => {
  const s = await server();
  try {
    const others = '[mcp_servers.spacesheep-work]\nurl = "https://mcp.spacesheep.dev/mcp"\n\n[mcp_servers.spacesheep-personal]\ncommand = "node"\nargs = ["/opt/spacesheep/bin/spacesheep.js", "mcp"]\n';
    const seed = (dir) => { fs.mkdirSync(path.join(dir, ".codex")); fs.writeFileSync(path.join(dir, ".codex", "config.toml"), others + '\n[mcp_servers.spacesheep]\ncommand = "old"\n'); };
    const r = await run(["mcp", "add", "codex"], s.origin, {}, { old: true, seed });
    assert.equal(r.status, 0, r.stderr);
    const text = fs.readFileSync(path.join(r.dir, ".codex", "config.toml"), "utf8");
    assert.ok(text.startsWith(others), text);
    assert.equal(text.match(/^\[mcp_servers\.spacesheep\]$/gm).length, 1);
    assert.doesNotMatch(text, /command = "old"/);
  } finally { s.close(); }
});

// A spacesheep server Codex's config defines inline can't take a [mcp_servers.spacesheep]
// table beside it: the file is left as it was, and the add fails.
for (const inline of ['[mcp_servers]\nspacesheep = { command = "old" }\n', 'mcp_servers.spacesheep = { command = "old" }\n', 'mcp_servers = { other = { command = "x" } }\n']) {
  test(`mcp add codex with ${JSON.stringify(inline.split("\n")[0])}: fails, and the file is unchanged`, async () => {
    const s = await server();
    try {
      const seed = (dir) => { fs.mkdirSync(path.join(dir, ".codex")); fs.writeFileSync(path.join(dir, ".codex", "config.toml"), inline); };
      const r = await run(["mcp", "add", "codex"], s.origin, {}, { old: true, seed });
      assert.equal(r.status, 1, r.stderr);
      assert.equal(fs.readFileSync(path.join(r.dir, ".codex", "config.toml"), "utf8"), inline);
      assert.match(r.stderr, /couldn't add spacesheep to Codex .*(inline|left alone)/);
    } finally { s.close(); }
  });
}

// A key read from stdin has no known owner: the username saved for the key it replaces
// goes, so the account check never takes the new key for the old account.
for (const [what, args] of [["install --key -", ["install", "--no-skill", "--key", "-"]], ["keys save", ["keys", "save"]]]) {
  test(`${what}: the replaced key's username isn't kept`, async () => {
    const s = await server();
    try {
      const r = await run(args, s.origin, {}, { old: { username: "grace" }, input: KEY + "\n" });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.config.key, KEY);
      assert.equal(r.config.username, undefined);
      clean(r);
    } finally { s.close(); }
  });
}

test("a config that isn't JSON is never overwritten by a Versine sign-in", async () => {
  const s = await server();
  try {
    const bad = '{"key": "' + OLD_KEY + '", "username": "grace",\n';
    const r = await run(["login"], s.origin, {}, { seed: (dir) => fs.writeFileSync(path.join(dir, "config.json"), bad) });
    assert.equal(r.status, 1, r.stderr);
    assert.equal(fs.readFileSync(path.join(r.dir, "config.json"), "utf8"), bad);
    assert.match(r.stderr, /isn't a JSON object, so the new key wasn't saved over it/);
    clean(r);
  } finally { s.close(); }
});

test("mcp add codex replaces a spacesheep table written with a quoted path", async () => {
  const s = await server();
  try {
    const seed = (dir) => { fs.mkdirSync(path.join(dir, ".codex")); fs.writeFileSync(path.join(dir, ".codex", "config.toml"), '["mcp_servers".spacesheep]\ncommand = "old"\n'); };
    const r = await run(["mcp", "add", "codex"], s.origin, {}, { old: true, seed });
    assert.equal(r.status, 0, r.stderr);
    const text = fs.readFileSync(path.join(r.dir, ".codex", "config.toml"), "utf8");
    assert.doesNotMatch(text, /"mcp_servers"|command = "old"/);
    assert.equal(text.match(/^\[mcp_servers\.spacesheep\]$/gm).length, 1);
  } finally { s.close(); }
});
