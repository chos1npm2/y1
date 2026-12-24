import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { demoInput, scriptedModel, shopTools, startShop } from "../src/demo/shop.ts";
import { McpClient } from "../src/mcp.ts";
import { openAICompat } from "../src/model-openai.ts";
import { toOtlp } from "../src/otel.ts";
import { Runtime } from "../src/runtime.ts";
import type { RuntimeOptions } from "../src/runtime.ts";
import { fold, transcript } from "../src/state.ts";
import { MemoryStore } from "../src/store-memory.ts";
import { ToolRejected } from "../src/types.ts";
import type { Args, Message, Model, ModelReply, Tool } from "../src/types.ts";

const usage = { input: 10, output: 5 };
const steps = (...rs: Partial<ModelReply>[]): Model => ({
  name: "test",
  complete: async (m: Message[]) => ({ text: "", calls: [], usage, ...rs[Math.min(m.filter((x) => x.role === "assistant").length, rs.length - 1)] }),
});
const make = (o: Partial<RuntimeOptions>) =>
  new Runtime({ store: new MemoryStore(), model: steps({ text: "完成" }), tools: [], leaseMs: 1000, backoffMs: 1, ...o });
const opaque = (execute: Tool["execute"], extra: Partial<Tool> = {}): Tool => ({
  name: "act", description: "", parameters: { type: "object" }, contract: { kind: "opaque", settleMs: 100 }, timeoutMs: 50, execute, ...extra,
});
const callAct = steps({ calls: [{ tool: "act", args: { n: 1 } }] }, { text: "完成" });

test("端到端：批准、丢响应、查询确认、人工核实", async () => {
  const shop = await startShop();
  try {
    const rt = make({ model: scriptedModel, tools: shopTools(shop.url, 300, 200), leaseMs: 300 });
    const id = rt.start(demoInput);
    assert.equal(await rt.run(id), "waiting");
    assert.equal(shop.ledger.length, 0, "批准之前不能退款");
    shop.loseReplies("/refund", "/shipment", "/sms");
    rt.decide(id, "2.0", { kind: "approval", approved: true }, "tester");
    assert.equal(await rt.run(id), "waiting");
    assert.throws(() => rt.decide(id, "3.1", { kind: "doubt", verdict: "retry" }, "tester"), /在途/);
    rt.decide(id, "3.1", { kind: "doubt", verdict: "happened" }, "tester");
    assert.equal(await rt.run(id), "completed");
    assert.deepEqual(shop.ledger.map((c) => c.path), ["/refund", "/shipment", "/sms"]);
    const via = rt.store.load(id).flatMap((e) => (e.t === "tool_completed" ? [`${e.callId}:${e.via}`] : []));
    assert.deepEqual(via, ["1.0:reply", "2.0:reply", "3.0:probe"]);
  } finally { await shop.close(); }
});

test("人工拒绝后不执行，并把拒绝告诉模型", async () => {
  let ran = 0;
  const rt = make({ model: callAct, tools: [opaque(async () => { ran++; return null; }, { needsApproval: () => true })] });
  const id = rt.start("x");
  assert.equal(await rt.run(id), "waiting");
  rt.decide(id, "1.0", { kind: "approval", approved: false }, "tester");
  assert.equal(await rt.run(id), "completed");
  assert.equal(ran, 0);
  assert.throws(() => rt.decide(id, "1.0", { kind: "approval", approved: true }, "tester"), /不在等待/);
});

test("模型重复发起同一个写操作时先问人", async () => {
  let ran = 0;
  const again = { calls: [{ tool: "act", args: { a: 1, b: 2 } }] };
  const swapped = { calls: [{ tool: "act", args: { b: 2, a: 1 } }] };
  const rt = make({ model: steps(again, swapped, { text: "完成" }), tools: [opaque(async () => { ran++; return null; })] });
  const id = rt.start("x");
  assert.equal(await rt.run(id), "waiting");
  assert.equal(ran, 1);
});

test("明确拒绝：可重试的会重试，不可重试的交给模型", async () => {
  let n = 0;
  const flaky = make({ model: callAct, tools: [opaque(async () => { if (++n < 3) throw new ToolRejected("429", true); return "ok"; })] });
  assert.equal(await flaky.run(flaky.start("x")), "completed");
  assert.equal(n, 3);
  n = 0;
  const bad = make({ model: callAct, tools: [opaque(async () => { n++; throw new ToolRejected("余额不足"); })] });
  const id = bad.start("x");
  assert.equal(await bad.run(id), "completed");
  assert.equal(n, 1);
  assert.deepEqual(fold(bad.store.load(id)).calls[0]!.outcome, { ok: false, value: "余额不足" });
});

test("工具忽略取消信号时仍按超时处理，且结果视为未知", async () => {
  const rt = make({ model: callAct, tools: [opaque(() => new Promise(() => {}))] });
  const id = rt.start("x");
  assert.equal(await rt.run(id), "waiting");
  assert.equal(fold(rt.store.load(id)).calls[0]!.phase, "escalated");
});

test("预算与轮数限制、未知工具、非法参数", async () => {
  const loop = steps({ calls: [{ tool: "nope", args: {} }] });
  const a = make({ model: loop });
  assert.equal(await a.run(a.start("x", { maxTurns: 3, maxTokens: 1e6 })), "failed");
  const b = make({ model: loop });
  const id = b.start("x", { maxTurns: 100, maxTokens: 40 });
  assert.equal(await b.run(id), "failed");
  assert.equal(fold(b.store.load(id)).tokens, 45);
  let ran = 0;
  const tool = opaque(async () => { ran++; return null; }, { parameters: { type: "object", properties: { n: { type: "string" } }, required: ["n"] } });
  const c = make({ model: callAct, tools: [tool] });
  assert.equal(await c.run(c.start("x")), "completed");
  assert.equal(ran, 0);
});

test("自相矛盾的契约在启动时报错", () => {
  const noop = async () => null;
  assert.throws(() => make({ tools: [opaque(noop, { timeoutMs: 500 })] }), /settleMs/);
  assert.throws(() => make({ tools: [opaque(noop, { contract: { kind: "verifiable", settleMs: 100 } })] }), /probe/);
  assert.throws(() => make({ tools: [opaque(noop, { contract: { kind: "idempotent", settleMs: 100, keyTtlMs: 500 } })] }), /keyTtlMs/);
  assert.throws(() => make({ tools: [opaque(noop), opaque(noop)] }), /重复/);
});

test("心跳让长时间运行的工具不会丢失租约", async () => {
  const store = new MemoryStore();
  const rt = make({ store, model: callAct, leaseMs: 90, tools: [opaque(() => new Promise((r) => setTimeout(r, 300, "ok")), { timeoutMs: 1000, contract: { kind: "opaque", settleMs: 1000 } })] });
  const id = rt.start("x");
  const p = rt.run(id);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(await make({ store }).run(id), "busy");
  assert.equal(await p, "completed");
});

test("OpenAI 兼容接口：请求格式、429 重试、4xx 直接失败", async () => {
  const seen: Args[] = [];
  let mode: "ok" | "bad" = "ok";
  const server = createServer(async (req, res) => {
    let s = "";
    for await (const c of req) s += c;
    seen.push(JSON.parse(s) as Args);
    const send = (code: number, v: unknown) => res.writeHead(code).end(JSON.stringify(v));
    if (mode === "bad") return send(401, { error: "bad key" });
    if (seen.length === 1) return send(429, {});
    const message = seen.length === 2
      ? { content: null, tool_calls: [{ function: { name: "act", arguments: '{"n":1}' } }] } : { content: "完成" };
    send(200, { choices: [{ message }], usage: { prompt_tokens: 7, completion_tokens: 3 } });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const model = openAICompat({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/`, model: "m", apiKey: "k" });
    const rt = make({ model, tools: [opaque(async () => ({ done: true }))] });
    const id = rt.start("你好");
    assert.equal(await rt.run(id), "completed");
    assert.equal(fold(rt.store.load(id)).tokens, 20);
    assert.deepEqual(seen[2]!["messages"], [
      { role: "user", content: "你好" },
      { role: "assistant", content: "", tool_calls: [{ id: "call_1_0", type: "function", function: { name: "act", arguments: '{"n":1}' } }] },
      { role: "tool", tool_call_id: "call_1_0", content: '{"done":true}' },
    ]);
    mode = "bad";
    const before = seen.length;
    assert.equal(await rt.run(rt.start("x")), "failed");
    assert.equal(seen.length, before + 1);
  } finally { server.close(); server.closeAllConnections(); }
});

test("MCP：默认按 opaque 处理，服务端中途死亡时上报人工", async () => {
  const fixture = fileURLToPath(new URL("./fixtures/mcp-server.ts", import.meta.url));
  const strict = await McpClient.connect({ command: process.execPath, args: [fixture] });
  const trusted = await McpClient.connect({ command: process.execPath, args: [fixture], trustAnnotations: true });
  try {
    const kinds = async (c: McpClient) => Object.fromEntries((await c.tools()).map((t) => [t.name, t.contract.kind]));
    assert.deepEqual(await kinds(strict), { echo: "opaque", set: "opaque", die: "opaque" });
    assert.deepEqual(await kinds(trusted), { echo: "read", set: "idempotent", die: "opaque" });
    const rt = make({ tools: await trusted.tools(), model: steps(
      { calls: [{ tool: "echo", args: { text: "hi" } }] }, { calls: [{ tool: "echo", args: {} }] }, { calls: [{ tool: "die", args: {} }] }) });
    const id = rt.start("x");
    assert.equal(await rt.run(id), "waiting");
    const s = fold(rt.store.load(id));
    assert.deepEqual(s.calls[0]!.outcome, { ok: true, value: [{ type: "text", text: "hi" }] });
    assert.equal(s.calls[1]!.outcome!.ok, false);
    assert.equal(s.calls[2]!.phase, "escalated");
  } finally { strict.close(); trusted.close(); }
});

test("OTLP 导出：同一条轨迹、ID 稳定、失败可见", async () => {
  let n = 0;
  const rt = make({ model: callAct, tools: [opaque(async () => { if (++n === 1) throw new ToolRejected("429", true); return 1; })] });
  const id = rt.start("x");
  await rt.run(id);
  type Span = { traceId: string; spanId: string; parentSpanId?: string; name: string; status: { code: number } };
  const get = () => ((toOtlp(id, rt.store.load(id), "m") as unknown as { resourceSpans: { scopeSpans: { spans: Span[] }[] }[] }).resourceSpans[0]!.scopeSpans[0]!.spans);
  const spans = get();
  assert.deepEqual(spans.map((s) => `${s.name}:${s.status.code}`),
    ["invoke_agent ratchet:1", "chat m:1", "execute_tool act:2", "execute_tool act:1", "chat m:1"]);
  assert.equal(new Set(spans.map((s) => s.traceId)).size, 1);
  assert.equal(new Set(spans.map((s) => s.spanId)).size, spans.length);
  assert.ok(spans.slice(1).every((s) => s.parentSpanId === spans[0]!.spanId));
  assert.deepEqual(get(), spans);
});

test("同一轮的并行工具：真的同时执行，先返回的先落盘", async () => {
  const wait = (name: string, ms: number): Tool => ({ name, description: "", parameters: { type: "object" }, contract: { kind: "read" },
    execute: () => new Promise((r) => setTimeout(r, ms, name)) });
  const rt = make({ model: steps({ calls: [{ tool: "slow", args: {} }, { tool: "fast", args: {} }] }, { text: "完成" }), tools: [wait("slow", 300), wait("fast", 100)] });
  const id = rt.start("x");
  const t = performance.now();
  assert.equal(await rt.run(id), "completed");
  assert.ok(performance.now() - t < 390, "耗时应接近最慢的一个，而不是两者之和");
  const events = rt.store.load(id);
  assert.deepEqual(events.flatMap((e) => (e.t === "tool_completed" ? [e.result] : [])), ["fast", "slow"]);
  // 模型看到的顺序始终与它发起的顺序一致，与谁先返回无关。
  assert.deepEqual(transcript(fold(events)).flatMap((m) => (m.role === "tool" ? [m.content] : [])), ["slow", "fast"]);
});

test("写操作默认不并行；同一组里完全相同的两个写操作，第二个要先问人", async () => {
  let running = 0;
  let peak = 0;
  let ran = 0;
  const act = async () => { ran++; peak = Math.max(peak, ++running); await new Promise((r) => setTimeout(r, 10)); running--; return null; };
  const two = steps({ calls: [{ tool: "act", args: { n: 1 } }, { tool: "act", args: { n: 2 } }] }, { text: "完成" });
  const serial = make({ model: two, tools: [opaque(act)] });
  assert.equal(await serial.run(serial.start("x")), "completed");
  assert.equal(peak, 1);
  const parallel = make({ model: two, tools: [opaque(act, { concurrent: true })] });
  assert.equal(await parallel.run(parallel.start("x")), "completed");
  assert.equal(peak, 2);
  ran = 0;
  const twins = make({ model: steps({ calls: [{ tool: "act", args: { n: 1 } }, { tool: "act", args: { n: 1 } }] }), tools: [opaque(act, { concurrent: true })] });
  assert.equal(await twins.run(twins.start("x")), "waiting");
  assert.equal(ran, 1);
});

test("需要批准的重复操作，会告诉审批人这是第二次", async () => {
  const again = { calls: [{ tool: "act", args: { n: 1 } }] };
  const rt = make({ model: steps(again, again), tools: [opaque(async () => null, { needsApproval: () => true })] });
  const id = rt.start("x");
  await rt.run(id);
  rt.decide(id, "1.0", { kind: "approval", approved: true }, "tester");
  await rt.run(id);
  assert.match(fold(rt.store.load(id)).calls[1]!.waitingFor!.reason, /重复/);
});
