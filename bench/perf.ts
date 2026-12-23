/** 运行时自身的开销。工具与模型都是空操作，测到的就是框架成本。 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { Runtime } from "../src/runtime.ts";
import { fold } from "../src/state.ts";
import { MemoryStore } from "../src/store-memory.ts";
import { SqliteStore } from "../src/store-sqlite.ts";
import type { Event, Model, Store, Tool } from "../src/types.ts";

const q = (xs: number[], p: number) => { const s = xs.toSorted((a, b) => a - b); return Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))]! * 1000) / 1000; };
const TURNS = 20;
const model: Model = { name: "noop", complete: async (m) => {
  const n = m.filter((x) => x.role === "assistant").length;
  return { text: "", calls: n < TURNS ? [{ tool: "noop", args: { n } }] : [], usage: { input: 1, output: 1 } };
} };
const noop: Tool = { name: "noop", description: "", parameters: { type: "object" }, timeoutMs: 1000, contract: { kind: "opaque", settleMs: 1000 }, execute: async () => null };

async function runs(store: Store, n: number) {
  const ms: number[] = [];
  for (let i = 0; i < n; i++) {
    const rt = new Runtime({ store, model, tools: [noop] });
    const id = rt.start("x", { maxTurns: TURNS + 1, maxTokens: 1e9 });
    const t = performance.now();
    await rt.run(id);
    ms.push((performance.now() - t) / TURNS);
  }
  return { p50: q(ms, 0.5), p99: q(ms, 0.99) };
}

const dir = mkdtempSync(join(tmpdir(), "ratchet-perf-"));
try {
  const store = new SqliteStore(join(dir, "p.db"));
  await runs(store, 5);
  const e: Event = { t: "model_requested", at: 1, turn: 1 };
  store.create("a", { t: "run_started", at: 0, input: "", budget: { maxTurns: 1, maxTokens: 1 } }, 0);
  store.acquire("a", "w", 0, 1e15);
  const appends: number[] = [];
  for (let i = 0; i < 2000; i++) { const t = performance.now(); store.append("a", 1, i + 1, [e], 0, 0, true); appends.push(performance.now() - t); }
  const recovery = [];
  for (const n of [100, 1000, 10_000]) {
    store.create(`r${n}`, { t: "run_started", at: 0, input: "", budget: { maxTurns: 1, maxTokens: 1 } }, 0);
    store.acquire(`r${n}`, "w", 0, 1e15);
    const events: Event[] = [];
    for (let i = 1; events.length < n; i++) events.push(
      { t: "model_responded", at: 1, turn: i, reply: { text: "", calls: [{ tool: "noop", args: { i } }], usage: { input: 1, output: 1 } } },
      { t: "tool_completed", at: 1, callId: `${i}.0`, result: "x".repeat(200), via: "reply" });
    store.append(`r${n}`, 1, 1, events, 0, 0, true);
    const ts = Array.from({ length: 20 }, () => { const t = performance.now(); fold(store.load(`r${n}`)); return performance.now() - t; });
    recovery.push({ events: n, p50ms: q(ts, 0.5) });
  }
  const result = { cpu: cpus()[0]!.model.trim(), node: process.version, durableAppendMs: { p50: q(appends, 0.5), p99: q(appends, 0.99) },
    perTurnMs: { sqlite: await runs(store, 60), memory: await runs(new MemoryStore(), 60) }, recovery };
  store.close();
  console.log(JSON.stringify(result, null, 2));
  if (process.argv[2]) writeFileSync(process.argv[2], `${JSON.stringify(result, null, 2)}\n`);
} finally { rmSync(dir, { recursive: true, force: true }); }
