/**
 * 实验室评测。
 *   node bench/lab.ts [输出.json]          对照、消融、随机计划，16 线程约 80 秒
 *   加 --quick                             随机部分只跑十分之一，用于 CI
 *   node bench/lab.ts --deep [输出.json]   穷举三重故障，约 1830 万条计划，16 线程约 4 分钟
 */
import { writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { isMainThread, parentPort, Worker } from "node:worker_threads";
import { SAFE } from "../src/engine.ts";
import { explore, extensions, randomSchedule, rng, shrink, someSpans } from "../src/lab/explore.ts";
import type { Summary } from "../src/lab/explore.ts";
import { ABLATIONS, BASELINES } from "../src/lab/policies.ts";
import { simulate } from "../src/lab/sim.ts";
import type { Fault, Violation } from "../src/lab/sim.ts";
import { randomWorkload, WORKLOADS } from "../src/lab/workloads.ts";

type Job = { w: number; p: string } & (
  | { kind: "explore"; depth: number; root: Fault[] }
  | { kind: "random" | "generated"; from: number; to: number });
interface Part { schedules: number; bad: number; completed: number; escalated: number; modelCalls: number; byKind: Summary["byKind"]; first: Fault[] | null }

const all = [...BASELINES, ...ABLATIONS];
const policyOf = (id: string) => all.find((p) => p.id === id)!.policy;

function work(j: Job): Part {
  const fixed = WORKLOADS[j.w]!;
  const policy = policyOf(j.p);
  if (j.kind === "explore") {
    const s = explore(fixed, policy, j.depth, false, j.root);
    return { ...s, first: s.first?.faults ?? null };
  }
  const out: Part = { schedules: 0, bad: 0, completed: 0, escalated: 0, modelCalls: 0, byKind: {}, first: null };
  for (let seed = j.from; seed < j.to; seed++) {
    const w = j.kind === "generated" ? randomWorkload(seed, rng) : fixed;
    const f = randomSchedule(w, policy, seed, 8);
    const o = simulate(w, policy, f);
    out.schedules++;
    out.modelCalls += o.modelCalls;
    if (o.status === "completed") out.completed++;
    if (o.escalations) out.escalated++;
    if (o.violations.length) { out.bad++; out.first ??= f; }
  }
  return out;
}

if (!isMainThread) {
  parentPort!.on("message", (j: Job) => parentPort!.postMessage(work(j)));
} else {
  const started = performance.now();
  const size = Math.max(1, Math.min(16, Math.floor(availableParallelism() * 0.6)));
  const workers = Array.from({ length: size }, () => new Worker(new URL(import.meta.url)));
  const idle = [...workers];
  const waiting: ((w: Worker) => void)[] = [];
  const submit = async (j: Job): Promise<Part> => {
    const w = idle.pop() ?? await new Promise<Worker>((r) => waiting.push(r));
    try {
      return await new Promise<Part>((res, rej) => { w.removeAllListeners(); w.once("message", res); w.once("error", rej); w.postMessage(j); });
    } finally {
      const next = waiting.shift();
      if (next) next(w); else idle.push(w);
    }
  };
  const merge = (parts: Part[]): Part => parts.reduce((a, b) => {
    const byKind = { ...a.byKind };
    for (const [k, n] of Object.entries(b.byKind) as [Violation, number][]) byKind[k] = (byKind[k] ?? 0) + n;
    return { schedules: a.schedules + b.schedules, bad: a.bad + b.bad, completed: a.completed + b.completed, escalated: a.escalated + b.escalated,
      modelCalls: a.modelCalls + b.modelCalls, byKind, first: !a.first || (b.first && b.first.length < a.first.length) ? b.first : a.first };
  });
  /** 按第一个故障切分，覆盖与单线程穷举相同（停顿长度统一抽样）。 */
  const full = async (w: number, p: string, depth: number): Promise<Part> => {
    const base = simulate(WORKLOADS[w]!, policyOf(p), []);
    const roots = [...extensions(base.trace, 0, someSpans)].map((f) => [f]);
    return merge([work({ kind: "explore", w, p, depth: 0, root: [] }), ...await Promise.all(roots.map((root) => submit({ kind: "explore", w, p, depth, root })))]);
  };

  const lap = (what: string) => console.error(`${((performance.now() - started) / 1000).toFixed(1)}s ${what}`);
  const names = WORKLOADS.map((w) => w.name);
  const deepOnly = process.argv.includes("--deep");
  const file = process.argv.slice(2).find((a) => !a.startsWith("--"));
  const save = (v: object) => { if (file) writeFileSync(file, `${JSON.stringify(v, null, 2)}\n`); };
  if (deepOnly) {
    const deep = await Promise.all(names.map(async (workload, w) => ({ workload, depth: 3, ...await full(w, "ratchet", 3) })));
    await Promise.all(workers.map((x) => x.terminate()));
    const seconds = Math.round((performance.now() - started) / 1000);
    console.table(deep.map((r) => ({ 负载: r.workload, 计划数: r.schedules, 违规: r.bad, 完成: r.completed })));
    console.log(`用时 ${seconds}s，${size} 线程`);
    save({ seconds, threads: size, deep });
    process.exit(deep.some((r) => r.bad) ? 1 : 0);
  }
  const comparison = await Promise.all(BASELINES.flatMap((b) => names.map(async (workload, w) => ({ workload, policy: b.id, depth: 2, ...await full(w, b.id, 2) }))));
  lap("对照组完成");
  const scale = process.argv.includes("--quick") ? 0.1 : 1;
  const SEEDS = 60_000 * scale;
  const random = await Promise.all(names.map(async (workload, w) => ({ workload, maxFaults: 8, ...merge(await Promise.all(
    Array.from({ length: 24 }, (_, i) => submit({ kind: "random", w, p: "ratchet", from: i * SEEDS / 24, to: (i + 1) * SEEDS / 24 })))) })));
  lap("随机计划完成");
  // 每个种子对应一个不同的任务和一条故障计划。消融用较少的种子，只看检出率。
  const TASKS = 240_000 * scale;
  const spread = async (p: string, total: number) => ({ policy: p, ...merge(await Promise.all(
    Array.from({ length: 24 }, (_, i) => submit({ kind: "generated", w: 0, p, from: i * total / 24, to: (i + 1) * total / 24 })))) });
  const generated = await Promise.all(all.map((p) => spread(p.id, p.id === "ratchet" ? TASKS : 24_000 * scale)));
  lap("随机任务完成");
  // 每个消融取能发现它的最小深度，报告该深度下的触发比例。
  const ablations = await Promise.all(ABLATIONS.flatMap((a) => names.map(async (workload, w) => {
    for (const depth of [1, 2]) {
      const r = await full(w, a.id, depth);
      if (r.bad) return { workload, ablation: a.id, depth, ...r };
    }
    return { workload, ablation: a.id, depth: 2, ...await full(w, a.id, 2) };
  })));

  lap("消融完成");
  // 缩减示例：先随机找到一个多故障反例，再缩小。
  const w = WORKLOADS[1]!;
  const policy = policyOf("no_horizon");
  let shrinkDemo: unknown = null;
  for (let seed = 0; seed < 5000 && !shrinkDemo; seed++) {
    const f = randomSchedule(w, policy, seed, 8);
    const kind = simulate(w, policy, f).violations[0]?.kind;
    if (kind && f.length >= 6) shrinkDemo = { seed, before: f, ...shrink(w, policy, f, kind) };
  }
  await Promise.all(workers.map((x) => x.terminate()));
  const result = { seconds: Math.round((performance.now() - started) / 100) / 10, threads: size, comparison, random, generated, ablations, shrinkDemo };
  console.table(comparison.map((r) => ({ 负载: r.workload, 策略: r.policy, 计划数: r.schedules, 违规: r.bad, 违规率: `${(100 * r.bad / r.schedules).toFixed(1)}%`, 问人: r.escalated, 模型调用: (r.modelCalls / r.schedules).toFixed(2) })));
  console.table(random.map((r) => ({ 负载: r.workload, 方式: "随机 1-8 故障", 计划数: r.schedules, 违规: r.bad, 完成: r.completed })));
  console.table(generated.map((r) => ({ 随机任务: r.policy, 任务数: r.schedules, 违规: r.bad, 违规率: `${(100 * r.bad / r.schedules).toFixed(2)}%`, 完成: r.completed })));
  console.table(ablations.map((r) => ({ 负载: r.workload, 消融: r.ablation, 深度: r.depth, 计划数: r.schedules, 触发: r.bad, 最小反例: JSON.stringify(r.first) })));
  console.log("缩减示例", JSON.stringify(shrinkDemo), `\n用时 ${result.seconds}s，${size} 线程，SAFE=${JSON.stringify(SAFE)}`);
  save(result);
}
