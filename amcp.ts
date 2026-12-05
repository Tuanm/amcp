#!/usr/bin/env bun
/**
 * amcp — expose any ACP (Agent Client Protocol) agent as MCP tools over stdio.
 *
 *   bun amcp.ts --name agy --root /path/to/project --fs -- agy acp
 *
 * Single file, zero dependencies. MCP (newline-delimited JSON-RPC 2.0) on our stdin/stdout,
 * ACP on the spawned agent's stdin/stdout. Logs go to stderr only (stdout is the MCP channel).
 */
import { lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, sep } from "node:path";

const VERSION = "1.1.0";
const MCP_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const REQUEST_TIMEOUT_MS = 60_000; // initialize / session setup calls
const CANCEL_GRACE_MS = 20_000; // after session/cancel, give up waiting for the agent's reply
const HEARTBEAT_MS = 15_000;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TOOL_CALLS = 40;
const THOUGHTS_MAX = 800;
const STDERR_LOG_CAP = 256 * 1024;
const JOB_KEEP = 100;

// ---------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------

interface Config {
  name: string;
  roots: string[];
  fsRead: boolean;
  fsWrite: boolean;
  permissions: "allow" | "deny" | "ask-never";
  model?: string;
  env: Record<string, string>;
  timeoutS: number;
  command: string[];
}

const USAGE = `usage: bun amcp.ts [flags] -- <acp agent command> [args...]
  --name <n>            agent label (serverInfo, descriptions); tools: prompt,status,cancel,sessions [acp]
  --root <dir>          allowed directory for fs access and session cwd; repeatable        [cwd]
  --fs                  advertise fs/read_text_file + fs/write_text_file (confined to --root)
  --fs-read-only        like --fs but read only
  --permissions <p>     allow | deny | ask-never (read-only kinds allowed, rest rejected)  [allow]
  --model <id>          default model applied to new sessions (session/set_model)
  --env KEY=VALUE       extra environment for the agent process; repeatable
  --timeout-s <n>       default per-prompt timeout in seconds                              [1500]`;

function parseArgs(argv: string[]): Config {
  const cfg: Config = {
    name: "acp",
    roots: [],
    fsRead: false,
    fsWrite: false,
    permissions: "allow",
    env: {},
    timeoutS: 1500,
    command: [],
  };
  const dd = argv.indexOf("--");
  const flags = dd === -1 ? argv : argv.slice(0, dd);
  cfg.command = dd === -1 ? [] : argv.slice(dd + 1);
  const fail = (m: string): never => {
    console.error(`amcp: ${m}\n${USAGE}`);
    process.exit(2);
  };
  for (let i = 0; i < flags.length; i++) {
    let flag = flags[i] as string;
    let inline: string | undefined;
    const eq = flag.indexOf("=");
    if (flag.startsWith("--") && eq > 0) {
      inline = flag.slice(eq + 1);
      flag = flag.slice(0, eq);
    }
    const value = (): string => {
      const v = inline ?? flags[++i];
      if (v === undefined) fail(`${flag} needs a value`);
      return v as string;
    };
    switch (flag) {
      case "--name":
        cfg.name = value().replace(/[^a-zA-Z0-9_-]/g, "_") || "acp";
        break;
      case "--root":
        cfg.roots.push(value());
        break;
      case "--fs":
        cfg.fsRead = cfg.fsWrite = true;
        break;
      case "--fs-read-only":
        cfg.fsRead = true;
        break;
      case "--permissions": {
        const p = value();
        if (p !== "allow" && p !== "deny" && p !== "ask-never") fail("--permissions must be allow|deny|ask-never");
        cfg.permissions = p as Config["permissions"];
        break;
      }
      case "--model":
        cfg.model = value();
        break;
      case "--env": {
        const kv = value();
        const at = kv.indexOf("=");
        if (at < 1) fail("--env needs KEY=VALUE");
        cfg.env[kv.slice(0, at)] = kv.slice(at + 1);
        break;
      }
      case "--timeout-s": {
        const n = Number(value());
        if (!Number.isFinite(n) || n < 1) fail("--timeout-s must be a positive number");
        cfg.timeoutS = n;
        break;
      }
      case "-h":
      case "--help":
        console.log(USAGE);
        process.exit(0);
        break;
      case "-v":
      case "--version":
        console.log(`amcp ${VERSION}`);
        process.exit(0);
        break;
      default:
        fail(`unknown flag ${flag}`);
    }
  }
  if (cfg.command.length === 0) fail("missing agent command after `--`");
  if (cfg.roots.length === 0) cfg.roots.push(process.cwd());
  return cfg;
}

// ---------------------------------------------------------------------------------------------
// JSON-RPC 2.0 peer (newline-delimited), used for both the MCP side and the ACP side
// ---------------------------------------------------------------------------------------------

class RpcError extends Error {
  constructor(
    public code: number,
    message: string,
  ) {
    super(message);
  }
}

type Id = number | string;

class Peer {
  private nextId = 1;
  private pending = new Map<Id, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer?: Timer }>();
  closed = false;

  constructor(
    private write: (line: string) => void,
    private onRequest: (method: string, params: any, id: Id) => Promise<unknown>,
    private onNotify: (method: string, params: any) => void,
  ) {}

  private send(msg: object): void {
    if (this.closed) return;
    try {
      this.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
    } catch (e) {
      log("write failed:", (e as Error).message);
    }
  }

  request(method: string, params: unknown, timeoutMs = 0): Promise<any> {
    if (this.closed) return Promise.reject(new Error("connection closed"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const entry: { resolve: (v: unknown) => void; reject: (e: Error) => void; timer?: Timer } = { resolve, reject };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`${method} timed out after ${Math.round(timeoutMs / 1000)}s`));
        }, timeoutMs);
      }
      this.pending.set(id, entry);
      this.send({ id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    this.send({ method, params });
  }

  /** Fail all in-flight requests (peer died). */
  close(reason: string): void {
    this.closed = true;
    for (const [, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
    this.pending.clear();
  }

  handleLine(line: string): void {
    if (!line.trim()) return;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      log("ignoring non-JSON line:", line.slice(0, 200));
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if (typeof msg.method === "string") {
      if (msg.id === undefined || msg.id === null) {
        try {
          this.onNotify(msg.method, msg.params);
        } catch (e) {
          log("notification handler failed:", (e as Error).message);
        }
        return;
      }
      const id = msg.id as Id;
      this.onRequest(msg.method, msg.params, id).then(
        (result) => this.send({ id, result: result ?? {} }),
        (e) => {
          const code = e instanceof RpcError ? e.code : -32603;
          this.send({ id, error: { code, message: e?.message ?? String(e) } });
        },
      );
      return;
    }
    if (msg.id !== undefined && msg.id !== null) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (p.timer) clearTimeout(p.timer);
      if (msg.error) {
        const err = new RpcError(msg.error.code ?? -32603, msg.error.message ?? "agent error") as RpcError & {
          data?: unknown;
        };
        err.data = msg.error.data;
        p.reject(err);
      } else p.resolve(msg.result);
    }
  }
}

/** Feed a byte stream to a line handler. Resolves when the stream ends. */
async function readLines(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<void> {
  const dec = new TextDecoder();
  let buf = "";
  const reader = stream.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl: number = buf.indexOf("\n");
    while (nl >= 0) {
      onLine(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      nl = buf.indexOf("\n");
    }
  }
  buf += dec.decode();
  if (buf.trim()) onLine(buf);
}

function log(...args: unknown[]): void {
  console.error("[amcp]", ...args);
}

// ---------------------------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------------------------

const cfg = parseArgs(process.argv.slice(2));
const agentLabel = basename(cfg.command[0] as string);
let realRoots: string[] = [];

interface ToolCallInfo {
  title: string;
  kind: string;
  status: string;
}
interface PlanEntry {
  content: string;
  status?: string;
  priority?: string;
}
interface Turn {
  text: string;
  thoughts: string;
  tools: Map<string, ToolCallInfo>;
  plan?: PlanEntry[];
  lastTool?: string;
  onEvent?: () => void;
}
interface Session {
  id: string;
  cwd: string;
  model?: string;
  loaded: boolean; // known to the current agent process
  turn: Turn | null;
  job: Job | null;
  lastUsed: number;
}
interface PromptResult {
  session_id: string;
  stop_reason: string;
  text: string;
  thoughts_summary?: string;
  tool_calls: ToolCallInfo[];
  tool_calls_omitted?: number;
  plan?: PlanEntry[];
  error?: string;
  note?: string;
}
interface Job {
  id: string;
  session: Session;
  turn: Turn;
  startedAt: number;
  finishedAt?: number;
  result?: PromptResult;
  cancelRequested: boolean;
  timedOut: boolean;
  force?: () => void;
  forceTimer?: Timer;
  promise: Promise<PromptResult>;
}
interface Agent {
  proc: ReturnType<typeof Bun.spawn>;
  peer: Peer;
  alive: boolean;
  caps: any;
  authMethods: any[];
  models?: any[];
}

const sessions = new Map<string, Session>();
const jobs = new Map<string, Job>();
let agent: Agent | null = null;
let starting: Promise<Agent> | null = null;
let shuttingDown = false;
let stderrLogged = 0;

// ---------------------------------------------------------------------------------------------
// fs confinement
// ---------------------------------------------------------------------------------------------

const isInside = (p: string, root: string): boolean => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);

async function initRoots(): Promise<void> {
  realRoots = [];
  for (const r of cfg.roots) {
    try {
      realRoots.push(await realpath(r));
    } catch (e) {
      log(`--root ${r} unusable: ${(e as Error).message}`);
    }
  }
  if (realRoots.length === 0) throw new Error("no usable --root directory");
}

/** Resolve `raw` to a real absolute path guaranteed to live inside a root. Throws otherwise. */
async function confine(raw: unknown, forWrite: boolean): Promise<string> {
  if (typeof raw !== "string" || !raw) throw new RpcError(-32602, "path must be a non-empty string");
  if (raw.includes("\0")) throw new RpcError(-32602, "invalid path");
  if (!isAbsolute(raw)) throw new RpcError(-32602, "path must be absolute");
  if (raw.split(/[\\/]+/).includes("..")) throw new RpcError(-32602, "'..' segments are not allowed");
  let real: string;
  try {
    real = await realpath(raw);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT" || !forWrite) {
      throw new RpcError(-32602, `cannot access path: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
    }
    // Target (and maybe parents) don't exist yet: resolve the nearest existing ancestor.
    const tail: string[] = [];
    let cur = raw;
    for (;;) {
      try {
        await lstat(cur); // exists but realpath failed => dangling symlink: refuse
        throw new RpcError(-32602, "dangling symlink in path");
      } catch (le) {
        if (le instanceof RpcError) throw le;
      }
      tail.unshift(basename(cur));
      const parent = dirname(cur);
      if (parent === cur) throw new RpcError(-32602, "no existing ancestor");
      cur = parent;
      try {
        real = join(await realpath(cur), ...tail);
        break;
      } catch (pe) {
        if ((pe as NodeJS.ErrnoException).code !== "ENOENT") throw new RpcError(-32602, "cannot resolve path");
      }
    }
  }
  if (!realRoots.some((r) => isInside(real, r))) throw new RpcError(-32602, "path is outside the allowed roots");
  return real;
}

async function fsRead(params: any): Promise<unknown> {
  if (!cfg.fsRead) throw new RpcError(-32601, "fs/read_text_file not enabled");
  const real = await confine(params?.path, false);
  const st = await lstat(real);
  if (!st.isFile()) throw new RpcError(-32602, "not a regular file");
  if (st.size > MAX_FILE_BYTES) throw new RpcError(-32602, `file larger than ${MAX_FILE_BYTES} bytes`);
  let content = await readFile(real, "utf8");
  const line = Number.isInteger(params?.line) ? Math.max(1, params.line) : undefined;
  const limit = Number.isInteger(params?.limit) ? Math.max(0, params.limit) : undefined;
  if (line !== undefined || limit !== undefined) {
    const lines = content.split("\n");
    const start = (line ?? 1) - 1;
    content = lines.slice(start, limit === undefined ? undefined : start + limit).join("\n");
  }
  return { content };
}

async function fsWrite(params: any): Promise<unknown> {
  if (!cfg.fsWrite) throw new RpcError(-32601, "fs/write_text_file not enabled");
  if (typeof params?.content !== "string") throw new RpcError(-32602, "content must be a string");
  if (params.content.length > MAX_FILE_BYTES) throw new RpcError(-32602, "content too large");
  const real = await confine(params?.path, true);
  await mkdir(dirname(real), { recursive: true });
  await writeFile(real, params.content, "utf8");
  return null;
}

// ---------------------------------------------------------------------------------------------
// ACP client
// ---------------------------------------------------------------------------------------------

const READ_ONLY_KINDS = new Set(["read", "search", "think", "fetch"]);

function decidePermission(params: any): unknown {
  const options: any[] = Array.isArray(params?.options) ? params.options : [];
  const kind = params?.toolCall?.kind as string | undefined;
  const pick = (...kinds: string[]) => {
    for (const k of kinds) {
      const o = options.find((x) => x?.kind === k);
      if (o) return o;
    }
    return undefined;
  };
  let allow: boolean;
  if (cfg.permissions === "allow") allow = true;
  else if (cfg.permissions === "deny") allow = false;
  else allow = kind !== undefined && READ_ONLY_KINDS.has(kind);
  const chosen = allow ? pick("allow_once", "allow_always") : pick("reject_once", "reject_always");
  if (!chosen) return { outcome: { outcome: "cancelled" } };
  return { outcome: { outcome: "selected", optionId: chosen.optionId } };
}

function onAgentUpdate(params: any): void {
  const sess = sessions.get(params?.sessionId);
  const turn = sess?.turn;
  const u = params?.update;
  if (!turn || !u) return; // history replay on session/load, command lists, etc.
  switch (u.sessionUpdate) {
    case "agent_message_chunk":
      if (u.content?.type === "text" && typeof u.content.text === "string") turn.text += u.content.text;
      break;
    case "agent_thought_chunk":
      if (u.content?.type === "text" && typeof u.content.text === "string") {
        if (turn.thoughts.length < 64 * 1024) turn.thoughts += u.content.text;
      }
      break;
    case "tool_call":
    case "tool_call_update": {
      const id = String(u.toolCallId ?? turn.tools.size);
      const prev = turn.tools.get(id);
      const info: ToolCallInfo = {
        title: String(u.title ?? prev?.title ?? "tool"),
        kind: String(u.kind ?? prev?.kind ?? "other"),
        status: String(u.status ?? prev?.status ?? "pending"),
      };
      turn.tools.set(id, info);
      turn.lastTool = `${info.title} [${info.status}]`;
      break;
    }
    case "plan":
      if (Array.isArray(u.entries)) {
        turn.plan = u.entries.map((e: any) => ({
          content: String(e?.content ?? ""),
          ...(e?.status ? { status: String(e.status) } : {}),
          ...(e?.priority ? { priority: String(e.priority) } : {}),
        }));
      }
      break;
    default:
      return;
  }
  turn.onEvent?.();
}

async function onAgentRequest(method: string, params: any): Promise<unknown> {
  switch (method) {
    case "session/request_permission":
      return decidePermission(params);
    case "fs/read_text_file":
      return fsRead(params);
    case "fs/write_text_file":
      return fsWrite(params);
    default:
      throw new RpcError(-32601, `method not supported: ${method}`);
  }
}

function startAgent(): Promise<Agent> {
  if (agent?.alive) return Promise.resolve(agent);
  if (!starting) {
    starting = doStartAgent().finally(() => {
      starting = null;
    });
  }
  return starting;
}

async function doStartAgent(): Promise<Agent> {
  if (realRoots.length === 0) await initRoots();
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(cfg.command, {
      cwd: realRoots[0],
      env: { ...process.env, ...cfg.env },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (e) {
    throw new Error(`cannot spawn ACP agent (${cfg.command.join(" ")}): ${(e as Error).message}`);
  }
  const sink = proc.stdin as { write(s: string): unknown; flush(): unknown };
  const peer = new Peer(
    (line) => {
      sink.write(line);
      sink.flush();
    },
    (m, p) => onAgentRequest(m, p),
    (m, p) => {
      if (m === "session/update") onAgentUpdate(p);
    },
  );
  const a: Agent = { proc, peer, alive: true, caps: {}, authMethods: [] };
  void readLines(proc.stdout as ReadableStream<Uint8Array>, (l) => peer.handleLine(l)).catch(() => {});
  void readLines(proc.stderr as ReadableStream<Uint8Array>, (l) => {
    if (stderrLogged > STDERR_LOG_CAP) return;
    stderrLogged += l.length + 1;
    log(`${agentLabel}: ${l.slice(0, 500)}`);
    if (stderrLogged > STDERR_LOG_CAP) log("agent stderr cap reached, further output dropped");
  }).catch(() => {});
  void proc.exited.then((code) => {
    a.alive = false;
    peer.close(`ACP agent exited (code ${code})`);
    if (agent === a) agent = null;
    for (const s of sessions.values()) s.loaded = false;
    if (!shuttingDown) log(`agent exited with code ${code}; will restart on next call`);
  });
  try {
    const init = await peer.request(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: cfg.fsRead, writeTextFile: cfg.fsWrite }, terminal: false },
        clientInfo: { name: "amcp", title: "amcp MCP bridge", version: VERSION },
      },
      REQUEST_TIMEOUT_MS,
    );
    a.caps = init?.agentCapabilities ?? {};
    a.authMethods = Array.isArray(init?.authMethods) ? init.authMethods : [];
  } catch (e) {
    killChild(proc);
    throw new Error(`ACP initialize failed: ${(e as Error).message}`);
  }
  agent = a;
  return a;
}

function killChild(proc: ReturnType<typeof Bun.spawn>): void {
  try {
    proc.kill("SIGTERM");
    const t = setTimeout(() => {
      try {
        if (proc.exitCode === null) proc.kill("SIGKILL");
      } catch {}
    }, 2000);
    t.unref?.();
  } catch {}
}

function authHint(): string {
  return `The ACP agent requires authentication. Sign in with the agent's own login (e.g. run \`${agentLabel} login\` or sign in via \`${agentLabel}\`) in a terminal on this machine, make sure the agent can read its credential directory (and that HOME is set; see --env), then retry.`;
}

function looksLikeAuthError(e: unknown, a: Agent): boolean {
  const err = e as RpcError;
  if (err.code === -32000 && a.authMethods.length > 0) return true;
  return /auth|log ?in|sign ?in|credential|unauthori[sz]ed|api key/i.test(err.message ?? "");
}

async function acpRequest(a: Agent, method: string, params: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<any> {
  try {
    return await a.peer.request(method, params, timeoutMs);
  } catch (e) {
    if (method.startsWith("session/") && a.authMethods.length > 0 && looksLikeAuthError(e, a)) {
      throw new Error(`${authHint()} (agent said: ${(e as Error).message})`);
    }
    throw e;
  }
}

function hasCap(a: Agent, name: string): boolean {
  const sc = a.caps?.sessionCapabilities ?? a.caps?.session_capabilities;
  return Boolean(sc && sc[name] !== undefined && sc[name] !== null && sc[name] !== false);
}

async function validateCwd(raw: unknown): Promise<string> {
  if (raw === undefined || raw === null || raw === "") return realRoots[0] as string;
  if (typeof raw !== "string" || !isAbsolute(raw)) throw new Error("cwd must be an absolute path");
  let real: string;
  try {
    real = await realpath(raw);
  } catch {
    throw new Error(`cwd does not exist: ${raw}`);
  }
  if (!realRoots.some((r) => isInside(real, r))) throw new Error(`cwd ${raw} is outside the allowed roots (${realRoots.join(", ")})`);
  return real;
}

async function applyModel(a: Agent, sess: Session, model: string): Promise<void> {
  if (sess.model === model) return;
  if (a.models && a.models.length > 0 && !a.models.some((m) => m?.modelId === model)) {
    throw new Error(`unknown model "${model}". Available: ${a.models.map((m) => m?.modelId).join(", ")}`);
  }
  try {
    await acpRequest(a, "session/set_model", { sessionId: sess.id, modelId: model });
  } catch (e) {
    if ((e as RpcError).code !== -32601) throw e;
    await acpRequest(a, "session/set_config_option", { sessionId: sess.id, configId: "model", value: model });
  }
  sess.model = model;
}

/** Find/create/restore the session and make it ready for a prompt. */
async function prepareSession(sessionId: unknown, cwdArg: unknown, model: unknown): Promise<{ a: Agent; sess: Session }> {
  const a = await startAgent();
  const wantModel = typeof model === "string" && model ? model : cfg.model;
  let sess: Session | undefined;
  if (sessionId !== undefined && sessionId !== null && sessionId !== "") {
    if (typeof sessionId !== "string") throw new Error("session_id must be a string");
    sess = sessions.get(sessionId);
    if (!sess || !sess.loaded) {
      const cwd = await validateCwd(cwdArg ?? sess?.cwd);
      const method = hasCap(a, "resume") ? "session/resume" : a.caps?.loadSession || hasCap(a, "load") ? "session/load" : null;
      if (!method) throw new Error(`unknown session_id ${sessionId} and the agent cannot resume sessions`);
      const res = await acpRequest(a, method, { sessionId, cwd, mcpServers: [] });
      if (res?.models?.availableModels) a.models = res.models.availableModels;
      sess = sess ?? { id: sessionId, cwd, loaded: true, turn: null, job: null, lastUsed: Date.now() };
      sess.loaded = true;
      sess.cwd = cwd;
      sess.model = res?.models?.currentModelId ?? sess.model;
      sessions.set(sessionId, sess);
    }
  } else {
    const cwd = await validateCwd(cwdArg);
    const res = await acpRequest(a, "session/new", { cwd, mcpServers: [] });
    const id = res?.sessionId;
    if (typeof id !== "string") throw new Error("agent returned no sessionId from session/new");
    if (res?.models?.availableModels) a.models = res.models.availableModels;
    sess = { id, cwd, model: res?.models?.currentModelId, loaded: true, turn: null, job: null, lastUsed: Date.now() };
    sessions.set(id, sess);
  }
  if (wantModel) await applyModel(a, sess, wantModel);
  return { a, sess };
}

function snapshot(sess: Session, turn: Turn, stop: string, extra: Partial<PromptResult> = {}): PromptResult {
  const tools = [...turn.tools.values()];
  const r: PromptResult = {
    session_id: sess.id,
    stop_reason: stop,
    text: turn.text,
    tool_calls: tools.slice(0, MAX_TOOL_CALLS),
    ...extra,
  };
  if (tools.length > MAX_TOOL_CALLS) r.tool_calls_omitted = tools.length - MAX_TOOL_CALLS;
  if (turn.thoughts) {
    r.thoughts_summary =
      turn.thoughts.length > THOUGHTS_MAX ? `${turn.thoughts.slice(0, THOUGHTS_MAX)}… [truncated, ${turn.thoughts.length} chars]` : turn.thoughts;
  }
  if (turn.plan?.length) r.plan = turn.plan;
  return r;
}

function requestCancel(job: Job): void {
  if (job.cancelRequested || job.result) return;
  job.cancelRequested = true;
  const a = agent;
  if (a?.alive) a.peer.notify("session/cancel", { sessionId: job.session.id });
  job.forceTimer = setTimeout(() => job.force?.(), CANCEL_GRACE_MS);
}

function startJob(a: Agent, sess: Session, text: string, timeoutS: number): Job {
  const turn: Turn = { text: "", thoughts: "", tools: new Map() };
  sess.turn = turn;
  sess.lastUsed = Date.now();
  const job: Job = {
    id: crypto.randomUUID().slice(0, 8),
    session: sess,
    turn,
    startedAt: Date.now(),
    cancelRequested: false,
    timedOut: false,
    promise: undefined as unknown as Promise<PromptResult>,
  };
  sess.job = job;
  const timer = setTimeout(() => {
    job.timedOut = true;
    requestCancel(job);
  }, timeoutS * 1000);
  job.promise = (async () => {
    let result: PromptResult;
    const req = a.peer.request("session/prompt", { sessionId: sess.id, prompt: [{ type: "text", text }] });
    const forced = new Promise<"forced">((resolve) => {
      job.force = () => resolve("forced");
    });
    try {
      const res = await Promise.race([req, forced]);
      if (res === "forced") {
        req.catch(() => {});
        sess.loaded = false; // the agent never acknowledged the cancel: re-resume on next use
        result = snapshot(sess, turn, "cancelled", {
          note: `${job.timedOut ? "timed out" : "cancelled"}; the agent did not acknowledge cancel within ${CANCEL_GRACE_MS / 1000}s`,
        });
      } else {
        result = snapshot(sess, turn, String(res?.stopReason ?? "end_turn"));
        if (job.timedOut) result.note = `timed out after ${timeoutS}s and cancelled`;
      }
    } catch (e) {
      result = snapshot(sess, turn, "error", { error: (e as Error).message });
    } finally {
      clearTimeout(timer);
      if (job.forceTimer) clearTimeout(job.forceTimer);
      sess.turn = null;
      sess.job = null;
      sess.lastUsed = Date.now();
    }
    job.result = result;
    job.finishedAt = Date.now();
    pruneJobs();
    return result;
  })();
  jobs.set(job.id, job);
  return job;
}

function pruneJobs(): void {
  const done = [...jobs.values()].filter((j) => j.result).sort((x, y) => (x.finishedAt ?? 0) - (y.finishedAt ?? 0));
  for (const j of done.slice(0, Math.max(0, done.length - JOB_KEEP))) jobs.delete(j.id);
}

// ---------------------------------------------------------------------------------------------
// MCP tools
// ---------------------------------------------------------------------------------------------

const T = (suffix: string) => suffix;

function toolDefs() {
  const who = `the "${cfg.name}" ACP coding agent (${agentLabel})`;
  return [
    {
      name: T("prompt"),
      description:
        `Send a task to ${who} and get its answer. Use it to delegate self-contained coding, review or research jobs; write the prompt like a brief for a new colleague (goal, exact paths, constraints, how to verify).\n` +
        `SESSIONS: without session_id a fresh session (fresh context) is created and its session_id is returned. Pass that session_id back to continue the same conversation (follow-ups keep full context). A session handles one prompt at a time.\n` +
        `SYNC (default, wait=true): blocks until the agent finishes and returns {session_id, stop_reason, text, thoughts_summary?, tool_calls:[{title,kind,status}], plan?}. Progress notifications are sent while waiting. Only use for short tasks.\n` +
        `ASYNC (wait=false): returns {job_id, session_id} immediately; poll ${T("status")}({job_id}) later. Prefer this for anything that may take minutes. Stuck runs are cancelled after timeout_s.\n` +
        `The agent works inside the allowed project roots with its own sandboxed tools. Optional model picks the agent's model for this session.`,
      inputSchema: {
        type: "object",
        properties: {
          prompt: { type: "string", description: "The task / message for the agent." },
          session_id: { type: "string", description: "Continue an existing session (from a previous call or " + T("sessions") + ")." },
          cwd: { type: "string", description: "Absolute working directory for a NEW session; must be inside the allowed roots. Default: first root." },
          model: { type: "string", description: "Model id for this session (applied before the prompt). Default: the agent's/--model default." },
          wait: { type: "boolean", description: "true (default): wait for the result. false: return a job_id immediately and poll " + T("status") + ".", default: true },
          timeout_s: { type: "number", description: `Seconds before the run is cancelled (default ${cfg.timeoutS}).`, default: cfg.timeoutS },
        },
        required: ["prompt"],
      },
    },
    {
      name: T("status"),
      description: `Check an async job started with ${T("prompt")}(wait=false). Returns {done, session_id, partial_text (tail of the output so far, while running), tool_calls, result? (the full ${T("prompt")} result once done)}.`,
      inputSchema: { type: "object", properties: { job_id: { type: "string" } }, required: ["job_id"] },
    },
    {
      name: T("cancel"),
      description: `Cancel the prompt currently running in a session (sends ACP session/cancel). The run ends with stop_reason "cancelled" and the session stays usable.`,
      inputSchema: { type: "object", properties: { session_id: { type: "string" } }, required: ["session_id"] },
    },
    {
      name: T("sessions"),
      description: `List sessions this server knows (id, cwd, model, busy, last use), the models the agent offers (once known), and the agent's own persisted sessions when it supports session/list. Use to find a session_id to continue.`,
      inputSchema: { type: "object", properties: {} },
    },
  ];
}

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };
const ok = (obj: unknown): ToolResult => ({ content: [{ type: "text", text: JSON.stringify(obj) }] });
const fail = (msg: string, extra?: object): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify({ error: msg, ...extra }) }],
  isError: true,
});

function tail(s: string, n: number): string {
  return s.length > n ? `…${s.slice(-n)}` : s;
}

interface CallCtx {
  requestId: Id;
  progressToken?: string | number;
}
const inflight = new Map<Id, Job>(); // MCP request id -> job (for notifications/cancelled)

async function toolPrompt(args: any, ctx: CallCtx): Promise<ToolResult> {
  if (typeof args?.prompt !== "string" || !args.prompt.trim()) return fail("prompt must be a non-empty string");
  const wait = args.wait === undefined ? true : Boolean(args.wait);
  const timeoutS = args.timeout_s === undefined ? cfg.timeoutS : Number(args.timeout_s);
  if (!Number.isFinite(timeoutS) || timeoutS < 1 || timeoutS > 86400) return fail("timeout_s must be between 1 and 86400");
  let prepared: { a: Agent; sess: Session };
  try {
    prepared = await prepareSession(args.session_id, args.cwd, args.model);
  } catch (e) {
    return fail((e as Error).message);
  }
  const { a, sess } = prepared;
  if (sess.turn) {
    return fail(`session ${sess.id} is busy with job ${sess.job?.id}; wait for it, poll ${T("status")}, or ${T("cancel")} it`);
  }
  const job = startJob(a, sess, args.prompt, timeoutS);
  if (!wait) return ok({ job_id: job.id, session_id: sess.id });

  inflight.set(ctx.requestId, job);
  let progress = 0;
  let lastSent = 0;
  const sendProgress = (force = false) => {
    if (ctx.progressToken === undefined) return;
    const now = Date.now();
    if (!force && now - lastSent < 1500) return;
    lastSent = now;
    const msg = job.turn.lastTool ? `tool: ${job.turn.lastTool}` : job.turn.text ? `writing (${job.turn.text.length} chars)` : "working";
    mcpPeer.notify("notifications/progress", { progressToken: ctx.progressToken, progress: ++progress, message: msg });
  };
  job.turn.onEvent = () => sendProgress();
  const hb = setInterval(() => sendProgress(true), HEARTBEAT_MS);
  try {
    const result = await job.promise;
    return result.stop_reason === "error" ? { ...ok(result), isError: true } : ok(result);
  } finally {
    clearInterval(hb);
    job.turn.onEvent = undefined;
    inflight.delete(ctx.requestId);
  }
}

function toolStatus(args: any): ToolResult {
  const job = typeof args?.job_id === "string" ? jobs.get(args.job_id) : undefined;
  if (!job) return fail(`unknown job_id ${args?.job_id} (jobs are kept in memory only; the server may have restarted)`);
  if (job.result) {
    return ok({ done: true, session_id: job.session.id, tool_calls: job.result.tool_calls, result: job.result });
  }
  return ok({
    done: false,
    session_id: job.session.id,
    running_s: Math.round((Date.now() - job.startedAt) / 1000),
    partial_text: tail(job.turn.text, 4000),
    tool_calls: [...job.turn.tools.values()].slice(-MAX_TOOL_CALLS),
  });
}

function toolCancel(args: any): ToolResult {
  const sess = typeof args?.session_id === "string" ? sessions.get(args.session_id) : undefined;
  if (!sess) return fail(`unknown session_id ${args?.session_id}`);
  if (!sess.job || sess.job.result) return ok({ session_id: sess.id, cancelled: false, note: "no prompt is running in this session" });
  requestCancel(sess.job);
  return ok({ session_id: sess.id, cancelled: true, job_id: sess.job.id });
}

async function toolSessions(): Promise<ToolResult> {
  const known = [...sessions.values()].map((s) => ({
    session_id: s.id,
    cwd: s.cwd,
    model: s.model,
    busy: Boolean(s.turn),
    job_id: s.job?.id,
    last_used: new Date(s.lastUsed).toISOString(),
  }));
  const out: Record<string, unknown> = { known };
  try {
    const a = await startAgent();
    if (a.models) out.models = a.models.map((m) => m?.modelId);
    if (hasCap(a, "list")) {
      try {
        const res = await acpRequest(a, "session/list", {});
        const list = Array.isArray(res?.sessions) ? res.sessions : [];
        out.agent_sessions = list.slice(0, 50).map((s: any) => ({
          session_id: s.sessionId,
          cwd: s.cwd,
          title: s.title,
          updated_at: s.updatedAt,
        }));
        if (list.length > 50) out.agent_sessions_omitted = list.length - 50;
      } catch (e) {
        out.agent_sessions_error = (e as Error).message;
      }
    }
  } catch (e) {
    out.agent_error = (e as Error).message;
  }
  return ok(out);
}

async function callTool(name: string, args: any, ctx: CallCtx): Promise<ToolResult> {
  try {
    switch (name) {
      case T("prompt"):
        return await toolPrompt(args, ctx);
      case T("status"):
        return toolStatus(args);
      case T("cancel"):
        return toolCancel(args);
      case T("sessions"):
        return await toolSessions();
      default:
        throw new RpcError(-32602, `unknown tool ${name}`);
    }
  } catch (e) {
    if (e instanceof RpcError) throw e;
    return fail((e as Error).message);
  }
}

// ---------------------------------------------------------------------------------------------
// MCP server
// ---------------------------------------------------------------------------------------------

const mcpPeer = new Peer(
  (line) => process.stdout.write(line),
  async (method, params, id) => {
    switch (method) {
      case "initialize": {
        const asked = params?.protocolVersion;
        return {
          protocolVersion: MCP_VERSIONS.includes(asked) ? asked : MCP_VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: `amcp-${cfg.name}`, version: VERSION },
          instructions: `These tools delegate work to the ${agentLabel} ACP agent: use ${T("prompt")}; reuse session_id for follow-ups; wait=false + ${T("status")} for long jobs.`,
        };
      }
      case "ping":
        return {};
      case "tools/list":
        return { tools: toolDefs() };
      case "tools/call":
        return callTool(String(params?.name), params?.arguments ?? {}, { requestId: id, progressToken: params?._meta?.progressToken });
      default:
        throw new RpcError(-32601, `method not found: ${method}`);
    }
  },
  (method, params) => {
    if (method === "notifications/cancelled") {
      const job = inflight.get(params?.requestId);
      if (job) requestCancel(job);
    }
  },
);

function shutdown(code = 0): void {
  if (shuttingDown) return;
  shuttingDown = true;
  const a = agent;
  if (a) {
    try {
      a.proc.kill("SIGTERM"); // only our own child pid
    } catch {}
    const proc = a.proc;
    setTimeout(() => {
      try {
        if (proc.exitCode === null) proc.kill("SIGKILL");
      } catch {}
      process.exit(code);
    }, 1500).unref?.();
    void proc.exited.then(() => process.exit(code));
  } else process.exit(code);
}

async function main(): Promise<void> {
  await initRoots();
  process.on("SIGTERM", () => shutdown(0));
  process.on("SIGINT", () => shutdown(0));
  log(`ready: tools ${T("prompt")}/${T("status")}/${T("cancel")}/${T("sessions")}; roots=${realRoots.join(",")}; fs=${cfg.fsRead ? (cfg.fsWrite ? "rw" : "ro") : "off"}; permissions=${cfg.permissions}`);
  await readLines(Bun.stdin.stream() as ReadableStream<Uint8Array>, (l) => mcpPeer.handleLine(l));
  shutdown(0); // stdin closed
}

main().catch((e) => {
  log("fatal:", (e as Error).message);
  shutdown(1);
});
