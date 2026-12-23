/**
 * 内核：一个生成器，每次需要接触外界就 yield 一个 Op。
 *
 * 生产环境由 runtime.ts 解释这些 Op（SQLite、HTTP、真实时钟）；
 * 实验室由 lab/sim.ts 解释（内存、虚拟时钟、故障注入）。两边跑的是同一份代码。
 *
 * 没有单独的“恢复流程”：进程崩溃与请求超时在日志里长得一样，都是“有意图、无结果”，走同一条路径。
 */
import { apply, canonical, findCall, fold, transcript } from "./state.ts";
import type { CallState, RunState } from "./state.ts";
import { validateArgs } from "./schema.ts";
import type {
  Event, Lease, ModelOutcome, Op, ProbeOutcome, RunStatus, Store, Tool, ToolOutcome, Verdict,
} from "./types.ts";

/** 各项安全机制的开关。生产环境只用 SAFE；其余组合只为实验室的对照与消融存在。 */
export interface Policy {
  resume: "log" | "scratch";
  onDoubt: "contract" | "retry" | "give_up";
  /** 派发工具之前先持久化意图。 */
  logIntent: boolean;
  /** 同一次逻辑调用的所有尝试共用一个键。 */
  stableKey: boolean;
  /** 追加日志时校验 epoch，拒绝失去租约的旧进程。 */
  fencing: boolean;
  /** 超过租约期限后禁止派发。 */
  dispatchDeadline: boolean;
  /** 等在途请求必然落定之后，才相信“没查到”。 */
  horizon: boolean;
  /** 后一次尝试失败时，保留对前一次尝试的疑问。 */
  keepDoubt: boolean;
  /** 幂等键可能过期后不再盲目重试。 */
  keyTtl: boolean;
}
export const SAFE: Policy = {
  resume: "log", onDoubt: "contract", logIntent: true, stableKey: true, fencing: true,
  dispatchDeadline: true, horizon: true, keepDoubt: true, keyTtl: true,
};

export interface EngineConfig {
  tools: Map<string, Tool>;
  now: () => number;
  leaseMs: number;
  maxAttempts: number;
  backoffMs: number;
  policy: Policy;
}
export type DriveResult = RunStatus | "busy" | "fenced";

/** 控制流信号，不是错误：用普通对象抛出，省去采集调用栈的开销。 */
const FENCED = Symbol("fenced");

const settleOf = (t: Tool) => (t.contract.kind === "read" ? 0 : t.contract.settleMs);

export function* drive(cfg: EngineConfig, runId: string, worker: string): Generator<Op, DriveResult, unknown> {
  const { now, policy } = cfg;
  const lease = (yield { op: "acquire", runId, worker, until: now() + cfg.leaseMs }) as Lease | null;
  if (!lease) return "busy";
  const epoch = lease.epoch;
  const history = (yield { op: "load", runId }) as Event[];
  const last = history.at(-1);
  const s = fold(history, !policy.keepDoubt);

  function* record(...events: Event[]): Generator<Op, void, unknown> {
    const ok = yield { op: "append", runId, epoch, seq: s.seq, events, until: now() + cfg.leaseMs, fenced: policy.fencing };
    if (!ok) throw FENCED;
    for (const e of events) apply(s, e, !policy.keepDoubt);
  }
  const backoff = (n: number): Op => ({ op: "sleep", runId, epoch, ms: cfg.backoffMs * 2 ** Math.min(n - 1, 6) });

  function* callModel(): Generator<Op, void, unknown> {
    const turn = s.turn + 1;
    if (turn > s.budget.maxTurns) return yield* record({ t: "run_failed", at: now(), error: `超过最大轮数 ${s.budget.maxTurns}` });
    if (s.tokens >= s.budget.maxTokens) return yield* record({ t: "run_failed", at: now(), error: `超过 token 预算 ${s.budget.maxTokens}` });
    if (s.modelAttempts >= cfg.maxAttempts) return yield* record({ t: "run_failed", at: now(), error: "模型连续调用失败" });
    if (s.modelAttempts > 0) yield backoff(s.modelAttempts);
    yield* record({ t: "model_requested", at: now(), turn });
    const r = (yield { op: "model", runId, epoch, messages: transcript(s) }) as ModelOutcome;
    if (r.ok) yield* record({ t: "model_responded", at: now(), turn, reply: r.reply });
    else if (!r.retryable) yield* record({ t: "run_failed", at: now(), error: `模型调用失败：${r.error}` });
  }

  function* dispatch(c: CallState): Generator<Op, void, unknown> {
    const attempt = c.attempts + 1;
    const key = policy.stableKey ? `${runId}/${c.id}` : `${runId}/${c.id}/${epoch}.${attempt}`;
    const at = now();
    const dispatchBy = at + cfg.leaseMs;
    if (policy.logIntent) yield* record({ t: "tool_intent", at, callId: c.id, attempt, key, dispatchBy });
    const r = (yield {
      op: "tool", runId, epoch, tool: c.tool, args: c.args, key,
      dispatchBy: policy.dispatchDeadline ? dispatchBy : null,
    }) as ToolOutcome;
    if (r.kind === "ok") yield* record({ t: "tool_completed", at: now(), callId: c.id, result: r.result, via: "reply" });
    else if (r.kind === "unknown") yield* record({ t: "tool_unknown", at: now(), callId: c.id, attempt, error: r.error });
    else yield* record({ t: "tool_rejected", at: now(), callId: c.id, attempt, error: r.error, retryable: r.retryable });
  }

  /** 过了这个时刻，之前派发的请求要么已经生效，要么永远不会生效。 */
  const horizonOf = (c: CallState, t: Tool) => (policy.horizon ? c.lastDispatchBy + settleOf(t) : 0);

  function* escalate(c: CallState, t: Tool, reason: string): Generator<Op, void, unknown> {
    yield* record({ t: "doubt_escalated", at: now(), callId: c.id, reason, decideAfter: horizonOf(c, t) });
  }

  function* resolveDoubt(c: CallState, t: Tool): Generator<Op, void, unknown> {
    if (policy.onDoubt === "give_up") {
      return yield* record({ t: "tool_failed", at: now(), callId: c.id, error: "结果未知，已放弃" });
    }
    const exhausted = c.attempts >= cfg.maxAttempts;
    if (policy.onDoubt === "retry") {
      if (exhausted) return yield* record({ t: "tool_failed", at: now(), callId: c.id, error: "重试次数用尽" });
      yield backoff(c.attempts);
      return yield* dispatch(c);
    }
    switch (t.contract.kind) {
      case "read":
        if (exhausted) return yield* record({ t: "tool_failed", at: now(), callId: c.id, error: `读取多次失败：${c.lastError ?? "进程中断"}` });
        yield backoff(c.attempts);
        return yield* dispatch(c);
      case "idempotent": {
        if (exhausted) return yield* escalate(c, t, "重试次数用尽，仍不知道是否生效");
        yield backoff(c.attempts);
        // 重试最迟在 now + lease + settle 到达；那时服务端必须仍记得这个键。
        const lands = now() + cfg.leaseMs + t.contract.settleMs;
        if (policy.keyTtl && lands >= c.firstIntentAt + t.contract.keyTtlMs) {
          return yield* escalate(c, t, "幂等键可能已过期，重试可能重复生效");
        }
        return yield* dispatch(c);
      }
      case "verifiable": {
        for (let failures = 0; failures < cfg.maxAttempts;) {
          const startedAt = now();
          const p = (yield { op: "probe", runId, epoch, tool: c.tool, args: c.args, key: c.key ?? `${runId}/${c.id}` }) as ProbeOutcome;
          if (!p.ok) { failures++; yield backoff(failures); continue; }
          if (p.value.found) {
            return yield* record({ t: "tool_completed", at: now(), callId: c.id, result: p.value.result, via: "probe" });
          }
          // “查到了”随时可信；“没查到”只有在在途请求必然落定后才可信。
          const horizon = horizonOf(c, t);
          if (startedAt > horizon) return yield* record({ t: "tool_absent", at: now(), callId: c.id });
          yield { op: "sleep", runId, epoch, ms: horizon - now() + 1 };
        }
        return yield* escalate(c, t, "多次查询失败，无法确认是否生效");
      }
      case "opaque":
        return yield* escalate(c, t, "该工具既不去重也无法查询");
    }
  }

  function* advance(c: CallState): Generator<Op, void, unknown> {
    const t = cfg.tools.get(c.tool);
    const invalid = t ? validateArgs(t.parameters, c.args) : `没有名为 ${c.tool} 的工具`;
    if (!t || invalid) return yield* record({ t: "tool_failed", at: now(), callId: c.id, error: invalid ?? "未知工具" });
    if (c.phase === "in_doubt") return yield* resolveDoubt(c, t);
    if (c.phase === "new") {
      const reason = approvalReason(s, c, t);
      if (reason) return yield* record({ t: "approval_requested", at: now(), callId: c.id, reason });
      return yield* dispatch(c);
    }
    // ready：已批准，或上一次尝试确定没有生效。
    if (c.lastRejection && !c.lastRejection.retryable) {
      return yield* record({ t: "tool_failed", at: now(), callId: c.id, error: c.lastRejection.error });
    }
    if (c.attempts >= cfg.maxAttempts) {
      return yield* record({ t: "tool_failed", at: now(), callId: c.id, error: c.lastRejection?.error ?? "重试次数用尽" });
    }
    if (c.attempts > 0) yield backoff(c.attempts);
    yield* dispatch(c);
  }

  try {
    // 对照组专用。人工答复后的继续执行不算崩溃，否则“从头重跑”永远等不完批准。
    const resumed = last?.t === "approval_decided" || last?.t === "doubt_resolved";
    if (policy.resume === "scratch" && s.seq > 1 && s.status === "running" && !resumed) yield* record({ t: "run_restarted", at: now() });
    while (s.status === "running") {
      const open = s.calls.find((c) => c.phase !== "settled");
      const turn = s.turns.at(-1);
      if (open) yield* advance(open);
      else if (turn && turn.callIds.length === 0) yield* record({ t: "run_completed", at: now(), output: turn.text });
      else yield* callModel();
    }
    yield { op: "release", runId, epoch };
    return s.status;
  } catch (e) {
    if (e === FENCED) return "fenced";
    throw e;
  }
}

function approvalReason(s: RunState, c: CallState, t: Tool): string | null {
  if (t.needsApproval?.(c.args)) return "该操作需要人工批准";
  if (t.contract.kind === "read") return null;
  const sig = canonical(c.args);
  const twin = s.calls.find((o) => o !== c && o.tool === c.tool && o.outcome?.ok && canonical(o.args) === sig);
  return twin ? `模型重复发起了与 ${twin.id} 完全相同的操作` : null;
}

export type Decision = { kind: "approval"; approved: boolean } | { kind: "doubt"; verdict: Verdict };

/** 写入人工决定。先获取租约，因此与正在运行的 worker 互斥。 */
export function decide(store: Store, runId: string, callId: string, d: Decision, by: string, now: number): void {
  const lease = store.acquire(runId, `human:${by}`, now, now + 1000);
  if (!lease) throw new Error("该任务正在运行，稍后再试");
  const s = fold(store.load(runId));
  try {
    if (!s.calls.some((x) => x.id === callId)) throw new Error(`没有编号为 ${callId} 的调用`);
    const c = findCall(s, callId);
    let e: Event;
    if (d.kind === "approval") {
      if (c.phase !== "awaiting_approval") throw new Error("该调用不在等待批准");
      e = { t: "approval_decided", at: now, callId, approved: d.approved, by };
    } else {
      if (c.phase !== "escalated") throw new Error("该调用不在等待核实");
      // 人工看到“没生效”时，请求可能还在路上。
      if (d.verdict !== "happened" && now <= c.waitingFor!.decideAfter) {
        throw new Error(`请求可能仍在途中，${Math.ceil((c.waitingFor!.decideAfter - now) / 1000)} 秒后才能判定为未生效`);
      }
      e = { t: "doubt_resolved", at: now, callId, verdict: d.verdict, by };
    }
    store.append(runId, lease.epoch, s.seq, [e], now, now, true);
  } finally {
    store.release(runId, lease.epoch);
  }
}
