// Minimal MCP streamable-HTTP client. The CLI is an ordinary MCP client of the
// one remote server every other surface uses — there is no separate REST API
// to keep in sync with the tools.
"use strict";

const PROTOCOL = "2025-06-18";
const { refusalOf, MAX_RATE_WAIT_S } = require("./refusals");

class McpClient {
  constructor(origin, key) {
    this.url = `${origin.replace(/\/$/, "")}/mcp`;
    this.key = key;
    this.session = null;
    this.nextId = 1;
    this.ready = null;
    this.sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  }

  async _post(body) {
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${this.key}`,
      "MCP-Protocol-Version": PROTOCOL,
      // Names the client on the server even when a call carries no `session`.
      "User-Agent": `spacesheep-cli/${require("../package.json").version}`,
    };
    if (this.session) headers["Mcp-Session-Id"] = this.session;
    const resp = await fetch(this.url, { method: "POST", headers, body: JSON.stringify(body) });
    const sid = resp.headers.get("mcp-session-id");
    if (sid) this.session = sid;
    if (resp.status === 401) {
      // spacesheep's own 401 names its OAuth metadata in WWW-Authenticate. A 401
      // without it came from something in between (a proxy, a sandbox's network
      // allowlist) and says nothing about the key.
      const ours = /resource_metadata/i.test(resp.headers.get("www-authenticate") || "");
      const err = new Error(ours
        ? "the server rejected this key — run `spacesheep login` again, or check SPACESHEEP_KEY"
        : `got HTTP 401 from ${this.url}, but not from spacesheep — something between this machine and the server (a proxy or a network allowlist) refused the request; allow mcp.spacesheep.dev and spacesheep.dev, then try again`);
      err.code = ours ? "EAUTH" : "ENET";
      throw err;
    }
    if (resp.status === 202 || resp.status === 204) return null;
    const ctype = resp.headers.get("content-type") || "";
    const text = await resp.text();
    if (!resp.ok) throw new Error(`server answered ${resp.status}: ${text.slice(0, 300)}`);
    if (ctype.includes("text/event-stream")) {
      // One JSON-RPC response arrives as SSE `data:` lines; take the one with our id.
      let last = null;
      for (const line of text.split("\n")) {
        if (!line.startsWith("data:")) continue;
        try {
          const msg = JSON.parse(line.slice(5).trim());
          if (msg && msg.id !== undefined && msg.id === body.id) return msg;
          last = msg;
        } catch {}
      }
      return last;
    }
    return text ? JSON.parse(text) : null;
  }

  async _init() {
    if (!this.ready) {
      this.ready = (async () => {
        await this._post({
          jsonrpc: "2.0", id: this.nextId++, method: "initialize",
          params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "spacesheep-cli", version: require("../package.json").version } },
        });
        // Sent, not waited for: its answer is an empty 202, and waiting for it cost every
        // command a round trip (0.35 s on staging, 2026-11-13).
        this._post({ jsonrpc: "2.0", method: "notifications/initialized" }).catch(() => {});
      })();
    }
    return this.ready;
  }

  async _request(method, params) {
    await this._init();
    const msg = await this._post({ jsonrpc: "2.0", id: this.nextId++, method, params });
    if (!msg) throw new Error(`no response to ${params && params.name || method}`);
    if (msg.error) throw new Error(msg.error.message || JSON.stringify(msg.error));
    return msg.result || {};
  }

  /** Call a tool and return the whole result: every content block, isError and all. */
  async callRaw(name, args = {}) {
    return this._request("tools/call", { name, arguments: args });
  }

  /** Whether this key opens the tools, strictly: every page must be the JSON-RPC
   *  answer to the request it was sent for, with a `tools` array. Anything else (an
   *  empty 200, an error, a stray message) throws, so a sign-in never saves a key
   *  on an answer that isn't a yes. → the number of tools. */
  async verifyTools() {
    await this._init();
    let count = 0, cursor;
    for (let page = 0; page < 20; page++) {
      const id = this.nextId++;
      const msg = await this._post({ jsonrpc: "2.0", id, method: "tools/list", params: cursor ? { cursor } : {} });
      const result = msg && msg.id === id && !msg.error ? msg.result : null;
      if (!result || typeof result !== "object" || !Array.isArray(result.tools)) {
        const why = msg && msg.error && typeof msg.error.message === "string" ? msg.error.message.slice(0, 200) : "the answer to tools/list isn't a list of tools";
        throw Object.assign(new Error(why), { code: "EVERIFY" });
      }
      count += result.tools.length;
      if (!result.nextCursor) break;
      cursor = result.nextCursor;
    }
    return count;
  }

  /** Every tool the server offers this key, across pages. */
  async listTools() {
    const tools = [];
    let cursor;
    for (let page = 0; page < 20; page++) {
      const r = await this._request("tools/list", cursor ? { cursor } : {});
      tools.push(...(r.tools || []));
      if (!r.nextCursor) break;
      cursor = r.nextCursor;
    }
    return tools;
  }

  /** Call a tool and return its first text block, JSON-parsed when it parses. A refusal
   *  (lib/refusals.js) is never sent again, except `rate_limited` once, after its
   *  retry_after when that is short. */
  async call(name, args = {}, { retried = false } = {}) {
    const result = await this.callRaw(name, args);
    const text = (result.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
    let value = text;
    try { value = JSON.parse(text); } catch {}
    const refusal = result.isError ? refusalOf(value)
      : value && typeof value === "object" && typeof value.error === "string" ? refusalOf(value) : null;
    if (refusal && refusal.code === "rate_limited" && !retried && refusal.retry_after && refusal.retry_after <= MAX_RATE_WAIT_S) {
      await this.sleep(refusal.retry_after * 1000);
      return this.call(name, args, { retried: true });
    }
    if (result.isError) {
      // Today's tools refuse with {error}; a call's door with ErrorInfo {code, message, violations},
      // kept whole as `info` for whoever goes by its code.
      const info = value && typeof value === "object" ? value : {};
      // Today's {error, message}: both, so the words say why and not only the word.
      const err = new Error(typeof value === "string" ? value
        : typeof info.error === "string" ? (typeof info.message === "string" && info.message ? `${info.error}: ${info.message}` : info.error)
        : (info.message && require("./doors").refusalWords(info)) || text);
      err.code = "ETOOL";
      if (info.code) err.info = info;
      if (refusal) err.refusal = refusal;
      throw err;
    }
    return value;
  }
}

module.exports = { McpClient };
