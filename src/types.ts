/** 整个系统共享的数据类型。这里没有任何 IO。 */

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
export type Args = { [k: string]: Json };

/**
 * 副作用契约：工具作者对“结果未知时能做什么”的承诺。
 * 恢复策略完全由它决定，因此声明错了，安全性也就没有了。
 */
export type Contract =
  /** 没有副作用，可以随便重跑。 */
  | { kind: "read" }
  /** 服务端按幂等键去重，去重记录至少保留 keyTtlMs。 */
  | { kind: "idempotent"; keyTtlMs: number; settleMs: number }
  /** 不去重，但可以用键查询是否已生效。 */
  | { kind: "verifiable"; settleMs: number }
  /** 既不去重也查不到。结果未知时只能问人。 */
  | { kind: "opaque"; settleMs: number };
// settleMs：请求发出后，最迟多久一定已经生效，否则永远不会生效。

export interface ToolContext {
  key: string;
  signal: AbortSignal;
}
export type ProbeResult = { found: true; result: Json } | { found: false };

export interface Tool {
  name: string;
  description: string;
  /** JSON Schema，会原样交给模型。 */
  parameters: Args;
  contract: Contract;
  /** 返回 true 表示执行前需要人工批准。 */
  needsApproval?: (args: Args) => boolean;
  timeoutMs?: number;
  /** 能否与同一轮中相邻的调用同时执行。默认只有 read 可以；写操作必须由作者确认互不依赖。 */
  concurrent?: boolean;
  /** 抛出 ToolRejected 表示“确定没有生效”；其他任何异常都视为结果未知。 */
  execute: (args: Args, ctx: ToolContext) => Promise<Json>;
  /** verifiable 工具必须提供。 */
  probe?: (args: Args, ctx: ToolContext) => Promise<ProbeResult>;
}

/** 工具确定没有产生副作用时抛出，例如参数错误、限流。 */
export class ToolRejected extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable = false) {
    super(message);
    this.name = "ToolRejected";
    this.retryable = retryable;
  }
}

export interface ModelCall { tool: string; args: Args }
export interface ModelReply {
  text: string;
  calls: ModelCall[];
  usage: { input: number; output: number };
}
export type Message =
  | { role: "user"; content: string }
  | { role: "assistant"; content: string; calls: { id: string; tool: string; args: Args }[] }
  | { role: "tool"; callId: string; tool: string; ok: boolean; content: Json };

export interface Model {
  name: string;
  complete: (messages: Message[], tools: Tool[], signal: AbortSignal) => Promise<ModelReply>;
}

export interface Budget { maxTurns: number; maxTokens: number }

/** 事件日志是唯一的事实来源，其余状态都由它折叠得出。 */
export type Event =
  | { t: "run_started"; at: number; input: string; budget: Budget }
  | { t: "run_restarted"; at: number }
  | { t: "model_requested"; at: number; turn: number }
  | { t: "model_responded"; at: number; turn: number; reply: ModelReply }
  | { t: "approval_requested"; at: number; callId: string; reason: string }
  | { t: "approval_decided"; at: number; callId: string; approved: boolean; by: string }
  | { t: "tool_intent"; at: number; callId: string; attempt: number; key: string; dispatchBy: number }
  | { t: "tool_unknown"; at: number; callId: string; attempt: number; error: string }
  | { t: "tool_rejected"; at: number; callId: string; attempt: number; error: string; retryable: boolean }
  | { t: "tool_absent"; at: number; callId: string }
  | { t: "tool_completed"; at: number; callId: string; result: Json; via: "reply" | "probe" | "human" }
  | { t: "tool_failed"; at: number; callId: string; error: string }
  | { t: "doubt_escalated"; at: number; callId: string; reason: string; decideAfter: number }
  | { t: "doubt_resolved"; at: number; callId: string; verdict: Verdict; by: string }
  | { t: "run_completed"; at: number; output: string }
  | { t: "run_failed"; at: number; error: string };

/** happened：已生效；retry：没生效，重试；skip：没生效，放弃。 */
export type Verdict = "happened" | "retry" | "skip";

export type RunStatus = "running" | "waiting" | "completed" | "failed";

export interface Lease { epoch: number; until: number }

/** 内核向外界请求的操作。每个操作的前后都是一个可能的崩溃点。 */
export type Op =
  | { op: "acquire"; runId: string; worker: string; until: number }
  | { op: "load"; runId: string }
  | { op: "append"; runId: string; epoch: number; seq: number; events: Event[]; until: number; fenced: boolean }
  | { op: "release"; runId: string; epoch: number }
  | { op: "sleep"; runId: string; epoch: number; ms: number }
  | { op: "model"; runId: string; epoch: number; messages: Message[] }
  | { op: "tool"; runId: string; epoch: number; tool: string; args: Args; key: string; dispatchBy: number | null }
  /** 发出请求但不等待；结果由 join 取回。 */
  | { op: "start"; runId: string; epoch: number; callId: string; tool: string; args: Args; key: string; dispatchBy: number | null }
  /** 等待任意一个已发出的请求，先完成的先返回。 */
  | { op: "join"; runId: string; epoch: number }
  | { op: "probe"; runId: string; epoch: number; tool: string; args: Args; key: string };

export type ToolOutcome =
  | { kind: "ok"; result: Json }
  | { kind: "rejected"; error: string; retryable: boolean }
  | { kind: "unknown"; error: string };
export interface Joined { callId: string; outcome: ToolOutcome }
export type ModelOutcome = { ok: true; reply: ModelReply } | { ok: false; error: string; retryable: boolean };
export type ProbeOutcome = { ok: true; value: ProbeResult } | { ok: false; error: string };

export interface RunInfo { id: string; status: RunStatus; createdAt: number; updatedAt: number; events: number }

/** 存储接口。append 必须是原子的，且返回前已经持久化。 */
export interface Store {
  create(runId: string, first: Event, now: number): void;
  acquire(runId: string, worker: string, now: number, until: number): Lease | null;
  renew(runId: string, epoch: number, until: number): boolean;
  load(runId: string): Event[];
  /** fenced 为 false 时跳过 epoch 与 seq 检查，仅供实验室做消融。 */
  append(runId: string, epoch: number, seq: number, events: Event[], until: number, now: number, fenced: boolean): boolean;
  /** 只释放租约。任务状态由 append 与事件在同一事务内更新。 */
  release(runId: string, epoch: number): void;
  runnable(now: number): string[];
  list(): RunInfo[];
}
