"use strict";
// The fake server's side of a deploy, in the new calls' shapes: create_upload's answer, and
// a test's short answer ({uuid, url, sha, team, merged}) as create_space's ({space}) or
// create_version's ({version, space, outcome}). A refusal ({error}) or a plain text passes as is.

const UPLOAD = { upload: { id: "up1", upload_url: "https://stage.example/u", browser_upload_url: "https://stage.example/b" }, preflight: [], already_staged: [] };
const PUBLISH = new Set(["create_space", "create_version"]);

function asAnswer(name, a) {
  if (!a || typeof a !== "object" || typeof a.error === "string" || !("uuid" in a)) return a;
  const space = { id: a.uuid, url: a.url };
  if (a.sha) space.head = { id: a.sha };
  if (a.team) { space.team = { id: a.team.id, name: a.team.name }; if (a.team.access) space.team_access = a.team.access; }
  if (name === "create_space") return { space };
  return { version: { id: a.sha }, space, outcome: a.merged ? "merged" : "saved" };
}

/** The arguments of the deploy's publish call (create_space or create_version). */
const publishOf = (calls) => (calls.find(([n]) => PUBLISH.has(n)) || [])[1];

module.exports = { UPLOAD, PUBLISH, asAnswer, publishOf };
