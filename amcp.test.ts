import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const AMCP = join(import.meta.dir, "amcp.ts");

// Tiny mock ACP agent. Behaviour is selected by the prompt text.
const MOCK_AGENT = `
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\\n");
let nid = 1000, nsess = 0;
const waiters = new Map();
const ask = (method, params) => new Promise((res) => { const id = nid++; waiters.set(id, res); send({ id, method, params }); });
const upd = (sid, u) => send({ method: "session/update", params: { sessionId: sid, update: u } });
const chunk = (sid, text) => upd(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const models = {}; const cancelWaiters = new Map(); let clientCaps = null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function prompt(id, p) {
  const sid = p.sessionId; const text = p.prompt[0].text;
  const done = (stopReason) => send({ id, result: { stopReason } });
  if (text === "hello") {
    upd(sid, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking " + "x".repeat(2000) } });
    chunk(sid, "Hel"); chunk(sid, "lo");
    upd(sid, { sessionUpdate: "tool_call", toolCallId: "t1", title: "Run ls", kind: "execute", status: "pending" });
    upd(sid, { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" });
    upd(sid, { sessionUpdate: "plan", entries: [{ content: "step one", status: "completed", priority: "high" }] });
    return done("end_turn");
  }
  if (text === "wait") { await sleep(400); chunk(sid, "done:" + sid); return done("end_turn"); }
  if (text === "slow") {
    chunk(sid, "working");
    const reason = await Promise.race([new Promise((r) => cancelWaiters.set(sid, r)).then(() => "cancelled"), sleep(30000).then(() => "end_turn")]);
    return done(reason);
  }
  if (text === "die") process.exit(1);
  if (text === "model") { chunk(sid, "model:" + models[sid]); return done("end_turn"); }
  if (text === "caps") { chunk(sid, JSON.stringify(clientCaps)); return done("end_turn"); }
  if (text.startsWith("perm:")) {
    const r = await ask("session/request_permission", { sessionId: sid, toolCall: { toolCallId: "p", kind: text.slice(5) },
      options: [{ optionId: "a1", name: "Allow", kind: "allow_once" }, { optionId: "r1", name: "Reject", kind: "reject_once" }] });
    chunk(sid, "perm:" + (r.result ? r.result.outcome.optionId || r.result.outcome.outcome : "error")); return done("end_turn");
  }
  if (text.startsWith("read:")) {
    const r = await ask("fs/read_text_file", { sessionId: sid, path: text.slice(5) });
    chunk(sid, r.error ? "err:" + r.error.message : "ok:" + r.result.content); return done("end_turn");
  }
  if (text.startsWith("write:")) {
    const [path, content] = text.slice(6).split("|");
    const r = await ask("fs/write_text_file", { sessionId: sid, path, content });
    chunk(sid, r.error ? "err:" + r.error.message : "ok"); return done("end_turn");
  }
  chunk(sid, "echo:" + text); return done("end_turn");
}
function handle(m) {
  if (m.method === undefined) { const w = waiters.get(m.id); if (w) { waiters.delete(m.id); w(m); } return; }
  const id = m.id, p = m.params || {};
  switch (m.method) {
    case "initialize": clientCaps = p.clientCapabilities;
      return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, list: {} } }, authMethods: [] } });
    case "session/new": { const sessionId = "mock-" + (++nsess); models[sessionId] = "m1";
      return send({ id, result: { sessionId, models: { availableModels: [{ modelId: "m1" }, { modelId: "m2" }], currentModelId: "m1" } } }); }
    case "session/resume": return send({ id, result: {} });
    case "session/set_model": models[p.sessionId] = p.modelId; return send({ id, result: {} });
    case "session/list": return send({ id, result: { sessions: [{ sessionId: "old-1", cwd: "/x", title: "old" }] } });
    case "session/cancel": { const w = cancelWaiters.get(p.sessionId); if (w) w(); return; }
    case "session/prompt": return void prompt(id, p);
    default: if (id !== undefined) send({ id, error: { code: -32601, message: "nope" } });
  }
}
let buf = "";
process.stdin.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\\n")) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l.trim()) handle(JSON.parse(l)); } });
`;

let dir: string;
let root: string;
let outside: string;
let mockPath: string;

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "amcp-test-")));
  root = join(dir, "root");
  outside = join(dir, "outside");
  mkdirSync(root);
  mkdirSync(outside);
  mockPath = join(dir, "mock-agent.js");
  writeFileSync(mockPath, MOCK_AGENT);
  writeFileSync(join(root, "in.txt"), "line1\nline2\nline3");
  writeFileSync(join(outside, "secret.txt"), "TOPSECRET");
  symlinkSync(outside, join(root, "link"));
  symlinkSync(join(outside, "secret.txt"), join(root, "filelink.txt"));
  symlinkSync(join(outside, "dangling-target"), join(root, "dangling"));
});

afterAll(() => {
  Bun.spawnSync(["rm", "-rf", dir]);
});

class Client {
  proc: ReturnType<typeof Bun.spawn>;
  private nextId = 1;
  private waiting = new Map<number, (m: any) => void>();
  notifications: any[] = [];
  constructor(extra: string[] = [], agentCmd: string[] = [process.execPath, mockPath]) {
    this.proc = Bun.spawn(
      [process.execPath, AMCP, "--name", "mock", "--root", root, ...extra, "--", ...agentCmd],
      { stdin: "pipe", stdout: "pipe", stderr: "ignore" },
    );
    void this.pump();
  }
  private async pump() {
    const dec = new TextDecoder();
    let buf = "";
    for await (const chunk of this.proc.stdout as ReadableStream<Uint8Array>) {
      buf += dec.decode(chunk);
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        const m = JSON.parse(line);
        if (m.id !== undefined && this.waiting.has(m.id)) {
          this.waiting.get(m.id)?.(m);
          this.waiting.delete(m.id);
        } else this.notifications.push(m);
      }
    }
  }
  rpc(method: string, params: unknown = {}): Promise<any> {
    const id = this.nextId++;
    const p = new Promise<any>((res) => this.waiting.set(id, res));
    (this.proc.stdin as any).write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    (this.proc.stdin as any).flush();
    return p;
  }
  /** Call a tool; returns the parsed JSON payload plus isError. */
  async tool(name: string, args: object = {}, meta?: object): Promise<any> {
    const res = await this.rpc("tools/call", { name: name, arguments: args, ...(meta ? { _meta: meta } : {}) });
    const out = JSON.parse(res.result.content[0].text);
    out.__isError = Boolean(res.result.isError);
    return out;
  }
  async prompt(text: string, args: object = {}) {
    return this.tool("prompt", { prompt: text, ...args });
  }
  async close() {
    (this.proc.stdin as any).end();
    await this.proc.exited;
  }
}

async function withClient<T>(extra: string[], fn: (c: Client) => Promise<T>): Promise<T> {
  const c = new Client(extra);
  try {
    return await fn(c);
  } finally {
    await c.close();
  }
}

describe("mcp surface", () => {
  test("initialize, ping, tools/list", async () => {
    await withClient([], async (c) => {
      const init = await c.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t" } });
      expect(init.result.capabilities.tools).toBeDefined();
      expect(init.result.protocolVersion).toBe("2025-06-18");
      expect((await c.rpc("ping")).result).toEqual({});
      const list = await c.rpc("tools/list");
      expect(list.result.tools.map((t: any) => t.name).sort()).toEqual(["cancel", "prompt", "sessions", "status"]);
      expect(list.result.tools[0].description).toContain("session_id");
      expect((await c.rpc("nope")).error.code).toBe(-32601);
    });
  });

  test("--version and --help", () => {
    const v = Bun.spawnSync([process.execPath, AMCP, "--version"]);
    expect(v.stdout.toString()).toMatch(/^amcp \d+\.\d+\.\d+/);
    expect(Bun.spawnSync([process.execPath, AMCP, "--help"]).stdout.toString()).toContain("--permissions");
    expect(Bun.spawnSync([process.execPath, AMCP, "--name", "x"]).exitCode).toBe(2);
  });
});

describe("prompting", () => {
  test("streamed chunks, tool call, plan, thoughts truncated, progress", async () => {
    await withClient([], async (c) => {
      const r = await c.tool("prompt", { prompt: "hello" }, { progressToken: "tok1" });
      expect(r.__isError).toBe(false);
      expect(r.text).toBe("Hello");
      expect(r.stop_reason).toBe("end_turn");
      expect(r.session_id).toBe("mock-1");
      expect(r.tool_calls).toEqual([{ title: "Run ls", kind: "execute", status: "completed" }]);
      expect(r.plan).toEqual([{ content: "step one", status: "completed", priority: "high" }]);
      expect(r.thoughts_summary).toContain("truncated");
      expect(r.thoughts_summary.length).toBeLessThan(1000);
      expect(c.notifications.some((n) => n.method === "notifications/progress" && n.params.progressToken === "tok1")).toBe(true);
    });
  });

  test("session reuse, model selection, sessions list", async () => {
    await withClient([], async (c) => {
      const a = await c.prompt("model", { model: "m2" });
      expect(a.text).toBe("model:m2");
      const b = await c.prompt("echo me", { session_id: a.session_id });
      expect(b.session_id).toBe(a.session_id);
      expect(b.text).toBe("echo:echo me");
      const bad = await c.prompt("x", { model: "nope" });
      expect(bad.__isError).toBe(true);
      expect(bad.error).toContain("Available: m1, m2");
      const s = await c.tool("sessions");
      expect(s.known.map((k: any) => k.session_id)).toContain(a.session_id);
      expect(s.agent_sessions[0].session_id).toBe("old-1");
      expect(s.models).toEqual(["m1", "m2"]);
    });
  });

  test("cwd outside roots is rejected", async () => {
    await withClient([], async (c) => {
      const r = await c.prompt("hello", { cwd: outside });
      expect(r.__isError).toBe(true);
      expect(r.error).toContain("outside the allowed roots");
    });
  });

  test("concurrent prompts on different sessions", async () => {
    await withClient([], async (c) => {
      const [x, y] = await Promise.all([c.prompt("wait"), c.prompt("wait")]);
      expect(x.session_id).not.toBe(y.session_id);
      expect(x.text).toBe(`done:${x.session_id}`);
      expect(y.text).toBe(`done:${y.session_id}`);
    });
  });

  test("wait:false then status", async () => {
    await withClient([], async (c) => {
      const j = await c.prompt("wait", { wait: false });
      expect(j.job_id).toBeString();
      expect(j.session_id).toBeString();
      const early = await c.tool("status", { job_id: j.job_id });
      expect(early.done).toBe(false);
      let st = early;
      for (let i = 0; i < 50 && !st.done; i++) {
        await Bun.sleep(100);
        st = await c.tool("status", { job_id: j.job_id });
      }
      expect(st.done).toBe(true);
      expect(st.result.text).toBe(`done:${j.session_id}`);
      expect((await c.tool("status", { job_id: "zzz" })).__isError).toBe(true);
    });
  });

  test("cancel + busy session + timeout", async () => {
    await withClient([], async (c) => {
      const j = await c.prompt("slow", { wait: false });
      await Bun.sleep(150);
      const busy = await c.prompt("hello", { session_id: j.session_id });
      expect(busy.__isError).toBe(true);
      expect(busy.error).toContain("busy");
      const part = await c.tool("status", { job_id: j.job_id });
      expect(part.partial_text).toBe("working");
      expect((await c.tool("cancel", { session_id: j.session_id })).cancelled).toBe(true);
      let st = part;
      for (let i = 0; i < 50 && !st.done; i++) {
        await Bun.sleep(100);
        st = await c.tool("status", { job_id: j.job_id });
      }
      expect(st.result.stop_reason).toBe("cancelled");
      expect((await c.tool("cancel", { session_id: j.session_id })).cancelled).toBe(false);
      // session still usable
      expect((await c.prompt("hello", { session_id: j.session_id })).text).toBe("Hello");
      // timeout => cancel
      const t = await c.prompt("slow", { timeout_s: 1 });
      expect(t.stop_reason).toBe("cancelled");
      expect(t.note).toContain("timed out");
    });
  });

  test("agent crash: error result, then restart + resume", async () => {
    await withClient([], async (c) => {
      const a = await c.prompt("hello");
      const dead = await c.prompt("die", { session_id: a.session_id });
      expect(dead.stop_reason).toBe("error");
      expect(dead.error).toContain("exited");
      await Bun.sleep(200);
      const again = await c.prompt("echo hi", { session_id: a.session_id });
      expect(again.text).toBe("echo:echo hi");
      expect(again.session_id).toBe(a.session_id);
    });
  });
});

describe("agent -> client requests", () => {
  test("capabilities follow flags", async () => {
    await withClient([], async (c) => {
      expect(JSON.parse((await c.prompt("caps")).text)).toEqual({ fs: { readTextFile: false, writeTextFile: false }, terminal: false });
    });
    await withClient(["--fs"], async (c) => {
      expect(JSON.parse((await c.prompt("caps")).text).fs).toEqual({ readTextFile: true, writeTextFile: true });
    });
    await withClient(["--fs-read-only"], async (c) => {
      const r = await c.prompt("write:" + join(root, "w.txt") + "|x");
      expect(r.text).toContain("err:");
      expect(existsSync(join(root, "w.txt"))).toBe(false);
    });
  });

  test("permission policy", async () => {
    const run = (flags: string[], kind: string) => withClient(flags, async (c) => (await c.prompt(`perm:${kind}`)).text);
    expect(await run([], "edit")).toBe("perm:a1");
    expect(await run(["--permissions", "deny"], "edit")).toBe("perm:r1");
    expect(await run(["--permissions", "ask-never"], "edit")).toBe("perm:r1");
    expect(await run(["--permissions", "ask-never"], "read")).toBe("perm:a1");
  });

  test("fs read confinement", async () => {
    await withClient(["--fs"], async (c) => {
      const rd = async (p: string) => (await c.prompt(`read:${p}`)).text as string;
      expect(await rd(join(root, "in.txt"))).toBe("ok:line1\nline2\nline3");
      expect(await rd(join(outside, "secret.txt"))).toContain("outside the allowed roots");
      expect(await rd(join(root, "link", "secret.txt"))).toContain("outside the allowed roots"); // dir symlink escape
      expect(await rd(join(root, "filelink.txt"))).toContain("outside the allowed roots"); // file symlink escape
      expect(await rd(`${root}/../outside/secret.txt`)).toContain("'..'");
      expect(await rd("in.txt")).toContain("absolute");
      expect(await rd(join(root, "missing.txt"))).toStartWith("err:");
    });
  });

  test("fs write confinement", async () => {
    await withClient(["--fs"], async (c) => {
      const wr = async (p: string, content = "data") => (await c.prompt(`write:${p}|${content}`)).text as string;
      expect(await wr(join(root, "sub", "new.txt"))).toBe("ok");
      expect(readFileSync(join(root, "sub", "new.txt"), "utf8")).toBe("data");
      expect(await wr(join(outside, "x.txt"))).toContain("outside");
      expect(await wr(join(root, "link", "x.txt"))).toContain("outside");
      expect(await wr(join(root, "filelink.txt"))).toContain("outside");
      expect(await wr(join(root, "dangling"))).toContain("dangling");
      expect(existsSync(join(outside, "x.txt"))).toBe(false);
      expect(existsSync(join(outside, "dangling-target"))).toBe(false);
      expect(readFileSync(join(outside, "secret.txt"), "utf8")).toBe("TOPSECRET");
    });
  });
});

describe("auth", () => {
  test("session/new auth failure gives a login hint", async () => {
    const authAgent = join(dir, "auth-agent.js");
    writeFileSync(
      authAgent,
      `process.stdin.on("data", (d) => { for (const l of String(d).split("\\n")) { if (!l.trim()) continue; const m = JSON.parse(l);
        const r = m.method === "initialize" ? { result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [{ id: "x", name: "X" }] } }
          : { error: { code: -32000, message: "Authentication required" } };
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, ...r }) + "\\n"); } });`,
    );
    const c = new Client([], [process.execPath, authAgent]);
    try {
      const r = await c.prompt("hi");
      expect(r.__isError).toBe(true);
      expect(r.error).toContain("login");
    } finally {
      await c.close();
    }
  });

  test("missing agent binary gives a clear error", async () => {
    const c = new Client([], ["/nonexistent/agent-binary"]);
    try {
      const r = await c.prompt("hi");
      expect(r.__isError).toBe(true);
      expect(r.error).toMatch(/spawn|initialize/);
    } finally {
      await c.close();
    }
  });
});

// Real agent smoke test: AMCP_REAL=/path/to/agy bun test amcp.test.ts
const REAL = process.env.AMCP_REAL;
describe.skipIf(!REAL)("real agent smoke", () => {
  test("prompt OK", async () => {
    const c = new Client(process.env.AMCP_MODEL ? ["--model", process.env.AMCP_MODEL] : [], [REAL as string, "acp"]);
    try {
      const r = await c.prompt("Reply with exactly: OK", { timeout_s: 300 });
      expect(r.text.trim()).toBe("OK");
    } finally {
      await c.close();
    }
  }, 320_000);
});
