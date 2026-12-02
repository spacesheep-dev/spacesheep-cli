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
  assert.equal(s.agent_name, "Pointman · @space-builder");
  const plain = await collectSession(os.tmpdir(), { CLAUDECODE: "1", MB_RUN_ID: "1" });
  assert.equal(plain.agent_name, undefined);
});
