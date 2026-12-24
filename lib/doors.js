// The generic door: `spacesheep <noun> <verb>` runs any call in the server's doors
// table, GET <SPACESHEEP_ORIGIN>/v1/doors.json. Each method's `cli` entry is the whole
// contract (command, usage, args, flags, replaces), so nothing here knows any one call.
//
//   table    fetched with no key, cached per origin in SPACESHEEP_CONFIG_DIR/doors/,
//            used as it is for the server's max-age, then revalidated by ETag (waiting
//            at most REVALIDATE_TIMEOUT: the cached copy runs meanwhile), when that copy
//            can run the command line; one that can't is asked for as if none were cached. A 404 (a
//            server without /v1) is cached too, for MISSING_TTL, and today's
//            hand-written commands run unchanged.
//   command  `<noun> <verb>` from cli.command, or an old name in cli.replaces
//            (`talk reply <text> --to N` → talk-messages create --text … --reply-to N).
//   request  method `http`; `{a.b}` in `path` filled from the inputs (an id is left out
//            of the rest; a name stays in it too, so the server never has to guess which
//            it got); the rest in the query (`where: query`) or a JSON body, keyed by
//            input name as the server's codec takes them; Bearer <the saved key>.
//   answer   printed as text (a caller's `lines` for today's commands that keep their own);
//            --json prints the body as it came. An error is ErrorInfo
//            {code, message, violations}: on stderr, exit 1 (--json prints it). A wrong
//            command line exits 2 before any request.
//
// SPACESHEEP_DOORS_FILE reads the table from a file instead (a server branch's
// shared/doors.json, before its /v1/doors.json is up).
"use strict";

const fs = require("fs");
const path = require("path");
const { agentHeaders } = require("./session");

const MISSING_TTL = 10 * 60 * 1000;
const FETCH_TIMEOUT = 5000;
// One of today's commands asking for the table on a fresh config waits no longer than
// this, so a machine with no network runs it almost as soon as before.
const PROBE_TIMEOUT = 1500;
// A word that only the table can run, with no table cached: nothing runs without it, so
// it waits out a server's cold start (staging's first answer took 5 to 7 s, 6 Nov).
const NEED_TIMEOUT = 12000;
// With a table cached that can run the line, a revalidation waits no longer than this.
const REVALIDATE_TIMEOUT = PROBE_TIMEOUT;

class UsageError extends Error {
  constructor(message, usage) { super(message); this.code = "EUSAGE"; this.usage = usage; }
}

// ---------------------------------------------------------------- the table

function cachePath(configDir, origin) {
  const name = String(origin).replace(/\/+$/, "").replace(/[^A-Za-z0-9.-]+/g, "_");
  return path.join(configDir, "doors", `${name}.json`);
}
function readCache(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}
function writeCache(file, entry) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify(entry) + "\n", { mode: 0o600 });
  } catch { /* a read-only config dir only costs the next call a full fetch */ }
}
const isTable = (t) => t && Array.isArray(t.services);

/** The table this origin serves, or null when it has none (404). Network trouble falls
 *  back on the cached copy; `offline` reads only the cache (help, and hand-written
 *  commands deciding whether the table names them). `can(table)` says whether a cached
 *  copy runs this command line: one that can't (a call the server added since) is asked
 *  for in full, as if none were cached. With no copy that can, `trouble` hears why
 *  (no answer in time, HTTP 503…), unlike a 404. */
async function loadTable({ origin, configDir, fetchImpl = fetch, now = Date.now(), offline = false, timeout = FETCH_TIMEOUT, env = process.env, trouble = null, can = null }) {
  if (env.SPACESHEEP_DOORS_FILE) {
    const t = JSON.parse(fs.readFileSync(env.SPACESHEEP_DOORS_FILE, "utf8"));
    if (!isTable(t)) throw new Error(`${env.SPACESHEEP_DOORS_FILE} isn't a doors table (no services)`);
    return t;
  }
  const file = cachePath(configDir, origin);
  const cached = readCache(file);
  const table = cached && isTable(cached.table) ? cached.table : null;
  if (offline) return table;
  if (cached && cached.missing && now - (cached.fetched_at || 0) < MISSING_TTL) return null;
  const usable = !!table && (!can || can(table));
  if (usable && cached.max_age && now - (cached.fetched_at || 0) < cached.max_age * 1000) return table;
  const headers = { Accept: "application/json" };
  if (table && cached.etag) headers["If-None-Match"] = cached.etag;
  const wait = usable ? Math.min(timeout, REVALIDATE_TIMEOUT) : timeout;
  const url = `${String(origin).replace(/\/+$/, "")}/v1/doors.json`;
  const none = (why) => { if (!usable && trouble) trouble({ url, why }); return table; };
  let resp;
  try {
    resp = await fetchImpl(url, { headers, signal: AbortSignal.timeout(wait) });
  } catch (e) {
    return none(e && (e.name === "TimeoutError" || e.name === "AbortError") ? `no answer in ${wait / 1000} s` : `couldn't connect (${(e && e.cause && e.cause.code) || (e && e.message) || e})`);
  }
  const maxAge = (h) => { const m = /max-age=(\d+)/i.exec((resp.headers.get(h) || "")); return m ? Number(m[1]) : null; };
  if (resp.status === 304 && table) {
    writeCache(file, { ...cached, fetched_at: now, max_age: maxAge("cache-control") });
    return table;
  }
  if (resp.status === 404) { writeCache(file, { origin, missing: true, fetched_at: now }); return null; }
  // A 401 or 403 is a server from before /v1 (production until it has the table): no table, as a 404.
  if (resp.status === 401 || resp.status === 403) return table;
  if (!resp.ok) return none(`HTTP ${resp.status}`);
  let fresh;
  try { fresh = JSON.parse(await resp.text()); } catch { return none("an answer that isn't JSON"); }
  if (!isTable(fresh)) return none("an answer that isn't the table");
  writeCache(file, { origin, etag: resp.headers.get("etag") || null, fetched_at: now, max_age: maxAge("cache-control"), table: fresh });
  return fresh;
}

// ---------------------------------------------------------------- commands

const methodsOf = (table) => table.services.flatMap((s) => s.methods || []).filter((m) => m.cli && m.cli.command);
const words = (command) => command.replace(/^spacesheep\s+/, "").trim().split(/\s+/);

/** The command line's door: its method, how many words name it, and the old name it
 *  came in by (a `replaces` entry), if any. Longest name first: `talk listen` before `talk`.
 *  A command that replaces today's command of the same name (`sessions list`) comes in by
 *  that entry, so today's flags still map (`--offset` → after). */
function match(table, argv) {
  const lead = [];
  for (const a of argv) { if (a.startsWith("-")) break; lead.push(a); if (lead.length === 2) break; }
  const ms = methodsOf(table);
  for (let n = lead.length; n >= 1; n--) {
    const key = lead.slice(0, n).join(" ");
    const m = ms.find((x) => words(x.cli.command).join(" ") === key);
    if (m) return { method: m, used: n, via: (m.cli.replaces || []).find((r) => r.command && words(r.command).join(" ") === key) || null };
    const old = ms.flatMap((x) => (x.cli.replaces || []).filter((r) => r.command && words(r.command).join(" ") === key).map((r) => ({ method: x, used: n, via: r })));
    if (old.length) return old;          // several: the one whose `when` is given (resolve() picks)
  }
  return null;
}
/** Does the table name this first word at all (a noun, or an old command's first word)? */
function namesWord(table, word) {
  return methodsOf(table).some((m) => words(m.cli.command)[0] === word || (m.cli.replaces || []).some((r) => r.command && words(r.command)[0] === word));
}
/** The table's commands under one noun. */
const verbsOf = (table, noun) => methodsOf(table).filter((m) => words(m.cli.command)[0] === noun);

// ---------------------------------------------------------------- the command line

const snake = (s) => s.replace(/-/g, "_");
const pair = (s) => { const i = s.indexOf("="); return i < 0 ? [s, ""] : [s.slice(0, i), s.slice(i + 1)]; };

function inputOf(method, name) {
  return (method.inputs || []).find((d) => d.name === name) || null;
}
const isList = (type) => /^list of /.test(type || "");
/** Does this old name have the method's own name (today's `sessions list` → the new one)? */
const sameName = (method, via) => !!via && words(via.command).join(" ") === words(method.cli.command).join(" ");
const isBool = (type) => type === "true or false";
/** A `set` value that stands for something only the server's lookup knows (options.proto `Replaced.set`). */
const LOOKUP_WORDS = new Set(["@me", "@default", "@flip"]);

/** One raw value (text from the command line) → what the server's codec takes. */
function convert(flag, type, raw, { json, secret }) {
  if (json) {
    if (raw !== null && typeof raw === "object") return raw;
    try { return JSON.parse(raw); } catch { throw new UsageError(`${flag} takes JSON (${type}); got ${secret ? "something else" : JSON.stringify(raw)}`); }
  }
  if (isBool(type)) {
    if (raw === true || raw === "true") return true;
    if (raw === false || raw === "false") return false;
    throw new UsageError(`${flag} takes true or false; got ${JSON.stringify(raw)}`);
  }
  if (type === "integer") {
    if (!/^-?\d+$/.test(String(raw).trim())) throw new UsageError(`${flag} takes a whole number; got ${JSON.stringify(raw)}`);
    return Number(raw);
  }
  if (type === "64-bit whole number") {
    if (!/^-?\d+$/.test(String(raw).trim())) throw new UsageError(`${flag} takes a whole number; got ${JSON.stringify(raw)}`);
    return String(raw).trim();       // protobuf JSON's own form for int64: a string, which every codec takes
  }
  if (type === "number") {
    const n = Number(raw);
    if (String(raw).trim() === "" || !Number.isFinite(n)) throw new UsageError(`${flag} takes a number; got ${JSON.stringify(raw)}`);
    return n;
  }
  if (type === "time" && /^\d+$/.test(String(raw))) return Number(raw);   // Unix ms, as today's tools took it
  const one = /^one of (.+)$/.exec(type || "");
  if (one) {
    const allowed = one[1].split(/,\s*/);
    const v = String(raw).toLowerCase();
    if (!allowed.includes(v)) throw new UsageError(`${flag} takes one of ${allowed.join(", ")}; got ${JSON.stringify(raw)}`);
    return v;
  }
  if (isList(type)) return String(raw).split(",").map((x) => x.trim()).filter(Boolean);
  return String(raw);
}

/** The command line after the command's words → the call's inputs, keyed by input name.
 *  Throws UsageError for anything the table doesn't take. `readStdin` serves `-` for a
 *  JSON or secret flag (a secret never sits on the command line). */
async function parseInputs(found, argv, { env = process.env, readStdin, given = new Map() } = {}) {
  const { method, via } = found;
  const cli = method.cli;
  const same = sameName(method, via);
  const usage = via && !same ? `${via.command} → ${cli.usage}` : cli.usage;
  const byFlag = new Map((cli.flags || []).map((f) => [f.flag, f]));
  const byInput = new Map((cli.flags || []).map((f) => [f.input, f]));
  const renamed = new Map(((via && via.renamed) || []).map(pair));
  const global = { json: false, help: false, out: null };
  const raw = new Map();       // input name → [values]
  const positional = [];
  // An old command's first refusal waits until the whole line is read: a `when` may pick this
  // form on a flag or word further along, and resolve() needs that whatever the order.
  let held = null;
  const refuse = (e) => { if (!via) throw e; held = held || e; };

  // What the line gave, under its old names (`action`, word `2`): a `when` reads these.
  const note = (oldName, value) => { const k = snake(oldName); if (!given.has(k)) given.set(k, []); given.get(k).push(value); };
  // A `when` that picked by value (`action=remove`) has done its work: where the call takes
  // no such input it goes, as the MCP door's forward drops it.
  const picked = via && via.when && via.when.includes("=") ? snake(pair(via.when)[0]) : null;
  // An old command's flag or word → today's input name (`--to` → reply_to, word 1 → text).
  const target = (oldName) => {
    if (snake(oldName) === picked && !inputOf(method, picked)) return null;
    return renamed.has(oldName) ? renamed.get(oldName) || null : snake(oldName);
  };
  const specOf = (name, shown) => {
    const f = byInput.get(name);
    if (f) return { name, flag: f.flag, type: f.type, json: !!f.json, secret: !!f.secret };
    if (cli.args.includes(name) || (via && inputOf(method, name))) {
      const d = inputOf(method, name) || { type: "text" };
      return { name, flag: shown, type: d.type, json: !!d.json, secret: !!d.secret };
    }
    throw new UsageError(`${via ? via.command : cli.command} takes no ${shown}`, usage);
  };
  const specOr = (name, shown) => { try { return specOf(name, shown); } catch (e) { refuse(e); return null; } };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { positional.push(...argv.slice(i + 1)); break; }
    if (a === "--json") { global.json = true; continue; }
    if (a === "-h" || a === "--help") { global.help = true; continue; }
    if (a === "-o" || a === "--out") { global.out = argv[++i]; if (global.out === undefined) refuse(new UsageError(`${a} needs a file`, usage)); continue; }
    if (!a.startsWith("--") || a === "-") { positional.push(a); continue; }
    const [flagName, inline] = a.includes("=") ? pair(a) : [a, undefined];
    let spec;
    if (!via) {
      const f = byFlag.get(flagName) || byFlag.get((FLAG_ALIASES[cli.command] || {})[flagName]);
      if (!f) throw new UsageError(`${cli.command} takes no ${flagName}`, usage);
      spec = specOf(f.input, flagName);
    } else {
      const name = target(flagName.slice(2));
      if (name !== null) spec = specOr(name, flagName);
      if (!spec) {  // `action=`: dropped. One this form doesn't take: refused above, its value goes with it.
        note(flagName.slice(2), inline !== undefined ? inline : argv[i + 1] !== undefined && !argv[i + 1].startsWith("--") ? argv[++i] : true);
        continue;
      }
    }
    let value = inline;
    if (value === undefined) {
      const next = argv[i + 1];
      if (isBool(spec.type)) { if (next === "true" || next === "false") { value = next; i++; } else value = true; }
      else if (next === undefined || (next.startsWith("--") && next !== "--")) { refuse(new UsageError(`${flagName} needs a value (${spec.type})`, usage)); note(flagName.slice(2), true); continue; }
      else { value = next; i++; }
    }
    if (via) note(flagName.slice(2), value);
    if (!raw.has(spec.name)) raw.set(spec.name, { spec, values: [] });
    raw.get(spec.name).values.push(value);
  }
  if (global.help && !held) return { help: true, global };

  // Words after the command: the table's args, in order; an old command's by number.
  // An old command's last word, when it is text, takes the words after it too, as
  // today's did (`talk reply all done` is the text "all done").
  let last = null;
  positional.forEach((w, i) => {
    let name;
    if (!via) {
      name = cli.args[i];
      if (!name) throw new UsageError(`${cli.command} takes ${cli.args.length ? `only <${cli.args.join("> <")}>` : "no words after it"}; got ${JSON.stringify(w)}`, usage);
    } else {
      note(String(i + 1), w);
      name = target(String(i + 1));
      if (name === null) return;
      if (same && name === String(i + 1) && cli.args[i]) name = cli.args[i];   // its own words, as the new command takes them
      if (name === String(i + 1) && last && !last.spec.json && ["text", "Markdown", "a title"].includes(last.spec.type)) {
        last.values[last.values.length - 1] += ` ${w}`;
        return;
      }
      if (name === String(i + 1)) { refuse(new UsageError(`${via.command} takes no word ${JSON.stringify(w)} here`, usage)); return; }
    }
    const spec = specOr(name, `<${name}>`);
    if (!spec) return;
    if (!raw.has(name)) raw.set(name, { spec, values: [] });
    raw.get(name).values.push(w);
    last = raw.get(name);
  });
  if (held) throw held;

  const inputs = {};
  for (const [name, { spec, values }] of raw) {
    const vals = [];
    for (const v of values) vals.push(v === "-" && (spec.json || spec.secret) && readStdin ? (await readStdin()).replace(/\r?\n$/, "") : v);
    if (isList(spec.type) && !spec.json) inputs[name] = vals.flatMap((v) => convert(spec.flag, spec.type, v, spec));
    else {
      if (vals.length > 1) throw new UsageError(`${spec.flag} given ${vals.length} times`, usage);
      inputs[name] = convert(spec.flag, spec.type, vals[0], spec);
    }
  }
  // An old command's fixed values (`talk on` sets enabled=true) fill what the line left out,
  // as the MCP door's forward does. A value it gave stays. The words only a lookup can answer
  // are refused here rather than sent as they are: the line can name the value itself.
  for (const s of (via && via.set) || []) {
    const [name, v] = pair(s);
    const had = inputs[name];
    if (had !== undefined && had !== null && had !== "" && !(Array.isArray(had) && had.length === 0)) continue;
    if (LOOKUP_WORDS.has(v)) throw new UsageError(`${via.command} needs --${name.replace(/_/g, "-")}: this CLI can't work out ${v}`, usage);
    const d = inputOf(method, name);
    inputs[name] = convert(name, d ? d.type : "text", v, { json: d && d.json });
  }
  // A session the flag leaves out: the harness's own (Claude Code, Codex).
  for (const f of cli.flags || []) {
    if (f.env && inputs[f.input] === undefined) {
      const v = f.env.map((k) => env[k]).find(Boolean);
      if (v) inputs[f.input] = convert(f.flag, f.type, v, f);
    }
  }
  // What must be there: required flags, the words, one of each name/id pair. An input an
  // old command takes as a word is named as that word (`versions` needs <space>).
  const word = (input) => [...renamed].some(([k, v]) => /^\d+$/.test(k) && v === input) ? `<${input}>` : null;
  for (const f of cli.flags || []) {
    if (f.required && inputs[f.input] === undefined) throw new UsageError(`${via ? via.command : cli.command} needs ${word(f.input) || `${f.flag} <${f.type}>`}`, usage);
  }
  for (const a of cli.args) {
    const d = inputOf(method, a) || {};
    if ((d.required || d.either) && inputs[a] === undefined && !(d.either && (method.inputs || []).some((x) => x.either === d.either && inputs[x.name] !== undefined)))
      throw new UsageError(`${via ? via.command : cli.command} needs <${a}>`, usage);
  }
  const groups = [...new Set((cli.flags || []).filter((f) => f.either).map((f) => f.either))];
  for (const g of groups) {
    const members = cli.flags.filter((f) => f.either === g);
    if (!members.some((f) => inputs[f.input] !== undefined)) throw new UsageError(`${via ? via.command : cli.command} needs ${members.map((f) => word(f.input)).find(Boolean) || members.map((f) => f.flag).join(" or ")}`, usage);
  }
  return { inputs, global };
}

/** A `replaces` line's `when` (options.proto `Replaced.when`) against what the line gave: an
 *  old flag or word (`space`, `2`), or flag=value (`action=add`) given once, compared as
 *  text. As the MCP door's whenMatches, which reads the old call's arguments too. */
function whenMatches(given, when) {
  const eq = when.indexOf("=");
  const said = given.get(snake(eq < 0 ? when : when.slice(0, eq)));
  if (!said) return false;
  return eq < 0 || (said.length === 1 && String(said[0]) === when.slice(eq + 1));
}

/** Whether this table can run the command line: it has the call, and with `-o` on the line the call answers a file or
 *  a folder. A copy cached from before that (GetSkill without answer_folder) can't, so it's fetched fresh, not run. */
function canRun(table, argv) {
  const found = match(table, argv);
  return !!found && (!(argv.includes("-o") || argv.includes("--out")) || [].concat(found).some((f) => writes(f.method)));
}
const writes = (method) => !!(method.answer_folder || method.answer_bytes || linkAt(method));
/** Where an answer's file link is, from the call's own answer schema: a `download_url` at its top (`[]`) or in its
 *  one item (`["image"]`), else null. `-o` fetches that link (with no key: the link is the credential). */
function linkAt(method) {
  const props = (method.mcp && method.mcp.outputSchema && method.mcp.outputSchema.properties) || {};
  if (props.download_url) return [];
  const item = Object.keys(props).find((k) => props[k] && props[k].properties && props[k].properties.download_url);
  return item ? [item] : null;
}
/** Flags a command also takes under the name people use (`images generate --aspect 16:9`). */
const FLAG_ALIASES = { "spacesheep images generate": { "--aspect": "--aspect-ratio" } };
/** Several old-name matches (a `when` each): the one whose `when` the line meets, else the
 *  one without. A form its `when` picked answers for the line: its refusal is the line's,
 *  never another form's call. */
async function resolve(found, argv, opts) {
  if (!Array.isArray(found)) return { found, parsed: await parseInputs(found, argv, opts) };
  let fallback = null, lastErr = null;
  for (const f of found) {
    const given = new Map();
    try {
      const parsed = await parseInputs(f, argv, { ...opts, given });
      if (parsed.help) return { found: f, parsed };
      if (!f.via.when) { fallback = fallback || { found: f, parsed }; continue; }
      if (whenMatches(given, f.via.when)) return { found: f, parsed };
    } catch (e) {
      if (f.via.when && whenMatches(given, f.via.when)) throw e;
      lastErr = e;
    }
  }
  if (fallback) return fallback;
  throw lastErr || new UsageError(`${found[0].via.command}: none of its forms fit`);
}

// ---------------------------------------------------------------- the request

/** The input that fills a path variable: `{space.id}` takes `space_id`, else `space`
 *  (a name: `ref` says which); `{stream}` takes `stream`. */
function pathValue(method, variable, inputs) {
  const [head, part] = variable.split(".");
  const fits = (method.inputs || []).filter((d) => d.at && d.at[0] === head && (
    part ? (d.at.length === 1 ? !!d.ref : ["id", "name"].includes(d.at[1]) && !!d.ref) : d.at.length === 1));
  const given = fits.filter((d) => inputs[d.name] !== undefined);
  const pick = given.find((d) => d.ref === "id" || d.at[1] === "id") || given[0];
  return pick ? { name: pick.name, value: inputs[pick.name], ref: pick.ref || null } : null;
}

function buildRequest(method, inputs, { origin, key, version }) {
  const rest = { ...inputs };
  const filled = method.path.replace(/\{([^}]+)\}/g, (_, variable) => {
    const p = pathValue(method, variable, inputs);
    if (!p) throw new UsageError(`${method.cli.command} needs ${variable.split(".")[0]}`, method.cli.usage);
    if (p.ref !== "name") delete rest[p.name];     // a name goes as its own input too (team=<name>)
    return encodeURIComponent(String(p.value));
  });
  let url = `${String(origin).replace(/\/+$/, "")}${filled}`;
  const headers = { Accept: "application/json", "User-Agent": `spacesheep-cli/${version}`, ...agentHeaders() };
  if (key) headers.Authorization = `Bearer ${key}`;
  let body;
  if (method.where === "query") {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(rest)) {
      for (const one of Array.isArray(v) ? v : [v]) q.append(k, one !== null && typeof one === "object" ? JSON.stringify(one) : String(one));
    }
    const s = q.toString();
    if (s) url += `?${s}`;
  } else {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(rest);
  }
  return { method: method.http, url, headers, body };
}

// ---------------------------------------------------------------- the answer

/** ErrorInfo from an error body: top level, or under `error`. Anything else gets one. */
function errorInfo(status, text) {
  let b = null;
  try { b = JSON.parse(text); } catch {}
  const e = b && typeof b === "object" ? (b.error && typeof b.error === "object" ? b.error : b) : null;
  if (e && (e.code || e.message)) return { code: e.code || `http_${status}`, message: e.message || `the server answered ${status}`, violations: e.violations || [] };
  return { code: `http_${status}`, message: `the server answered ${status}${text ? `: ${String(text).slice(0, 300)}` : ""}`, violations: [] };
}

/** ErrorInfo in words: its message, then each violation that says more than the message does
 *  ("files.0.size: takes a whole number" as the message isn't said twice). With `word`, the
 *  message ends with its ErrorInfo word, the one a command's --help lists under "can refuse". */
function refusalWords(info, { word = false } = {}) {
  const v = (info.violations || []).map((x) => `${x.field}: ${x.message}`)
    .filter((line, i) => line !== info.message && info.violations[i].message !== info.message)
    .map((line) => `\n    ${line}`).join("");
  return `${info.message}${word && isWord(info.code) ? ` (${info.code})` : ""}${v}`;
}
/** An ErrorInfo word the server sent, not the http_<status> made up for a body without one. */
const isWord = (code) => typeof code === "string" && /^[a-z][a-z_]*$/.test(code);

/** An answer as text: `key: value` lines, nested by two spaces, lists as `- `. */
function plain(v, indent = "") {
  if (v === null || v === undefined) return [];
  if (typeof v !== "object") return [`${indent}${v}`];
  const out = [];
  const scalar = (x) => x === null || typeof x !== "object";
  if (Array.isArray(v)) {
    for (const x of v) {
      if (scalar(x)) { out.push(`${indent}- ${x}`); continue; }
      const lines = plain(x, indent + "  ");
      if (lines.length) out.push(`${indent}- ${lines[0].slice(indent.length + 2)}`, ...lines.slice(1));
      else out.push(`${indent}- {}`);
    }
    return out;
  }
  for (const [k, x] of Object.entries(v)) {
    if (x === undefined || x === "" || (Array.isArray(x) && !x.length) || (x && typeof x === "object" && !Array.isArray(x) && !Object.keys(x).length)) continue;
    if (scalar(x)) out.push(`${indent}${k}: ${x}`);
    else if (Array.isArray(x) && x.every(scalar)) out.push(`${indent}${k}: ${x.join(", ")}`);
    else {
      const lines = plain(x, indent + "  ");
      if (lines.length) out.push(`${indent}${k}:`, ...lines);   // `page: {next: ""}` on the last page: nothing to show
    }
  }
  return out;
}

/** Bytes at the top of an answer (a screenshot, a photo): to -o, never onto the terminal. */
function takeBytes(method, answer, outFile, writeFile) {
  const ab = method.answer_bytes;
  if (!ab || !answer || typeof answer[ab.field] !== "string") return null;
  const bytes = Buffer.from(answer[ab.field], "base64");
  const shown = { ...answer, [ab.field]: outFile ? `${bytes.length} bytes → ${outFile}` : `${bytes.length} bytes (-o FILE writes them)` };
  if (outFile) writeFile(outFile, bytes);
  return shown;
}

/** The file an answer links to (linkAt): fetched and written to -o, the link shown as what was written. Only an
 *  https link, or http on this machine (a local server); a refusal is the call's error, never a file. */
async function takeLink(method, answer, outFile, { fetchImpl = fetch, writeFile = fs.writeFileSync } = {}) {
  const at = linkAt(method);
  if (!at || !outFile) return null;
  const holder = at.length ? answer && answer[at[0]] : answer;
  const url = holder && holder.download_url;
  let u;
  try { u = new URL(url); } catch { throw new Error("the answer has no link to download"); }
  if (!(u.protocol === "https:" || (u.protocol === "http:" && /^(localhost|127\.0\.0\.1)$/.test(u.hostname)))) throw new Error(`refused to download ${u.protocol}//${u.host}: not https`);
  const res = await fetchImpl(u.href, { redirect: "error" });
  if (!res.ok) throw new Error(`the download answered HTTP ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  writeFile(outFile, bytes);
  const done = { ...holder, download_url: `${bytes.length} bytes → ${outFile}` };
  return at.length ? { ...answer, [at[0]]: done } : done;
}

/** A folder of files (`answer_folder` names the call's own fields): `-o FOLDER` writes every file the answer lists,
 *  `-o FILE` with the path input that one file, each file's parts joined. The first answer's served version goes on
 *  every later call, so the folder is one version. A folder is written only when new or empty, and only inside it. */
async function takeFolder(method, { inputs, global: g }, ctx) {
  const af = method.answer_folder, dest = g.out, one = inputs[af.path] !== undefined;
  let served = null;
  const ask = async (more) => {
    const pin = served ? { [af.pin]: served[af.number] } : {};
    const r = await send(method, { ...inputs, ...pin, ...more }, ctx);
    if (r.error) throw Object.assign(new Error(refusalWords(r.error, { word: true })), { info: r.error });
    served = served || (r.answer || {})[af.served];
    if (!served || !served[af.number]) throw new Error(`the answer doesn't say which version it read (no ${af.served})`);
    return r.answer;
  };
  const safe = (p) => {
    if (typeof p !== "string" || !p || path.isAbsolute(p) || p.includes("\\") || p.split("/").includes("..")) throw new Error(`refused ${JSON.stringify(p)}: not a path inside the folder`);
    return p;
  };
  // Every folder under a new or empty one is one this made, so no link in it can send a write elsewhere.
  // Resolved first: `link/` (a trailing slash) would lstat the link's target, not the link.
  const root = path.resolve(dest), st = !one && fs.lstatSync(root, { throwIfNoEntry: false });
  if (st && (!st.isDirectory() || fs.readdirSync(root).length)) throw new Error(`-o writes into a new or empty folder: ${dest} ${st.isSymbolicLink() ? "is a link" : st.isDirectory() ? "has files in it" : "is a file"}`);
  const listed = one ? [inputs[af.path]] : (await ask({ [af.list_with.input]: af.list_with.value }))[af.list];
  if (!Array.isArray(listed)) throw new Error(`the answer lists no ${af.list}`);
  const paths = one ? listed : listed.map(safe), files = [];
  for (const p of paths) {
    const parts = [];
    let offset = 0, before;
    do {
      before = offset;
      const a = await ask({ [af.path]: p, [af.offset]: offset }), f = a[af.file] || {};
      parts.push(f[af.bytes] !== undefined ? Buffer.from(f[af.bytes], "base64") : Buffer.from(f[af.text] || "", "utf8"));
      offset = a[af.next] || 0;
    } while (offset > before);
    const bytes = Buffer.concat(parts), to = one ? root : path.join(root, p);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, bytes, { flag: one ? "w" : "wx" });
    files.push({ path: p, bytes: bytes.length });
    if (!g.json && !one) ctx.out(`  ✓ ${p}  ${bytes.length} bytes`);
  }
  const arg = method.cli.args[0], label = served[af.label] || `v${served[af.number]}`;
  if (g.json) return ctx.out(JSON.stringify({ [one ? "file" : "dir"]: dest, [arg]: inputs[arg], version: label, files }, null, 2));
  ctx.out(one ? `  ✓ ${dest}  ${files[0].bytes} bytes (${inputs[arg]} ${label})` : `Follow ${path.join(dest, "SKILL.md")} (${inputs[arg]} ${label})`);
}

/** One call by its command (`talk-listeners create`), for today's commands built on a new
 *  call: `{ status, answer }` or `{ status, error }` (ErrorInfo), or null when this table has
 *  no such call (the server doesn't serve it yet), so today's tool runs instead. `key()` is
 *  read only once the call is there. Network trouble throws, as today's tool calls do. */
async function call(table, command, inputs, opts) {
  const method = methodsOf(table).find((m) => words(m.cli.command).join(" ") === command);
  return method ? send(method, inputs, opts) : null;
}
async function send(method, inputs, { origin, key, version, fetchImpl = fetch }) {
  const req = buildRequest(method, inputs, { origin, key: key(), version });
  const resp = await fetchImpl(req.url, { method: req.method, headers: req.headers, body: req.body });
  const text = await resp.text();
  if (!resp.ok) return { status: resp.status, error: errorInfo(resp.status, text) };
  let answer = null;
  try { answer = text ? JSON.parse(text) : {}; } catch {}
  return { status: resp.status, answer };
}

// ---------------------------------------------------------------- help

function helpFor(found, meanings) {
  const { method, via } = found;
  const cli = method.cli;
  const lines = [`\n  ${cli.usage}`];
  if (via && !sameName(method, via)) lines.push(`  (${via.command} runs this)`);
  if (method.doc) lines.push(`\n  ${method.doc}`);
  if (cli.args.length) {
    lines.push("");
    for (const a of cli.args) { const d = inputOf(method, a) || {}; lines.push(`    ${`<${a}>`.padEnd(26)} ${d.doc || ""}${d.type ? ` (${d.type})` : ""}`); }
  }
  if ((cli.flags || []).length) {
    lines.push("\n  flags");
    for (const f of cli.flags) {
      const left = `${f.flag}${isBool(f.type) ? "" : ` <${f.json ? "json" : f.type.replace(/^one of .*/, "word")}>`}`;
      const notes = [f.required ? "required" : null, f.either ? `or its ${f.either} pair` : null, ...(f.limits || []), /^one of /.test(f.type) ? f.type : null, f.secret ? "- reads stdin" : null, f.env ? `from $${f.env[0]} when left out` : null].filter(Boolean);
      lines.push(`    ${left.padEnd(26)} ${f.doc || ""}${notes.length ? ` (${notes.join("; ")})` : ""}`);
    }
  }
  lines.push(`    ${"--json".padEnd(26)} print the server's answer as it came`);
  if (method.answer_bytes) lines.push(`    ${"-o, --out <file>".padEnd(26)} write the answer's bytes to a file`);
  if (linkAt(method)) lines.push(`    ${"-o, --out <file>".padEnd(26)} download the file it links to`);
  for (const [alias, flag] of Object.entries(FLAG_ALIASES[cli.command] || {})) lines.push(`    ${alias.padEnd(26)} the same as ${flag}`);
  if (method.answer_folder) lines.push(`    ${"-o, --out <folder>".padEnd(26)} write every file to a new or empty folder (with --${method.answer_folder.path.replace(/_/g, "-")}, that file to <file>)`);
  const words = wordsOf(method.errors);
  if (words.length) lines.push("\n  can refuse", ...refusalLines(words, meanings));
  return lines.join("\n") + "\n\n";
}
/** The ErrorInfo words a list names, as given: anything that isn't one is left out. */
const wordsOf = (list) => (Array.isArray(list) ? list.filter(isWord) : []);
/** One line a word, with what it means where the table says (its top-level error_meanings). */
function refusalLines(words, meanings) {
  const m = meanings && typeof meanings === "object" ? meanings : {};
  return words.map((w) => `    ${w.padEnd(26)} ${typeof m[w] === "string" ? m[w] : ""}`.trimEnd());
}
function nounHelp(table, noun) {
  const ms = verbsOf(table, noun);
  if (!ms.length) return null;
  const w = Math.max(...ms.map((m) => m.cli.usage.length), 20);
  return `\n  spacesheep ${noun} <verb>\n\n` + ms.map((m) => `    ${m.cli.usage.padEnd(Math.min(w, 60))}  ${(m.doc || "").split(/(?<=\.)\s/)[0]}`).join("\n") + "\n\n";
}
/** The table's nouns, one line each, for the top-level --help. */
function tableHelp(table, origin) {
  const nouns = new Map();
  for (const m of methodsOf(table)) { const [n, v] = words(m.cli.command); if (!nouns.has(n)) nouns.set(n, []); nouns.get(n).push(v); }
  const lines = [...nouns].sort(([a], [b]) => a.localeCompare(b)).map(([n, vs]) => `    spacesheep ${n.padEnd(22)} ${vs.join(", ")}`);
  const common = wordsOf(table.common_errors);
  const refuse = common.length ? `\n  Any of them can also refuse:\n${refusalLines(common, table.error_meanings).join("\n")}\n` : "";
  return `\n  From the server (${origin}/v1/doors.json): spacesheep <noun> <verb> [--help]\n${lines.join("\n")}\n${refuse}`;
}

// ---------------------------------------------------------------- run

/** Run one door command line. Resolves the exit code; never calls process.exit. */
async function run(found, argv, ctx) {
  const { out, err, fetchImpl = fetch, env = process.env } = ctx;
  let parsed, chosen;
  try {
    ({ found: chosen, parsed } = await resolve(found, argv, { env, readStdin: ctx.readStdin }));
  } catch (e) {
    if (e.code !== "EUSAGE") throw e;
    err(`\n  ✗ ${e.message}${e.usage ? `\n    usage: ${e.usage}` : ""}\n    (--help for its flags)\n`);
    return 2;
  }
  if (parsed.help) { out(helpFor(chosen, ctx.meanings).replace(/\n$/, "")); return 0; }
  const { method } = chosen;
  if (parsed.global.out && !writes(method)) { err("\n  ✗ -o has nothing to write for this call on this server: its answer is neither a file nor a folder\n"); return 2; }
  // A download is asked for: refused before the call (it may cost the person), never silently skipped after it.
  const fetchesLink = !!(parsed.global.out && linkAt(method) && !method.answer_bytes);
  if (fetchesLink && parsed.global.json) { err("\n  ✗ -o downloads the file and --json prints the answer as it came: use one of them\n"); return 2; }
  const key = ctx.key();
  if (!key) { err("\n  ✗ not signed in — run `spacesheep login` (or set SPACESHEEP_KEY)\n"); return 3; }
  if (method.answer_folder && parsed.global.out) {
    try { await takeFolder(method, parsed, ctx); return 0; }
    catch (e) { if (e.info && parsed.global.json) out(JSON.stringify(e.info, null, 2)); else err(`\n  ✗ ${e.message}\n`); return 1; }
  }
  let req;
  try { req = buildRequest(method, parsed.inputs, { origin: ctx.origin, key, version: ctx.version }); }
  catch (e) { if (e.code !== "EUSAGE") throw e; err(`\n  ✗ ${e.message}\n`); return 2; }
  let resp, text;
  try {
    resp = await fetchImpl(req.url, { method: req.method, headers: req.headers, body: req.body });
    text = await resp.text();
  } catch (e) {
    err(`\n  ✗ couldn't reach ${ctx.origin}: ${e.message}\n`);
    return 1;
  }
  if (!resp.ok) {
    // Never sent again from here: a refusal is the same refusal the next time (lib/refusals.js).
    const info = errorInfo(resp.status, text);
    const ref = require("./refusals");
    const r = ref.refusalOf(info);
    const stop = r && r.code === "stop_retrying";
    if (parsed.global.json) out(JSON.stringify(info, null, 2));
    else if (stop) err(`\n  ✗ ${info.message}\n  ${ref.nextStep(r)}\n`);
    else {
      const step = ref.isFinal(r) ? ref.nextStep(r, { space: [parsed.inputs && parsed.inputs.space, parsed.inputs && parsed.inputs.space_id].find((v) => typeof v === "string") }) : null;
      err(`\n  ✗ ${refusalWords(info, { word: true })}${step ? `\n  ${step}` : ""}\n`);
    }
    return stop ? ref.EXIT_STOP_RETRYING : 1;
  }
  if (parsed.global.json) { if (text) out(text.replace(/\n$/, "")); return 0; }
  if (!text && fetchesLink) { err("\n  ✗ the answer was empty, so there was nothing to download\n"); return 1; }
  if (!text) return 0;
  let answer;
  try { answer = JSON.parse(text); } catch { out(text.replace(/\n$/, "")); if (fetchesLink) { err("\n  ✗ the answer wasn't JSON, so there was nothing to download\n"); return 1; } return 0; }
  let shown = takeBytes(method, answer, parsed.global.out, ctx.writeFile || fs.writeFileSync);
  if (!shown) {
    try { shown = (await takeLink(method, answer, parsed.global.out, { fetchImpl, writeFile: ctx.writeFile })) || answer; }
    catch (e) { err(`\n  ✗ ${e.message}\n`); return 1; }
  }
  // Today's command on a new call keeps today's text: its own lines, and none at all for nothing.
  if (ctx.lines) { const own = ctx.lines(shown); if (own.length) out(own.join("\n")); return 0; }
  const lines = plain(shown);
  if (lines.length) out(lines.join("\n"));
  else if (method.verb === "List") err(`  No ${words(method.cli.command)[0].replace(/-/g, " ")}.`);
  else err("  ✓ done");
  return 0;
}

module.exports = {
  MISSING_TTL, FETCH_TIMEOUT, PROBE_TIMEOUT, NEED_TIMEOUT, REVALIDATE_TIMEOUT, UsageError, cachePath, loadTable, match, canRun, namesWord, verbsOf, parseInputs, resolve,
  pathValue, buildRequest, errorInfo, refusalWords, plain, takeBytes, takeLink, takeFolder, helpFor, nounHelp, tableHelp, run, call,
};
