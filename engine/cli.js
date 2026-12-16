#!/usr/bin/env node

// packages/engine/src/cli.ts
import { existsSync as existsSync5, mkdirSync as mkdirSync3, readFileSync as readFileSync5, rmSync, statSync as statSync2, writeFileSync as writeFileSync3 } from "node:fs";
import { spawn as spawn2 } from "node:child_process";
import path7 from "node:path";
import { fileURLToPath } from "node:url";

// packages/engine/src/server.ts
import { createServer } from "node:http";
import { existsSync as existsSync4, readFileSync as readFileSync4, statSync } from "node:fs";
import path6 from "node:path";

// packages/engine/src/bridge.ts
import { randomUUID } from "node:crypto";
import path2 from "node:path";

// packages/engine/src/tree.ts
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";
var IGNORED_DIRS = /* @__PURE__ */ new Set(["node_modules", ".git", "dist", "build", "out", ".next", ".turbo", ".cache", "coverage", ".visualized-code"]);
var MAX_FILES = 5e3;
function listFiles(root2) {
  try {
    const out = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
      cwd: root2,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"]
    });
    const files = out.split("\n").map((s) => s.trim()).filter(Boolean).filter((f) => !f.split("/").some((part) => IGNORED_DIRS.has(part)));
    if (files.length) return files.slice(0, MAX_FILES).sort();
  } catch {
  }
  return walk(root2);
}
function walk(root2) {
  const out = [];
  const visit = (dir2) => {
    if (out.length >= MAX_FILES) return;
    let entries;
    try {
      entries = readdirSync(dir2, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.length >= MAX_FILES) return;
      const full = path.join(dir2, e.name);
      if (e.isDirectory()) {
        if (!IGNORED_DIRS.has(e.name) && !e.name.startsWith(".")) visit(full);
      } else if (e.isFile()) {
        out.push(toRel(root2, full));
      }
    }
  };
  visit(root2);
  return out.sort();
}
function toRel(root2, abs) {
  return path.relative(root2, abs).split(path.sep).join("/");
}
function safeResolve(root2, rel) {
  const abs = path.resolve(root2, rel);
  const r = path.relative(root2, abs);
  if (!r || r.startsWith("..") || path.isAbsolute(r)) return null;
  return abs;
}

// packages/engine/src/bridge.ts
var Bridge = class {
  constructor(root2, store, emit) {
    this.root = root2;
    this.store = store;
    this.emit = emit;
  }
  root;
  store;
  emit;
  url = "";
  lastPoll = 0;
  outbox = [];
  /** index of the Claude Code turn being recorded, or -1 */
  cur = -1;
  /** a plugin polled recently: prompts typed on the website go to Claude Code */
  get attached() {
    return Date.now() - this.lastPoll < 8e3;
  }
  poll() {
    this.lastPoll = Date.now();
    const messages = this.outbox;
    this.outbox = [];
    return { messages, status: this.status() };
  }
  send(m) {
    this.outbox.push(m);
  }
  status() {
    const s = this.store.data;
    const pending = [...s.flows ?? []].reverse().find((f) => f.kind === "plan" && f.plan?.status === "pending");
    const u = this.store.unreviewed();
    const seen = new Set(s.seen);
    return {
      url: this.url,
      pendingPlan: pending ? { id: pending.id, title: pending.title, steps: pending.plan.steps.length } : null,
      toReview: u >= 0 ? { turn: u, count: s.turns[u].edits.filter((e) => !seen.has(e.id)).length } : null
    };
  }
  save(t) {
    this.store.save();
    this.emit({ type: "turn", index: t, turn: this.store.data.turns[t], running: this.store.data.turns[t].status === "running" });
  }
  /** A prompt was submitted in Claude Code: a new answer starts. */
  prompt(text) {
    const s = this.store.data;
    if (this.cur >= 0 && s.turns[this.cur]?.status === "running") s.turns[this.cur].status = "done";
    const turn = { prompt: text, reply: "", status: "running", edits: [], parts: [], source: "claude-code", at: Date.now() };
    s.turns.push(turn);
    this.cur = s.turns.length - 1;
    this.save(this.cur);
    return this.cur;
  }
  /** the turn edits and flows attach to (one is made if Claude Code was mid-answer when the engine started) */
  turnIndex() {
    const t = this.store.data.turns[this.cur];
    if (t && t.source === "claude-code") return this.cur;
    return this.prompt("(an answer already under way when the map started)");
  }
  /** The answer so far, as Claude Code's transcript has it. */
  parts(parts) {
    const t = this.turnIndex();
    const turn = this.store.data.turns[t];
    turn.parts = parts.slice(-400);
    turn.reply = parts.filter((p) => p.kind === "text").map((p) => p.text).join("\n\n");
    this.save(t);
  }
  end(status, error) {
    const t = this.store.data.turns[this.cur];
    if (!t || t.source !== "claude-code") return;
    t.status = status;
    if (error) t.error = error;
    this.save(this.cur);
  }
  edit(input) {
    const abs = path2.resolve(this.root, input.file);
    const file = toRel(this.root, abs);
    if (file.startsWith("..") || input.after === input.before) return null;
    const s = this.store.data;
    const t = this.turnIndex();
    const turn = s.turns[t];
    if (!(file in s.base)) s.base[file] = input.before;
    const edit = { id: input.id || randomUUID(), turn: t, file, tool: input.tool, before: input.before, after: input.after, why: input.why };
    const pf = this.approvedPlan();
    if (pf) {
      edit.planId = pf.id;
      const k = pf.plan.steps.findIndex((st) => this.rel(st.file) === file);
      if (k >= 0) edit.planStep = k;
      else edit.unplanned = true;
    }
    turn.edits.push(edit);
    this.store.save();
    this.emit({ type: "edit", edit });
    return edit;
  }
  rel(f) {
    return toRel(this.root, path2.resolve(this.root, f));
  }
  /** the latest plan, if it was approved: edits from then on are checked against it */
  approvedPlan() {
    const last = [...this.store.data.flows ?? []].reverse().find((f) => f.kind === "plan");
    return last?.plan?.status === "approved" ? last : null;
  }
  addFlow(kind, title, body, turn = -1) {
    const s = this.store.data;
    const flow = { id: randomUUID(), kind, title: title.slice(0, 200) || "Untitled", turn: turn >= 0 ? turn : this.turnIndexForFlow(kind), at: Date.now(), ...body };
    if (kind === "plan") this.supersede();
    s.flows = [...s.flows ?? [], flow];
    this.store.save();
    this.emit({ type: "flow", flow, open: true });
    return flow;
  }
  turnIndexForFlow(kind) {
    return kind === "journey" ? this.store.data.turns.length - 1 : this.turnIndex();
  }
  /** Plans still waiting can't be approved any more: a newer plan or a new session replaced them. */
  supersede() {
    for (const f of this.store.data.flows ?? []) {
      if (f.kind === "plan" && f.plan?.status === "pending") {
        f.plan.status = "superseded";
        this.emit({ type: "flow", flow: f });
      }
    }
    this.store.save();
  }
  plan(input) {
    const steps = input.steps.map((st) => ({ ...st, file: this.rel(st.file) }));
    return this.addFlow("plan", input.title, { plan: { summary: input.summary, steps, status: "pending" } });
  }
  /** Approve or ask for changes. From the website, the plugin is told so Claude continues. */
  decide(id, decision, via, feedback = "") {
    const f = this.store.data.flows?.find((x) => x.id === id);
    if (!f?.plan) return null;
    if (f.plan.status !== "pending") return f;
    f.plan.status = decision === "approve" ? "approved" : "changes";
    f.plan.decidedVia = via;
    if (feedback) f.plan.feedback = feedback;
    this.store.save();
    this.emit({ type: "flow", flow: f });
    if (via === "website") {
      this.send(decision === "approve" ? { kind: "approved", planId: id, title: f.title } : { kind: "changes", planId: id, title: f.title, feedback });
    }
    return f;
  }
};

// packages/engine/src/session.ts
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path3 from "node:path";
var SessionStore = class {
  file;
  data;
  constructor(root2) {
    this.file = path3.join(root2, ".visualized-code", "session.json");
    this.data = this.load();
  }
  load() {
    try {
      if (existsSync(this.file)) {
        const s = JSON.parse(readFileSync(this.file, "utf8"));
        for (const t of s.turns) if (t.status === "running") t.status = "stopped";
        return { turns: s.turns ?? [], base: s.base ?? {}, seen: s.seen ?? [], agentSessionId: s.agentSessionId, limits: s.limits, flows: s.flows ?? [] };
      }
    } catch {
    }
    return { turns: [], base: {}, seen: [], flows: [] };
  }
  save() {
    mkdirSync(path3.dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify(this.data, null, 1));
  }
  /** Start a new chat. The old one is kept in .visualized-code/history/, not deleted. */
  reset() {
    if (this.data.turns.length || this.data.flows?.length) {
      const dir2 = path3.join(path3.dirname(this.file), "history");
      mkdirSync(dir2, { recursive: true });
      writeFileSync(path3.join(dir2, (/* @__PURE__ */ new Date()).toISOString().replace(/[:.]/g, "-") + ".json"), JSON.stringify(this.data, null, 1));
    }
    this.data = { turns: [], base: {}, seen: [], flows: [], limits: this.data.limits };
    this.save();
  }
  /** First finished answer that still has edits the developer hasn't watched, or -1. */
  unreviewed() {
    const seen = new Set(this.data.seen);
    return this.data.turns.findIndex((t) => t.status !== "running" && t.edits.some((e) => !seen.has(e.id)));
  }
  /** Edits unlock in order: an edit can be marked seen only when every earlier edit of its answer is. */
  markSeen(id) {
    const seen = new Set(this.data.seen);
    if (seen.has(id)) return true;
    for (const t of this.data.turns) {
      const k = t.edits.findIndex((e) => e.id === id);
      if (k < 0) continue;
      if (t.status === "running") return false;
      if (t.edits.slice(0, k).some((e) => !seen.has(e.id))) return false;
      this.data.seen.push(id);
      this.save();
      return true;
    }
    return false;
  }
};

// packages/engine/src/claude.ts
import { spawn, spawnSync } from "node:child_process";
import { existsSync as existsSync2, readFileSync as readFileSync2 } from "node:fs";
import path4 from "node:path";
import { createInterface } from "node:readline";
var found;
function findClaude() {
  if (found !== void 0) return found;
  const fromEnv = process.env.VC_CLAUDE;
  if (fromEnv && existsSync2(fromEnv)) return found = fromEnv;
  if (process.platform !== "win32") {
    const r2 = spawnSync("which", ["claude"], { encoding: "utf8" });
    return found = r2.status === 0 ? r2.stdout.trim().split("\n")[0] || null : null;
  }
  const r = spawnSync("where", ["claude"], { encoding: "utf8", windowsHide: true });
  const hits = r.status === 0 ? r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
  for (const h of hits) {
    if (/\.exe$/i.test(h)) return found = h;
    if (/\.cmd$/i.test(h)) {
      const m = readFileSync2(h, "utf8").match(/"%dp0%\\([^"]+?\.exe)"/i);
      const exe = m ? path4.join(path4.dirname(h), m[1]) : "";
      if (exe && existsSync2(exe)) return found = exe;
    }
  }
  const native = path4.join(process.env.USERPROFILE ?? "", ".local", "bin", "claude.exe");
  return found = existsSync2(native) ? native : null;
}
async function* runClaude(opts) {
  const exe = findClaude();
  if (!exe) throw new Error("Claude Code (the claude command) was not found. Install it, or set VC_CLAUDE to its path.");
  const child = spawn(exe, ["-p", "--output-format", "stream-json", "--verbose", "--no-session-persistence", ...opts.args], {
    cwd: opts.cwd,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    // the hover questions run on their own, without this plugin (no plans, no recording)
    env: { ...process.env, CLAUDE_CODE_ENABLE_FUNCTION_HOOKS: "0" }
  });
  const kill = () => {
    if (!child.killed) child.kill();
  };
  opts.signal.addEventListener("abort", kill);
  let err = "";
  child.stderr.on("data", (d) => {
    err = (err + d).slice(-4e3);
  });
  child.stdin.end(opts.prompt);
  const exited = new Promise((resolve) => child.on("close", (code) => resolve(code ?? 0)));
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      if (!line.trim()) continue;
      try {
        yield JSON.parse(line);
      } catch {
      }
    }
    const code = await exited;
    if (code !== 0 && !opts.signal.aborted) throw new Error(err.trim().split("\n").pop() || `claude exited with code ${code}`);
  } finally {
    opts.signal.removeEventListener("abort", kill);
    kill();
  }
}

// packages/engine/src/inspect.ts
var TOOLS = ["Read", "Glob", "Grep"];
var JOURNEY_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["title", "example", "steps"],
  properties: {
    title: { type: "string", description: 'What this journey shows, e.g. "Adding an item to the cart"' },
    example: { type: "string", description: 'The concrete example input, in plain words, e.g. "The user adds 2 apples at 120 cents each"' },
    steps: {
      type: "array",
      minItems: 2,
      maxItems: 12,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["file", "startLine", "endLine", "title", "explain", "data"],
        properties: {
          file: { type: "string", description: "Path relative to the project root, with forward slashes" },
          startLine: { type: "integer", minimum: 1 },
          endLine: { type: "integer", minimum: 1 },
          title: { type: "string", description: 'Short, e.g. "addToCart receives the item"' },
          explain: { type: "string", description: "One or two sentences: what happens to the data here" },
          data: {
            type: "array",
            maxItems: 8,
            description: "The example values at this moment, like a debugger watch panel",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["name", "value"],
              properties: { name: { type: "string" }, value: { type: "string", description: "As it would print, short" } }
            }
          }
        }
      }
    }
  }
};
function where(t) {
  const at = t.line ? t.endLine && t.endLine > t.line ? ` lines ${t.line}-${t.endLine}` : ` line ${t.line}` : "";
  return `${t.file}${at}:
\`\`\`
${t.text}
\`\`\``;
}
function prompt(kind, t) {
  if (kind === "explain") {
    return `The developer is reading ${where(t)}

Explain what this code does, in its context. Read the file first, and what it calls or what calls it if that helps.
Answer in plain language, short: what it does, why it is there, and what it affects. 2 to 5 sentences or a short list. Do not edit anything.`;
  }
  return `The developer is reading ${where(t)}

Show how data flows through this code as a journey, like stepping through it in a debugger with ONE concrete, realistic example.
- Start where the data comes in (a caller, an event, a request, user input) when that helps understand it; go through this line; end where the result goes.
- 3 to 10 steps, in the order the code runs. Each step is a small piece of code: give its exact startLine and endLine (read the files so the numbers are right; keep ranges short).
- For each step: a short title, one or two sentences on what happens to the data, and the example values at that moment (name \u2192 value, as they would print).
- Use the same example all the way through so the values connect from step to step.
Do not edit anything.`;
}
async function inspect(root2, store, broadcast, kind, target, emit, signal) {
  const abort = new AbortController();
  signal.addEventListener("abort", () => abort.abort());
  let text = "";
  try {
    const args2 = ["--tools", TOOLS.join(","), "--allowedTools", TOOLS.join(","), "--max-turns", "30"];
    if (kind === "explain") args2.push("--include-partial-messages");
    else args2.push("--json-schema", JSON.stringify(JOURNEY_SCHEMA));
    const q = runClaude({ cwd: root2, prompt: prompt(kind, target), args: args2, signal: abort.signal });
    for await (const m of q) {
      if (m.type === "stream_event" && !m.parent_tool_use_id) {
        const ev = m.event;
        if (ev.type === "content_block_delta" && ev.delta.type === "text_delta") {
          text += ev.delta.text;
          emit({ type: "text", delta: ev.delta.text });
        }
      } else if (m.type === "assistant" && !m.parent_tool_use_id) {
        for (const b of m.message.content) {
          if (b.type === "tool_use") {
            const i = b.input;
            emit({ type: "activity", text: `${b.name} ${(i.file_path ?? i.pattern ?? "").replace(root2, "").replace(/^[\\/]/, "").replace(/\\/g, "/")}`.trim() });
          } else if (b.type === "text" && kind === "explain") {
            text = text || b.text;
          }
        }
      } else if (m.type === "rate_limit_event") {
        const r = m.rate_limit_info;
        const type = r.rateLimitType ?? "unknown";
        store.data.limits = { ...store.data.limits, [type]: { type, status: r.status, utilization: r.utilization, resetsAt: r.resetsAt, updatedAt: Date.now() } };
        store.save();
        broadcast({ type: "limits", limits: store.data.limits });
      } else if (m.type === "result") {
        if (m.subtype !== "success") {
          emit({ type: "error", error: "errors" in m && Array.isArray(m.errors) && m.errors.length ? m.errors.join("\n") : m.subtype });
          return;
        }
        if (kind === "journey") {
          const j = m.structured_output;
          if (!j?.steps?.length) {
            emit({ type: "error", error: "The AI did not return a journey." });
            return;
          }
          j.steps = j.steps.map((s) => ({ ...s, file: s.file.replace(/\\/g, "/").replace(/^\.?\//, "") }));
          emit({ type: "done", journey: j });
        } else {
          emit({ type: "done", text: text || m.result });
        }
        return;
      }
    }
  } catch (err) {
    if (!abort.signal.aborted) emit({ type: "error", error: err instanceof Error ? err.message : String(err) });
  }
}

// packages/engine/src/setup.ts
import { copyFileSync, existsSync as existsSync3, mkdirSync as mkdirSync2, readFileSync as readFileSync3, writeFileSync as writeFileSync2 } from "node:fs";
import os from "node:os";
import path5 from "node:path";
var FLAG = "CLAUDE_CODE_ENABLE_FUNCTION_HOOKS";
function settingsPath() {
  const dir2 = process.env.CLAUDE_CONFIG_DIR || path5.join(os.homedir(), ".claude");
  return path5.join(dir2, "settings.json");
}
function readSettings(file) {
  if (!existsSync3(file)) return {};
  const text = readFileSync3(file, "utf8");
  if (!text.trim()) return {};
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}
function setupStatus() {
  const file = settingsPath();
  const s = readSettings(file);
  if (s === null) return { on: false, file, unreadable: true };
  return { on: String(s.env?.[FLAG] ?? "") === "1", file };
}
function turnOn() {
  const file = settingsPath();
  const s = readSettings(file);
  if (s === null) return { on: false, file, unreadable: true, error: `${file} is not valid JSON, so it was left alone. Add the line by hand.` };
  if (String(s.env?.[FLAG] ?? "") === "1") return { on: true, file };
  let backup;
  if (existsSync3(file)) {
    backup = file + ".before-visualized-code";
    copyFileSync(file, backup);
  } else {
    mkdirSync2(path5.dirname(file), { recursive: true });
  }
  const env = s.env && typeof s.env === "object" && !Array.isArray(s.env) ? s.env : {};
  const next = { ...s, env: { ...env, [FLAG]: "1" } };
  writeFileSync2(file, JSON.stringify(next, null, 2) + "\n");
  return { on: true, file, backup };
}

// packages/engine/src/server.ts
var MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".png": "image/png",
  ".ico": "image/x-icon"
};
var MAX_FILE_BYTES = 2 * 1024 * 1024;
function startServer(opts) {
  const { root: root2, uiDir: uiDir2 } = opts;
  const store = new SessionStore(root2);
  const clients = /* @__PURE__ */ new Set();
  const broadcast = (e) => {
    const line = `data: ${JSON.stringify(e)}

`;
    for (const c of clients) c.write(line);
  };
  const bridge = new Bridge(root2, store, broadcast);
  let wasAttached = false;
  setInterval(() => {
    const a = bridge.attached;
    if (a !== wasAttached) {
      wasAttached = a;
      broadcast({ type: "attached", attached: a });
    }
  }, 2e3).unref();
  const running2 = () => store.data.turns.some((t) => t.status === "running");
  const send = (res, code, body) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const readBody = (req) => new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => {
      data += c;
      if (data.length > 1e6) req.destroy();
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(data || "{}"));
      } catch {
        resolve({});
      }
    });
  });
  const read = (rel) => {
    const abs = safeResolve(root2, rel);
    if (!abs || !existsSync4(abs)) return null;
    const st = statSync(abs);
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return null;
    return readFileSync4(abs, "utf8");
  };
  function tree() {
    const files = listFiles(root2);
    const status = {};
    for (const [f, before] of Object.entries(store.data.base)) {
      const now = read(f);
      if (now === null) {
        if (before !== null) status[f] = "D";
      } else if (before === null) {
        status[f] = "A";
        if (!files.includes(f)) files.push(f);
      } else if (now !== before) status[f] = "M";
    }
    return { name: path6.basename(root2), files: files.sort(), status };
  }
  const server = createServer(async (req, res) => {
    const url2 = new URL(req.url ?? "/", "http://localhost");
    const p = url2.pathname;
    try {
      if (p === "/api/tree" && req.method === "GET") return send(res, 200, tree());
      if (p === "/api/info" && req.method === "GET") return send(res, 200, { root: root2, name: path6.basename(root2), url: bridge.url, attached: bridge.attached, pid: process.pid });
      if (p === "/api/setup" && req.method === "GET") return send(res, 200, { ...setupStatus(), attached: bridge.attached });
      if (p === "/api/setup" && req.method === "POST") {
        const origin = req.headers.origin;
        if (!origin || new URL(origin).host !== req.headers.host) return send(res, 403, { error: "Not allowed from this page." });
        const r = turnOn();
        return send(res, r.error ? 409 : 200, r);
      }
      if (p.startsWith("/api/cc/")) {
        const b = req.method === "POST" ? await readBody(req) : {};
        const str = (v, max = 2e5) => typeof v === "string" ? v.slice(0, max) : "";
        if (p === "/api/cc/poll") return send(res, 200, bridge.poll());
        if (p === "/api/cc/hello") {
          bridge.supersede();
          return send(res, 200, { ok: true });
        }
        if (p === "/api/cc/prompt") return send(res, 200, { turn: bridge.prompt(str(b.text, 2e4)) });
        if (p === "/api/cc/parts") {
          const parts = (Array.isArray(b.parts) ? b.parts : []).flatMap((x) => x?.kind === "text" ? [{ kind: "text", text: str(x.text, 5e4) }] : x?.kind === "tool" ? [{ kind: "tool", name: str(x.name, 100), detail: str(x.detail, 300) }] : []);
          bridge.parts(parts);
          return send(res, 200, { ok: true });
        }
        if (p === "/api/cc/end") {
          bridge.end(b.status === "error" ? "error" : b.status === "stopped" ? "stopped" : "done", str(b.error, 2e3) || void 0);
          return send(res, 200, { ok: true });
        }
        if (p === "/api/cc/edit") {
          const edit = bridge.edit({
            id: str(b.id, 200),
            file: str(b.file, 1e3),
            tool: str(b.tool, 50) || "Edit",
            before: typeof b.before === "string" ? b.before : null,
            after: str(b.after, 4e6),
            why: str(b.why, 2e3)
          });
          return send(res, 200, { ok: true, recorded: !!edit });
        }
        if (p === "/api/cc/plan") {
          const steps = (Array.isArray(b.steps) ? b.steps : []).slice(0, 40).map((x) => ({
            file: str(x.file, 1e3),
            action: x.action === "add" || x.action === "delete" ? x.action : "change",
            title: str(x.title, 300),
            explain: str(x.explain, 4e3),
            why: str(x.why, 2e3),
            sketch: str(x.sketch, 6e3) || void 0,
            startLine: typeof x.startLine === "number" ? x.startLine : void 0,
            endLine: typeof x.endLine === "number" ? x.endLine : void 0,
            usedBy: Array.isArray(x.usedBy) ? x.usedBy.filter((u) => typeof u === "string").slice(0, 30) : void 0
          })).filter((st) => st.file);
          if (!steps.length) return send(res, 400, { error: "A plan needs at least one step with a file." });
          const flow = bridge.plan({ title: str(b.title, 200), summary: str(b.summary, 4e3), steps });
          return send(res, 200, { id: flow.id, url: bridge.url });
        }
        if (p === "/api/cc/flow") {
          const steps = (Array.isArray(b.steps) ? b.steps : []).slice(0, 30).map((x) => ({
            file: str(x.file, 1e3),
            startLine: Number(x.startLine) || 1,
            endLine: Number(x.endLine) || Number(x.startLine) || 1,
            title: str(x.title, 300),
            explain: str(x.explain, 4e3),
            data: (Array.isArray(x.data) ? x.data : []).slice(0, 20).map((d) => ({ name: str(d?.name, 100), value: str(d?.value, 500) }))
          })).filter((st) => st.file && safeResolve(root2, st.file));
          if (!steps.length) return send(res, 400, { error: "A flow needs at least one step in a project file." });
          const flow = bridge.addFlow("question", str(b.title, 200), { journey: { title: str(b.title, 200), example: str(b.example, 1e3), steps } });
          return send(res, 200, { id: flow.id, url: bridge.url });
        }
        if (p === "/api/cc/decide") {
          const f = bridge.decide(str(b.id, 100), b.decision === "changes" ? "changes" : "approve", "claude", str(b.feedback, 4e3));
          return f ? send(res, 200, { ok: true }) : send(res, 404, { error: "no such plan" });
        }
        return send(res, 404, { error: "unknown endpoint" });
      }
      if (p === "/api/plan/decide" && req.method === "POST") {
        const { id, decision, feedback } = await readBody(req);
        const f = bridge.decide(String(id ?? ""), decision === "changes" ? "changes" : "approve", "website", typeof feedback === "string" ? feedback.slice(0, 4e3) : "");
        if (!f) return send(res, 404, { error: "no such plan" });
        if (!bridge.attached) return send(res, 200, { ok: true, note: "Claude Code isn't connected right now; it will get this when it reconnects." });
        return send(res, 200, { ok: true });
      }
      if (p === "/api/file" && req.method === "GET") {
        const rel = url2.searchParams.get("path") ?? "";
        const content = read(rel);
        if (content === null) return send(res, 404, { error: "not found" });
        return send(res, 200, { path: rel, content });
      }
      if (p === "/api/session" && req.method === "GET") {
        return send(res, 200, { session: store.data, running: running2() });
      }
      if (p === "/api/events" && req.method === "GET") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
        res.write(`data: ${JSON.stringify({ type: "session", session: store.data, running: running2() })}

`);
        res.write(`data: ${JSON.stringify({ type: "attached", attached: bridge.attached })}

`);
        clients.add(res);
        const ping = setInterval(() => res.write(": ping\n\n"), 25e3);
        req.on("close", () => {
          clearInterval(ping);
          clients.delete(res);
        });
        return;
      }
      if (p === "/api/prompt" && req.method === "POST") {
        const { text } = await readBody(req);
        if (typeof text !== "string" || !text.trim()) return send(res, 400, { error: "empty prompt" });
        if (!bridge.attached) return send(res, 409, { error: "Claude Code is not connected. Open Claude Code in this project (with the visualized-code plugin) to chat." });
        bridge.send({ kind: "prompt", text: text.trim() });
        return send(res, 202, { ok: true });
      }
      if (p === "/api/seen" && req.method === "POST") {
        const { id } = await readBody(req);
        if (typeof id !== "string" || !store.markSeen(id)) return send(res, 409, { error: "Watch the earlier edits first." });
        broadcast({ type: "session", session: store.data, running: running2() });
        return send(res, 200, { ok: true });
      }
      if ((p === "/api/explain" || p === "/api/journey") && req.method === "POST") {
        const { file: file2, line, endLine, text } = await readBody(req);
        if (typeof file2 !== "string" || !safeResolve(root2, file2) || typeof text !== "string") return send(res, 400, { error: "bad target" });
        res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-cache" });
        const stop = new AbortController();
        res.on("close", () => stop.abort());
        const emit = (e) => {
          if (e.type === "done" && e.journey) bridge.addFlow("journey", e.journey.title, { journey: e.journey });
          if (!res.writableEnded) res.write(JSON.stringify(e) + "\n");
        };
        await inspect(
          root2,
          store,
          broadcast,
          p === "/api/explain" ? "explain" : "journey",
          { file: file2, line: typeof line === "number" ? line : null, endLine: typeof endLine === "number" ? endLine : null, text: text.slice(0, 12e3) },
          emit,
          stop.signal
        );
        return res.end();
      }
      if (p === "/api/reset" && req.method === "POST") {
        if (running2()) return send(res, 409, { error: "The AI is working." });
        const u = store.unreviewed();
        if (u >= 0) return send(res, 409, { error: `Review answer ${u + 1} first.` });
        store.reset();
        broadcast({ type: "session", session: store.data, running: false });
        return send(res, 200, { ok: true });
      }
      if (p.startsWith("/api/")) return send(res, 404, { error: "unknown endpoint" });
      let file = path6.join(uiDir2, decodeURIComponent(p));
      if (!file.startsWith(uiDir2) || !existsSync4(file) || statSync(file).isDirectory()) file = path6.join(uiDir2, "index.html");
      if (!existsSync4(file)) {
        res.writeHead(200, { "content-type": "text/plain" });
        return res.end('UI not built. Run "npm run build" or use the Vite dev server (npm run dev).');
      }
      res.writeHead(200, { "content-type": MIME[path6.extname(file)] ?? "application/octet-stream" });
      res.end(readFileSync4(file));
    } catch (err) {
      send(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });
  return new Promise((resolve, reject) => {
    let port2 = opts.port;
    const tryListen = () => {
      server.once("error", (err) => {
        if (err.code === "EADDRINUSE" && port2 < opts.port + 20) {
          port2++;
          tryListen();
        } else reject(err);
      });
      server.listen(port2, "127.0.0.1", () => {
        bridge.url = `http://localhost:${port2}`;
        resolve({ url: bridge.url, port: port2 });
      });
    };
    tryListen();
  });
}

// packages/engine/src/cli.ts
var HELP = `visualized-code [project-dir] [--port 4477] [--no-open] [--background]

Opens a local web app that shows your project as a map, lets you ask the AI
for changes, and replays every edit it made so you can follow it.

  --background  start (or reuse) the map for this project in the background,
                print its URL and exit. The Claude Code plugin uses this.`;
var args = process.argv.slice(2);
if (args.includes("-h") || args.includes("--help")) {
  console.log(HELP);
  process.exit(0);
}
var port = 4477;
var open = true;
var background = false;
var dir = process.cwd();
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--port") port = Number(args[++i]);
  else if (a === "--no-open") open = false;
  else if (a === "--background") background = true;
  else if (!a.startsWith("-")) dir = a;
}
if (process.env.VC_ROOT) dir = process.env.VC_ROOT;
var root = path7.resolve(dir);
if (!existsSync5(root) || !statSync2(root).isDirectory()) {
  console.error(`Not a folder: ${root}`);
  process.exit(1);
}
var infoFile = path7.join(root, ".visualized-code", "engine.json");
async function running() {
  try {
    const { url: url2 } = JSON.parse(readFileSync5(infoFile, "utf8"));
    const r = await fetch(url2 + "/api/info", { signal: AbortSignal.timeout(1500) });
    const info = await r.json();
    return path7.resolve(info.root) === root ? url2 : null;
  } catch {
    return null;
  }
}
if (background) {
  let url2 = await running();
  if (!url2) {
    const self = fileURLToPath(import.meta.url);
    const child = spawn2(process.execPath, [self, root, "--no-open", "--port", String(port)], { stdio: "ignore", detached: true, windowsHide: true });
    child.unref();
    for (let i = 0; i < 50 && !url2; i++) {
      await new Promise((r) => setTimeout(r, 200));
      url2 = await running();
    }
  }
  if (!url2) {
    console.error("The map did not start.");
    process.exit(1);
  }
  console.log(url2);
  process.exit(0);
}
var here = path7.dirname(fileURLToPath(import.meta.url));
var uiDir = [path7.resolve(here, "ui"), path7.resolve(here, "../../ui/dist")].find((d) => existsSync5(path7.join(d, "index.html"))) ?? path7.resolve(here, "../../ui/dist");
var { url } = await startServer({ root, port, uiDir });
mkdirSync3(path7.dirname(infoFile), { recursive: true });
writeFileSync3(infoFile, JSON.stringify({ url, pid: process.pid }));
var cleanup = () => {
  try {
    if (JSON.parse(readFileSync5(infoFile, "utf8")).pid === process.pid) rmSync(infoFile);
  } catch {
  }
  process.exit(0);
};
process.on("SIGINT", cleanup);
process.on("SIGTERM", cleanup);
console.log(`visualized-code
  project  ${root}
  open     ${url}`);
if (open) {
  const cmd = process.platform === "win32" ? "cmd" : process.platform === "darwin" ? "open" : "xdg-open";
  const cmdArgs = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  spawn2(cmd, cmdArgs, { stdio: "ignore", detached: true }).unref();
}
