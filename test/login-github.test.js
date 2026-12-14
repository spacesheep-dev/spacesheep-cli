// `spacesheep login --github`. What is pinned: the GitHub token goes to GitHub and
// nowhere else, the proof gist is secret and always deleted, and every way it can fail
// carries a code the command turns into the browser sign-in.
const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const { githubLogin, githubToken, GITHUB_API } = require("../lib/login-github");

const TOKEN = "gho_" + "t".repeat(36);
const WORD = "ssg_" + "0123456789abcdef".repeat(2);
const GIST = "a".repeat(32);
const quiet = () => {};

function serve(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, "127.0.0.1", () => resolve({ srv, origin: `http://127.0.0.1:${srv.address().port}` }));
  });
}
function read(req) {
  return new Promise((resolve) => { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => resolve(b ? JSON.parse(b) : {})); });
}
const json = (res, status, body) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };

/** A stand-in GitHub and a stand-in spacesheep, each recording what it was sent. */
async function world(over = {}) {
  const seen = { github: [], sheep: [] };
  const gh = await serve(async (req, res) => {
    seen.github.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: await read(req) });
    if (req.method === "POST" && req.url === "/gists") return over.gist ? over.gist(res) : json(res, 201, { id: GIST });
    if (req.method === "DELETE") { res.writeHead(204); return res.end(); }
    json(res, 404, {});
  });
  const sheep = await serve(async (req, res) => {
    const body = await read(req);
    seen.sheep.push({ url: req.url, headers: req.headers, body });
    if (req.url === "/api/cli/github/start") return over.start ? over.start(res) : json(res, 200, { word: WORD, file: "spacesheep-sign-in.txt", expires_in: 120 });
    if (req.url === "/api/cli/github/finish") {
      return over.finish ? over.finish(res) : json(res, 200, { key: "ss_" + "k".repeat(48), username: "gh-42", name: body.name, github: "octo", new_account: true, claim_url: "https://spacesheep.dev/claim/" + "c".repeat(48) });
    }
    json(res, 404, {});
  });
  const close = () => { gh.srv.close(); sheep.srv.close(); };
  const run = () => githubLogin(sheep.origin, "devbox", quiet, "claude-code", { env: { GH_TOKEN: TOKEN }, githubApi: gh.origin });
  return { seen, close, run };
}

test("signs in: the word goes into a secret gist, spacesheep gets only the gist's id, the gist is deleted", async () => {
  const w = await world();
  try {
    const got = await w.run();
    assert.equal(got.github, "octo");
    assert.equal(got.username, "gh-42");
    assert.equal(got.name, "devbox");
    assert.equal(got.newAccount, true);
    assert.match(got.claimUrl, /\/claim\/c{48}$/);

    const [make, del] = w.seen.github;
    assert.equal(make.auth, `Bearer ${TOKEN}`);
    assert.equal(make.body.public, false);
    assert.deepEqual(make.body.files, { "spacesheep-sign-in.txt": { content: WORD } });
    assert.equal(del.method, "DELETE");
    assert.equal(del.url, `/gists/${GIST}`);

    // Nothing spacesheep was sent holds the token.
    assert.ok(!JSON.stringify(w.seen.sheep).includes(TOKEN));
    assert.deepEqual(w.seen.sheep[1].body, { word: WORD, gist: GIST, name: "devbox", client: "claude-code" });
  } finally { w.close(); }
});

test("the token only ever goes to api.github.com by default", () => {
  assert.equal(GITHUB_API, "https://api.github.com");
});

test("no token here: says so before any request", async () => {
  await assert.rejects(
    githubLogin("http://127.0.0.1:1", "devbox", quiet, undefined, { env: {}, askGh: async () => "" }),
    (e) => e.code === "ENOGH",
  );
});

test("the token is GH_TOKEN, then GITHUB_TOKEN, then gh's own", async () => {
  assert.equal(await githubToken({ GH_TOKEN: "a", GITHUB_TOKEN: "b" }, async () => "c"), "a");
  assert.equal(await githubToken({ GITHUB_TOKEN: "b" }, async () => "c"), "b");
  assert.equal(await githubToken({}, async () => "c"), "c");
  assert.equal(await githubToken({}, async () => ""), "");
});

test("spacesheep hasn't switched it on: EOFF, and GitHub is never called", async () => {
  const w = await world({ start: (res) => json(res, 404, { error: "not found", code: "github_off" }) });
  try {
    await assert.rejects(w.run(), (e) => e.code === "EOFF");
    assert.equal(w.seen.github.length, 0);
  } finally { w.close(); }
});

test("a token that can't make a gist: EGIST, and spacesheep is never sent a gist", async () => {
  const w = await world({ gist: (res) => json(res, 403, { message: "Resource not accessible by personal access token" }) });
  try {
    await assert.rejects(w.run(), (e) => e.code === "EGIST" && /gist/.test(e.message));
    assert.equal(w.seen.sheep.length, 1);
  } finally { w.close(); }
});

test("a refusal is spacesheep's own words, and the gist is deleted anyway", async () => {
  const w = await world({ finish: (res) => json(res, 403, { error: "That GitHub account is under 30 days old, so it can't sign up this way yet.", code: "github_young" }) });
  try {
    await assert.rejects(w.run(), (e) => e.code === "EREFUSED" && /30 days/.test(e.message));
    assert.equal(w.seen.github.at(-1).method, "DELETE");
  } finally { w.close(); }
});

test("a word that isn't a word never reaches GitHub", async () => {
  const w = await world({ start: (res) => json(res, 200, { word: "rm -rf /", file: "../../x" }) });
  try {
    await assert.rejects(w.run());
    assert.equal(w.seen.github.length, 0);
  } finally { w.close(); }
});
