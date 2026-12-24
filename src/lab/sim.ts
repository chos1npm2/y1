/**
 * 崩溃实验室的模拟器。
 *
 * 给定（工作负载，策略，故障计划），执行过程完全确定：没有随机数、没有真实时钟。
 * 故障用“第几个操作”定位，因此可以枚举、重放和缩减。
 */
import { decide, drive, REPEATED } from "../engine.ts";
import type { DriveResult, EngineConfig, Policy } from "../engine.ts";
import { canonical, fold } from "../state.ts";
import { MemoryStore } from "../store-memory.ts";
import type {
  Args, Event, Joined, Json, Message, ModelReply, Op, ProbeOutcome, Tool, ToolOutcome,
} from "../types.ts";

export type Fault =
  /** 在第 at 个操作执行之前进程崩溃，随后由新进程接手。 */
  | { at: number; kind: "crash" }
  /** 同上，但停机 25 小时，超过幂等键有效期。 */
  | { at: number; kind: "crash_long" }
  /** 请求已发出，进程崩溃，请求在很久以后才生效。 */
  | { at: number; kind: "crash_late" }
  /** 已生效，但响应丢失。 */
  | { at: number; kind: "lost_reply" }
  /** 客户端超时，请求随后才生效。 */
  | { at: number; kind: "late" }
  /** 请求丢失，从未生效，客户端看到超时。 */
  | { at: number; kind: "dropped" }
  /** 服务端明确拒绝，可重试（429）。 */
  | { at: number; kind: "throttled" }
  /** 模型接口返回可重试错误。 */
  | { at: number; kind: "model_error" }
  | { at: number; kind: "probe_error" }
  /** 进程长时间停顿、租约过期，新进程执行 span 个操作后旧进程才醒来。 */
  | { at: number; kind: "stall"; span: number }
  /** 并行请求中，排在第 pick 位的先返回。 */
  | { at: number; kind: "reorder"; pick: number };
export type FaultKind = Fault["kind"];

export interface Workload {
  name: string;
  title: string;
  input: string;
  tools: Tool[];
  model: (messages: Message[]) => ModelReply;
}

export interface Commit { at: number; tool: string; args: Args; key: string; via: string }
/** detail 只在展示时才需要，因此是函数；探索时不会为它付出代价。 */
export interface TraceStep { i: number; at: number; actor: string; op: Op["op"]; detail: () => string; fault?: FaultKind;
  /** 执行 join 时尚未取回的请求数。 */
  inFlight?: number }

export type Violation = "duplicate" | "false_success" | "false_failure" | "unapproved" | "stuck";
export interface Outcome {
  violations: { kind: Violation; detail: string }[];
  status: string;
  escalations: number;
  modelCalls: number;
  ops: number;
  virtualMs: number;
  trace: TraceStep[];
  commits: Commit[];
  events: Event[];
}

const RUN = "run";
const LEASE = 30_000;
const MAX_OPS = 400;
const COST: Record<Op["op"], number> = { acquire: 2, load: 2, append: 5, release: 2, sleep: 0, model: 1000, tool: 200, probe: 100, start: 1, join: 0 };

class World {
  clock = 1_000_000;
  commits: Commit[] = [];
  private pending: { at: number; tool: Tool; args: Args; key: string }[] = [];
  readonly tools: Map<string, Tool>;
  constructor(tools: Tool[]) { this.tools = new Map(tools.map((t) => [t.name, t])); }

  advance(ms: number): void {
    if (!(ms >= 0)) throw new Error(`时钟不能倒退：${ms}`);
    const target = this.clock + ms;
    this.pending.sort((a, b) => a.at - b.at);
    while (this.pending[0] && this.pending[0].at <= target) {
      const p = this.pending.shift()!;
      this.clock = Math.max(this.clock, p.at);
      this.commit(p.tool, p.args, p.key, "延迟到达");
    }
    this.clock = target;
  }
  commit(t: Tool, args: Args, key: string, via = "正常"): Json {
    if (t.contract.kind === "read") return { ok: true };
    const ttl = t.contract.kind === "idempotent" ? t.contract.keyTtlMs : 0;
    const seen = ttl ? this.commits.find((c) => c.tool === t.name && c.key === key && this.clock < c.at + ttl) : undefined;
    if (!seen) this.commits.push({ at: this.clock, tool: t.name, args, key, via });
    return { ok: true };
  }
  /** 最坏情况：恰好在契约允许的最后一刻才生效。 */
  schedule(t: Tool, args: Args, key: string): void {
    const settle = t.contract.kind === "read" ? 0 : t.contract.settleMs;
    this.pending.push({ at: this.clock + settle, tool: t, args, key });
  }
  drain(): void {
    const last = Math.max(this.clock, ...this.pending.map((p) => p.at));
    this.advance(last - this.clock);
  }
}

const signatures = new WeakMap<object, string>();
/** 效果的身份：工具名 + 规范化参数。参数对象在一次探索中反复出现，因此缓存。 */
function effectId(tool: string, args: Args): string {
  let sig = signatures.get(args);
  if (sig === undefined) signatures.set(args, sig = canonical(args));
  return tool + sig;
}

interface Actor { name: string; inFlight: (Joined & { readyAt: number })[]; gen: Generator<Op, DriveResult, unknown>; next: Op | null; result: DriveResult | null }

function describe(op: Op): string {
  switch (op.op) {
    case "append": return op.events.map((e) => ("callId" in e ? `${e.t}(${e.callId})` : e.t)).join(", ");
    case "tool": case "probe": case "start": return `${op.tool}(${canonical(op.args)})`;
    case "sleep": return `${op.ms} ms`;
    default: return "";
  }
}

export function simulate(w: Workload, policy: Policy, faults: Fault[]): Outcome {
  const world = new World(w.tools);
  const store = new MemoryStore();
  const byOp = new Map(faults.map((f) => [f.at, f]));
  const trace: TraceStep[] = [];
  let index = 0;
  let modelCalls = 0;
  let escalations = 0;
  let workers = 0;

  const cfg: EngineConfig = { tools: world.tools, now: () => world.clock, leaseMs: LEASE, maxAttempts: 5, backoffMs: 500, policy };
  store.create(RUN, { t: "run_started", at: world.clock, input: w.input, budget: { maxTurns: 20, maxTokens: 1e6 } }, world.clock);

  const spawn = (): Actor => {
    const name = `W${++workers}`;
    const a: Actor = { name, inFlight: [], gen: drive(cfg, RUN, name), next: null, result: null };
    resume(a, undefined);
    return a;
  };
  const resume = (a: Actor, value: unknown): void => {
    const r = a.gen.next(value);
    if (r.done) { a.result = r.value; a.next = null; } else a.next = r.value;
  };

  /** 执行一个操作。返回 "dead" 表示进程在此崩溃。 */
  const exec = (op: Op, fault: Fault | undefined, actor: Actor): { value: unknown } | "dead" => {
    world.advance(COST[op.op]);
    switch (op.op) {
      case "acquire": return { value: store.acquire(op.runId, op.worker, world.clock, world.clock + LEASE) };
      case "load": return { value: store.load(op.runId) };
      case "append":
        return { value: store.append(op.runId, op.epoch, op.seq, op.events, world.clock + LEASE, world.clock, op.fenced) };
      case "release": store.release(op.runId, op.epoch); return { value: undefined };
      case "sleep":
        world.advance(op.ms);
        store.renew(op.runId, op.epoch, world.clock + LEASE);
        return { value: undefined };
      case "model":
        modelCalls++;
        store.renew(op.runId, op.epoch, world.clock + LEASE);
        return { value: fault?.kind === "model_error" ? { ok: false, error: "529", retryable: true } : { ok: true, reply: w.model(op.messages) } };
      case "probe": {
        if (fault?.kind === "probe_error") return { value: { ok: false, error: "超时" } satisfies ProbeOutcome };
        const hit = world.commits.some((c) => c.tool === op.tool && c.key === op.key);
        return { value: { ok: true, value: hit ? { found: true, result: { ok: true } } : { found: false } } satisfies ProbeOutcome };
      }
      case "join": {
        const [j] = actor.inFlight.splice(fault?.kind === "reorder" ? fault.pick : 0, 1);
        world.advance(Math.max(0, j!.readyAt - world.clock));
        store.renew(op.runId, op.epoch, world.clock + LEASE);
        return { value: j };
      }
      case "tool": case "start": {
        const t = world.tools.get(op.tool)!;
        const out = (outcome: ToolOutcome) => {
          if (op.op === "tool") return { value: outcome };
          actor.inFlight.push({ callId: op.callId, outcome, readyAt: world.clock + COST.tool });
          return { value: undefined };
        };
        // 与 runtime.ts 相同：过期的派发不会发出去，因此确定没有生效。
        if (op.dispatchBy !== null && world.clock > op.dispatchBy) return out({ kind: "rejected", error: "租约已过期", retryable: true });
        switch (fault?.kind) {
          case "crash_late": world.schedule(t, op.args, op.key); return "dead";
          case "late": world.schedule(t, op.args, op.key); return out({ kind: "unknown", error: "超时" });
          case "lost_reply": world.commit(t, op.args, op.key); return out({ kind: "unknown", error: "连接断开" });
          case "dropped": return out({ kind: "unknown", error: "超时" });
          case "throttled": return out({ kind: "rejected", error: "429", retryable: true });
          default: return out({ kind: "ok", result: world.commit(t, op.args, op.key) });
        }
      }
    }
  };

  let current = spawn();
  let stalled: { actor: Actor; left: number } | null = null;
  let stuck = false;

  for (;;) {
    if (index >= MAX_OPS) { stuck = true; break; }
    // 旧进程醒来后一口气执行到结束（或被 epoch 拦下），再继续新进程。
    const wake: boolean = stalled !== null && (stalled.left <= 0 || current.result !== null);
    const actor: Actor = wake ? stalled!.actor : current;

    if (actor.result === null) {
      const op = actor.next!;
      const i = index++;
      const f = byOp.get(i);
      const step: TraceStep = { i, at: world.clock, actor: actor.name, op: op.op, detail: () => describe(op) };
      if (f) step.fault = f.kind;
      if (op.op === "join") step.inFlight = actor.inFlight.length;
      trace.push(step);
      if (!wake && stalled) stalled.left--;

      if (f?.kind === "stall" && !stalled) {
        world.advance(LEASE + 1);
        stalled = { actor, left: f.span };
        current = spawn();
        continue;
      }
      const dead = f?.kind === "crash" || f?.kind === "crash_long";
      const r = dead ? "dead" : exec(op, f, actor);
      if (r === "dead") {
        world.advance(f?.kind === "crash_long" ? 25 * 3_600_000 : LEASE + 1);
        if (wake) stalled = null; else current = spawn();
        continue;
      }
      resume(actor, r.value);
      continue;
    }

    if (wake) { stalled = null; continue; }
    if (actor.result === "completed" || actor.result === "failed") break;
    if (actor.result === "waiting") {
      const s = fold(store.load(RUN));
      const c = s.calls.find((x) => x.phase === "escalated" || x.phase === "awaiting_approval");
      if (c?.phase === "escalated") {
        escalations++;
        world.advance(Math.max(0, c.waitingFor!.decideAfter - world.clock) + 60_000);
        const happened = world.commits.some((k) => k.tool === c.tool && canonical(k.args) === canonical(c.args));
        decide(store, RUN, c.id, { kind: "doubt", verdict: happened ? "happened" : "retry" }, "sim", world.clock);
      } else if (c) {
        world.advance(60_000);
        // 审批人批准正常操作，拒绝模型的重复操作。
        const approved = !c.waitingFor!.reason.startsWith(REPEATED);
        decide(store, RUN, c.id, { kind: "approval", approved }, "sim", world.clock);
      }
    } else {
      world.advance(LEASE + 1);
    }
    index++;
    current = spawn();
  }

  world.drain();
  const events = store.load(RUN);
  return {
    violations: check(world, events, stuck, policy), status: stuck ? "stuck" : (current.result ?? "stuck"),
    escalations, modelCalls, ops: index, virtualMs: world.clock - 1_000_000, trace, commits: world.commits, events,
  };
}

/**
 * 判定只对照“外部世界的真实账本”与“日志声称的结果”，不使用内核的内部状态机，
 * 避免用被测代码证明它自己。效果的身份由（工具，参数）决定，与幂等键无关。
 */
function check(world: World, events: Event[], stuck: boolean, policy: Policy): Outcome["violations"] {
  const out: Outcome["violations"] = [];
  const id = effectId;
  const count = new Map<string, number>();
  for (const c of world.commits) count.set(id(c.tool, c.args), (count.get(id(c.tool, c.args)) ?? 0) + 1);
  for (const [k, n] of count) if (n > 1) out.push({ kind: "duplicate", detail: `${k} 生效了 ${n} 次` });

  let start = 0;
  if (policy.resume === "scratch") start = events.findLastIndex((e) => e.t === "run_restarted") + 1;
  const calls = new Map<string, { tool: string; args: Args }>();
  const approvedAt = new Map<string, number>();
  const claims = new Map<string, boolean>();
  for (const e of events.slice(start)) {
    if (e.t === "model_responded") e.reply.calls.forEach((c, i) => calls.set(`${e.turn}.${i}`, c));
    if (e.t === "approval_decided" && e.approved) {
      const c = calls.get(e.callId)!;
      approvedAt.set(id(c.tool, c.args), e.at);
    }
    if (e.t === "tool_completed") claims.set(e.callId, true);
    if (e.t === "doubt_resolved" && e.verdict === "happened") claims.set(e.callId, true);
    if (e.t === "tool_failed") claims.set(e.callId, false);
  }
  const succeeded = new Set([...claims].filter(([, ok]) => ok).map(([callId]) => id(calls.get(callId)!.tool, calls.get(callId)!.args)));
  for (const [callId, ok] of claims) {
    const c = calls.get(callId);
    const t = c && world.tools.get(c.tool);
    if (!c || !t || t.contract.kind === "read") continue;
    const n = count.get(id(c.tool, c.args)) ?? 0;
    if (ok && n === 0) out.push({ kind: "false_success", detail: `${c.tool} 记录为成功，实际未生效` });
    // 第一次确实没生效、模型换一次调用后成功，不算误报失败。
    if (!ok && n > 0 && !succeeded.has(id(c.tool, c.args))) out.push({ kind: "false_failure", detail: `${c.tool} 记录为失败，实际已生效` });
  }
  for (const c of world.commits) {
    if (!world.tools.get(c.tool)!.needsApproval?.(c.args)) continue;
    const at = approvedAt.get(id(c.tool, c.args));
    if (policy.resume === "log" && (at === undefined || at > c.at)) out.push({ kind: "unapproved", detail: `${c.tool} 未经批准就执行` });
  }
  if (stuck) out.push({ kind: "stuck", detail: `执行 ${MAX_OPS} 个操作仍未结束` });
  return out;
}
