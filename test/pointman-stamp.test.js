"use strict";
// A Pointman agent's deploy is stamped as Pointman's agent (EXT-198), so the page names it
// "Pointman · @handle" rather than the harness Pointman runs it on. Run: npm test
const { it } = require("node:test");
const assert = require("node:assert");
const os = require("os");
const { collectSession } = require("../lib/session");

it("stamps a Pointman run with its run id and the agent's handle", async () => {
  const s = await collectSession(os.tmpdir(), { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "abc", MB_RUN_ID: "45937", MB_RUN_PERSON_FILE: "/x/run-person/space-builder" });
  assert.equal(s.agent, "claude-code");
  assert.equal(s.extra.pointman_run, "45937");
  assert.equal(s.extra.pointman, "space-builder");
  const named = await collectSession(os.tmpdir(), { MB_RUN_ID: "1", POINTMAN_AGENT: "@editor", MB_RUN_PERSON_FILE: "/x/other" });
  assert.equal(named.extra.pointman, "editor");
  const odd = await collectSession(os.tmpdir(), { MB_RUN_ID: "1", MB_RUN_PERSON_FILE: "/x/a b" });
  assert.equal(odd.extra.pointman, undefined);
  const plain = await collectSession(os.tmpdir(), { CLAUDECODE: "1" });
  assert.equal(plain.extra.pointman_run, undefined);
});
