import { randomUUID } from "node:crypto";
import { decide, drive, SAFE } from "./engine.ts";
import type { Decision, DriveResult, EngineConfig } from "./engine.ts";
import { ToolRejected } from "./types.ts";
import type { Budget, Joined, Json, Model, ModelOutcome, Op, ProbeOutcome, Store, Tool, ToolOutcome } from "./types.ts";

export interface RuntimeOptions {
  store: Store;
  model: Model;
  tools: Tool[];
  leaseMs?: number;
  maxAttempts?: number;
  backoffMs?: number;
  modelTimeoutMs?: number;
  /** 每个操作执行前调用。用于观测，也用于在精确位置杀死进程的测试。 */
  onOp?: (op: Op) => void;
}

const DEFAULT_TIMEOUT = 30_000;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** 分段睡眠：setTimeout 超过 2^31-1 毫秒会立即触发。 */
async function sleep(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 2 ** 30) await new Promise((r) => setTimeout(r, Math.min(left, 2 ** 30)));
}

/** 超时后不再等待，即使对方忽略 signal。 */
async function withTimeout<T>(ms: number, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ac = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      fn(ac.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => { const e = new Error(`超过 ${ms} ms 未响应`); reject(e); ac.abort(e); }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export class Runtime {
  readonly store: Store;
  private readonly model: Model;
  private readonly toolList: Tool[];
  private readonly cfg: EngineConfig;
  private readonly modelTimeoutMs: number;
  private readonly onOp: ((op: Op) => void) | undefined;
  private readonly worker = `${process.pid}-${randomUUID().slice(0, 8)}`;

  constructor(o: RuntimeOptions) {
    this.store = o.store;
    this.model = o.model;
    this.toolList = o.tools;
    this.modelTimeoutMs = o.modelTimeoutMs ?? 120_000;
    this.onOp = o.onOp;
    this.cfg = {
      tools: new Map(), now: Date.now, policy: SAFE,
      leaseMs: o.leaseMs ?? 30_000, maxAttempts: o.maxAttempts ?? 5, backoffMs: o.backoffMs ?? 500,
    };
    for (const t of o.tools) {
      this.checkTool(t);
      this.cfg.tools.set(t.name, t);
    }
  }

  /** 契约自相矛盾时在启动阶段就报错，而不是等到恢复时才暴露。 */
  private checkTool(t: Tool): void {
    const fail = (why: string) => { throw new Error(`工具 ${t.name}：${why}`); };
    if (this.cfg.tools.has(t.name)) fail("名称重复");
    const c = t.contract;
    if (c.kind === "read") return;
    if (c.settleMs < (t.timeoutMs ?? DEFAULT_TIMEOUT)) fail("settleMs 不能小于 timeoutMs");
    if (c.kind === "verifiable" && !t.probe) fail("verifiable 工具必须提供 probe");
    if (c.kind === "idempotent" && c.keyTtlMs <= c.settleMs + this.cfg.leaseMs) fail("keyTtlMs 过短，任何重试都不安全");
  }

  start(input: string, budget: Budget = { maxTurns: 20, maxTokens: 200_000 }, id: string = randomUUID()): string {
    const now = Date.now();
    this.store.create(id, { t: "run_started", at: now, input, budget }, now);
    return id;
  }

  decide(runId: string, callId: string, d: Decision, by: string): void {
    decide(this.store, runId, callId, d, by, Date.now());
  }

  /** 推进一个任务，直到结束、等待人工，或租约被别人接管。 */
  async run(runId: string): Promise<DriveResult> {
    const gen = drive(this.cfg, runId, this.worker);
    const inFlight = new Map<string, Promise<Joined>>();
    let heartbeat: NodeJS.Timeout | undefined;
    try {
      let r = gen.next();
      while (!r.done) {
        const op = r.value;
        this.onOp?.(op);
        const value = await this.exec(op, inFlight);
        if (op.op === "acquire" && value) {
          const { epoch } = value as { epoch: number };
          heartbeat = setInterval(() => {
            // 续租失败不致命：租约到期后 epoch 校验会拦住本进程。
            try { this.store.renew(runId, epoch, Date.now() + this.cfg.leaseMs); } catch { /* 数据库繁忙 */ }
          }, this.cfg.leaseMs / 3);
        }
        r = gen.next(value);
      }
      return r.value;
    } finally {
      clearInterval(heartbeat);
    }
  }

  /** 持续领取可运行的任务，包括其他进程崩溃后留下的。 */
  async work(signal: AbortSignal, pollMs = 500, concurrency = 8): Promise<void> {
    const active = new Map<string, Promise<void>>();
    while (!signal.aborted) {
      for (const id of this.store.runnable(Date.now())) {
        if (active.size >= concurrency) break;
        if (active.has(id)) continue;
        active.set(id, this.run(id)
          .then(() => {}, (e: unknown) => console.error(`任务 ${id} 异常：`, e))
          .finally(() => active.delete(id)));
      }
      await sleep(pollMs);
    }
    await Promise.all(active.values());
  }

  private async exec(op: Op, inFlight: Map<string, Promise<Joined>>): Promise<unknown> {
    const { store } = this;
    switch (op.op) {
      case "acquire": return store.acquire(op.runId, op.worker, Date.now(), op.until);
      case "load": return store.load(op.runId);
      case "append": return store.append(op.runId, op.epoch, op.seq, op.events, op.until, Date.now(), op.fenced);
      case "release": return store.release(op.runId, op.epoch);
      case "sleep": return sleep(op.ms);
      case "model": return this.callModel(op);
      case "tool": return this.callTool(op);
      case "start":
        // callTool 从不抛异常，因此即使本进程随后被拦下，也不会留下未处理的拒绝。
        inFlight.set(op.callId, this.callTool(op).then((outcome) => ({ callId: op.callId, outcome })));
        return undefined;
      case "join": {
        const j = await Promise.race(inFlight.values());
        inFlight.delete(j.callId);
        return j;
      }
      case "probe": return this.callProbe(op);
    }
  }

  private async callModel(op: Op & { op: "model" }): Promise<ModelOutcome> {
    try {
      return { ok: true, reply: await withTimeout(this.modelTimeoutMs, (s) => this.model.complete(op.messages, this.toolList, s)) };
    } catch (e) {
      return { ok: false, error: message(e), retryable: !(e instanceof ToolRejected) || e.retryable };
    }
  }

  private async callTool(op: Op & { op: "tool" | "start" }): Promise<ToolOutcome> {
    const t = this.cfg.tools.get(op.tool)!;
    // 检查与发送之间没有 await；剩余的微小窗口由 settleMs 吸收。
    if (op.dispatchBy !== null && Date.now() > op.dispatchBy) return { kind: "rejected", error: "租约已过期，未派发", retryable: true };
    try {
      const result = await withTimeout(t.timeoutMs ?? DEFAULT_TIMEOUT, (signal) => t.execute(op.args, { key: op.key, signal }));
      return { kind: "ok", result: (result ?? null) as Json };
    } catch (e) {
      if (e instanceof ToolRejected) return { kind: "rejected", error: e.message, retryable: e.retryable };
      return { kind: "unknown", error: message(e) };
    }
  }

  private async callProbe(op: Op & { op: "probe" }): Promise<ProbeOutcome> {
    const t = this.cfg.tools.get(op.tool)!;
    try {
      return { ok: true, value: await withTimeout(t.timeoutMs ?? DEFAULT_TIMEOUT, (signal) => t.probe!(op.args, { key: op.key, signal })) };
    } catch (e) {
      return { ok: false, error: message(e) };
    }
  }
}
