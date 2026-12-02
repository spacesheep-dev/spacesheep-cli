"use strict";
// A deploy carries the name its runner set (SPACESHEEP_AGENT_NAME), so the page names it that way
// rather than by the harness, which stays recorded. Run: npm test
const { it } = require("node:test");
const assert = require("node:assert");
const os = require("os");
const { collectSession } = require("../lib/session");

it("stamps the runner's name beside the harness", async () => {
  const s = await collectSession(os.tmpdir(), { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "abc", SPACESHEEP_AGENT_NAME: " Pointman · @space-builder " });
  assert.equal(s.agent, "claude-code");
  assert.equal(s.extra.agent_name, "Pointman · @space-builder");
  const plain = await collectSession(os.tmpdir(), { CLAUDECODE: "1", MB_RUN_ID: "1" });
  assert.equal(plain.extra.agent_name, undefined);
});

it("talk progress posts a step, or the turn's end, with the machine's key", async () => {
  const { progress } = require("../lib/talk");
  const sent = [];
  const fetchImpl = async (url, init) => { sent.push({ url, init }); return { ok: true, json: async () => ({ ok: true, open: true }) }; };
  const cfg = { resolveKey: () => ({ key: "ss_test" }), appOrigin: () => "https://app.test" };
  assert.deepEqual(await progress("abc", "Editing the intro", fetchImpl, cfg), { ok: true, open: true });
  await progress("abc", null, fetchImpl, cfg, 7);
  assert.equal(sent[0].url, "https://app.test/api/talk/progress");
  assert.equal(sent[0].init.headers.Authorization, "Bearer ss_test");
  assert.deepEqual(JSON.parse(sent[0].init.body), { session: "abc", text: "Editing the intro" });
  assert.deepEqual(JSON.parse(sent[1].init.body), { session: "abc", message_id: 7, done: true });
  const refused = async () => ({ ok: false, status: 403, json: async () => ({ error: "Talking to your sessions is part of Pro and Team." }) });
  await assert.rejects(progress("abc", "x", refused, cfg), /Pro and Team/);
});
