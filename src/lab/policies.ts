import { SAFE } from "../engine.ts";
import type { Policy } from "../engine.ts";

export interface NamedPolicy { id: string; title: string; note: string; policy: Policy }

/** 对照组：常见的几种做法。fencing 等机制保持开启，只比较“结果未知时怎么办”。 */
export const BASELINES: NamedPolicy[] = [
  { id: "restart", title: "从头重跑", note: "崩溃后重新执行整个任务",
    policy: { ...SAFE, resume: "scratch", onDoubt: "retry", logIntent: false, stableKey: false } },
  { id: "checkpoint", title: "检查点 + 重试", note: "保存已完成步骤，结果未知就重试",
    policy: { ...SAFE, onDoubt: "retry", logIntent: false, stableKey: false } },
  { id: "keys", title: "检查点 + 幂等键", note: "同上，但所有重试使用同一个键",
    policy: { ...SAFE, onDoubt: "retry", logIntent: false } },
  { id: "at_most_once", title: "最多一次", note: "结果未知就当作失败",
    policy: { ...SAFE, onDoubt: "give_up" } },
  { id: "ratchet", title: "Ratchet", note: "按副作用契约恢复，无法判断时问人", policy: SAFE },
];

/** 消融：每次只拆掉一项机制，检查实验室能否发现。 */
export const ABLATIONS: NamedPolicy[] = [
  { id: "no_intent", title: "不记录意图", note: "先调用工具，成功后才写日志", policy: { ...SAFE, logIntent: false } },
  { id: "fresh_key", title: "每次重试换新键", note: "在派发时才生成幂等键", policy: { ...SAFE, stableKey: false } },
  { id: "no_fencing", title: "不校验 epoch", note: "租约过期的旧进程仍能写日志", policy: { ...SAFE, fencing: false } },
  { id: "no_deadline", title: "无派发期限", note: "旧进程醒来后仍会发出请求", policy: { ...SAFE, dispatchDeadline: false } },
  { id: "no_horizon", title: "立即相信“没查到”", note: "忽略仍在途中的请求", policy: { ...SAFE, horizon: false } },
  { id: "forget_doubt", title: "失败即清空疑问", note: "第 2 次被拒就认定第 1 次也没生效", policy: { ...SAFE, keepDoubt: false } },
  { id: "no_key_ttl", title: "忽略键过期", note: "停机很久后仍用旧键重试", policy: { ...SAFE, keyTtl: false } },
];
