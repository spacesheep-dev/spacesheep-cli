"use strict";
// A deploy carries the name its runner set (SPACESHEEP_AGENT_NAME), so the page names it that way
// rather than by the harness, which stays recorded. Run: npm test
const { it } = require("node:test");
const assert = require("node:assert");
const os = require("os");
const { collectSession, agentHeaders } = require("../lib/session");
const { buildRequest } = require("../lib/doors");

it("stamps the runner's name beside the harness", async () => {
  const s = await collectSession(os.tmpdir(), { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "abc", SPACESHEEP_AGENT_NAME: " Pointman · @space-builder " });
  assert.equal(s.agent, "claude-code");
  assert.equal(s.agent_name, "Pointman · @space-builder");
  const plain = await collectSession(os.tmpdir(), { CLAUDECODE: "1", MB_RUN_ID: "1" });
  assert.equal(plain.agent_name, undefined);
});

it("says who is calling on every request, so a live status names the agent and not the CLI", () => {
  assert.deepEqual(agentHeaders({ CLAUDECODE: "1", SPACESHEEP_AGENT_NAME: " Pointman · 🐑 " }),
    { "X-SS-Agent": "claude-code", "X-SS-Agent-Name": "Pointman%20%C2%B7%20%F0%9F%90%91" });
  assert.deepEqual(agentHeaders({ CODEX_SESSION_ID: "1" }), { "X-SS-Agent": "codex" });
  assert.deepEqual(agentHeaders({}), {});
  // 80 characters can end inside an emoji: still a header, never a throw.
  assert.doesNotThrow(() => new Headers(agentHeaders({ SPACESHEEP_AGENT_NAME: "x".repeat(79) + "🐑" })));

  const was = process.env.SPACESHEEP_AGENT_NAME;
  process.env.SPACESHEEP_AGENT_NAME = "Pointman";
  try {
    const req = buildRequest({ http: "GET", path: "/v1/spaces", where: "query", cli: {} }, {}, { origin: "https://x.test", version: "0" });
    assert.equal(req.headers["X-SS-Agent-Name"], "Pointman");
  } finally { if (was === undefined) delete process.env.SPACESHEEP_AGENT_NAME; else process.env.SPACESHEEP_AGENT_NAME = was; }
});
