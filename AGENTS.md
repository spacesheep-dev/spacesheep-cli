# spacesheep CLI

## Every argument is in the schema

A command that calls spacesheep is generated from the server's doors table
(`lib/doors.js`), which is built from `proto/spacesheep/v1/` in
[spacesheep-dev/spacesheep](https://github.com/spacesheep-dev/spacesheep). A new call,
input or field goes in that `.proto` first. Never add a hand-written verb, flag or request
body for it, or a key in a free-form map like the session's `extra`: a value the CLI sends
on an existing call uses a declared field of that call's message (James, 2026-12-02, EXT-198).
