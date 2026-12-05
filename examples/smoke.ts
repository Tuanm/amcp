// Real-agent smoke test: bun examples/smoke.ts <amcp binary> <agent binary> [model] [prompt]
// Drives amcp over stdio: initialize -> tools/list -> prompt.
const [amcp, agentBin, model = "", text = "Reply with exactly: OK"] = process.argv.slice(2);
if (!amcp || !agentBin) throw new Error("usage: bun examples/smoke.ts <amcp> <agent> [model] [prompt]");
const args = ["--name", "agy", "--root", process.cwd(), ...(model ? ["--model", model] : []), "--", agentBin, "acp"];
const p = Bun.spawn([amcp, ...args], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
const waiting = new Map<number, (m: any) => void>();
void (async () => {
  let buf = "";
  const dec = new TextDecoder();
  for await (const c of p.stdout as ReadableStream<Uint8Array>) {
    buf += dec.decode(c);
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const m = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      if (m.id !== undefined) waiting.get(m.id)?.(m);
      else console.log("notification:", JSON.stringify(m).slice(0, 200));
    }
  }
})();
let n = 0;
const rpc = (method: string, params: object = {}) =>
  new Promise<any>((res) => {
    const id = ++n;
    waiting.set(id, res);
    (p.stdin as any).write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    (p.stdin as any).flush();
  });
console.log("initialize:", JSON.stringify((await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke" } })).result.serverInfo));
console.log("tools:", (await rpc("tools/list")).result.tools.map((t: any) => t.name).join(", "));
const r = await rpc("tools/call", { name: "prompt", arguments: { prompt: text, timeout_s: 300 }, _meta: { progressToken: "s1" } });
console.log("prompt:", r.result.isError ? "ERROR" : "ok", r.result.content[0].text.slice(0, 1500));
const sid = JSON.parse(r.result.content[0].text).session_id;
if (sid) {
  const s = await rpc("tools/call", { name: "sessions", arguments: {} });
  console.log("sessions:", s.result.content[0].text.slice(0, 600));
}
(p.stdin as any).end();
await p.exited;
console.log("amcp exit:", p.exitCode);
