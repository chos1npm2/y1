import type { Policy } from "../engine.ts";
import { simulate } from "./sim.ts";
import type { Fault, Outcome, TraceStep, Violation, Workload } from "./sim.ts";

/** 在一次执行的第 from 步及之后，所有可以再插入的单个故障。 */
export function* extensions(trace: TraceStep[], from: number, spans: (n: number) => number[]): Generator<Fault> {
  for (const s of trace) {
    if (s.i < from) continue;
    const at = s.i;
    yield { at, kind: "crash" };
    yield { at, kind: "crash_long" };
    if (s.op === "tool" || s.op === "start") {
      yield { at, kind: "crash_late" };
      yield { at, kind: "lost_reply" };
      yield { at, kind: "late" };
      yield { at, kind: "dropped" };
      yield { at, kind: "throttled" };
    }
    for (let pick = 1; pick < (s.inFlight ?? 0); pick++) yield { at, kind: "reorder", pick };
    if (s.op === "model") yield { at, kind: "model_error" };
    if (s.op === "probe") yield { at, kind: "probe_error" };
    for (const span of spans(trace.length - at)) yield { at, kind: "stall", span };
  }
}

export interface Summary {
  schedules: number;
  bad: number;
  byKind: Partial<Record<Violation, number>>;
  escalated: number;
  modelCalls: number;
  completed: number;
  first: { faults: Fault[]; outcome: Outcome } | null;
}

export const allSpans = (n: number): number[] => Array.from({ length: n + 12 }, (_, i) => i + 1);
export const someSpans = (n: number): number[] => [1, 3, 5, 8, 13, n + 12];

/**
 * 穷举至多 depth 个故障的全部计划。
 * 先执行较浅的计划再向后追加故障，因此首个反例的故障数一定最少。
 * 传入 root 时只探索以它为前缀的计划，用于多线程切分。
 */
export function explore(w: Workload, policy: Policy, depth: number, stopAtFirst = false, root: Fault[] = []): Summary {
  const sum: Summary = { schedules: 0, bad: 0, byKind: {}, escalated: 0, modelCalls: 0, completed: 0, first: null };
  let layer: Fault[][] = [root];
  for (let d = root.length; d <= depth; d++) {
    const next: Fault[][] = [];
    for (const faults of layer) {
      const o = simulate(w, policy, faults);
      tally(sum, faults, o);
      if (stopAtFirst && sum.first) return sum;
      if (d < depth) {
        const from = faults.length ? faults.at(-1)!.at + 1 : 0;
        for (const f of extensions(o.trace, from, depth === 1 ? allSpans : someSpans)) next.push([...faults, f]);
      }
    }
    layer = next;
  }
  return sum;
}

function tally(sum: Summary, faults: Fault[], o: Outcome): void {
  sum.schedules++;
  sum.modelCalls += o.modelCalls;
  if (o.escalations) sum.escalated++;
  if (o.status === "completed") sum.completed++;
  if (!o.violations.length) return;
  sum.bad++;
  for (const k of new Set(o.violations.map((v) => v.kind))) sum.byKind[k] = (sum.byKind[k] ?? 0) + 1;
  sum.first ??= { faults, outcome: o };
}

/** mulberry32：小而可复现的伪随机数。 */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** 逐个追加故障，得到一个较深的随机计划。同一种子永远得到同一计划。 */
export function randomSchedule(w: Workload, policy: Policy, seed: number, maxFaults: number): Fault[] {
  const r = rng(seed);
  const n = 1 + Math.floor(r() * maxFaults);
  const faults: Fault[] = [];
  for (let k = 0; k < n; k++) {
    const from = faults.length ? faults.at(-1)!.at + 1 : 0;
    const options = [...extensions(simulate(w, policy, faults).trace, from, someSpans)];
    // 偏向靠前的位置，否则故障很快就用完了剩余的步骤。
    const pick = options[Math.floor(r() ** 2 * options.length)];
    if (!pick) break;
    faults.push(pick);
  }
  return faults;
}

/**
 * 缩减失败计划：反复尝试删除故障、缩短停顿、换成更简单的故障，只要仍触发同类违规就保留。
 * 故障按操作序号定位，删除一个会使后面的错位，因此删除时还会尝试整体平移其后的故障。
 */
export function shrink(w: Workload, policy: Policy, faults: Fault[], kind: Violation): { faults: Fault[]; runs: number } {
  let best = faults;
  let runs = 0;
  const fails = (f: Fault[]) => { runs++; return simulate(w, policy, f).violations.some((v) => v.kind === kind); };
  for (let changed = true; changed;) {
    changed = false;
    outer: for (let i = 0; i < best.length; i++) {
      const rest = best.filter((_, j) => j !== i);
      for (const shift of [0, ...Array.from({ length: 24 }, (_, k) => k + 1).flatMap((k) => [-k, k])]) {
        const cand = rest.map((f, j) => (j >= i ? { ...f, at: f.at + shift } : f));
        if (new Set(cand.map((f) => f.at)).size < cand.length || cand.some((f) => f.at < 0)) continue;
        if (fails(cand)) { best = cand; changed = true; break outer; }
      }
    }
    for (let i = 0; i < best.length; i++) {
      const f = best[i]!;
      const simpler: Fault[] = [];
      if (f.kind === "stall") for (let s = 1; s < f.span; s++) simpler.push({ ...f, span: s });
      if (f.kind === "crash_long") simpler.push({ at: f.at, kind: "crash" });
      for (const s of simpler) {
        const cand = best.with(i, s);
        if (fails(cand)) { best = cand; changed = true; break; }
      }
    }
  }
  return { faults: best, runs };
}
