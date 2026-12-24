import type { Args, Contract, Message, ModelReply, Tool } from "../types.ts";
import type { Workload } from "./sim.ts";

const DAY = 86_400_000;
const never = async (): Promise<never> => { throw new Error("模拟器中的工具由 World 执行"); };
const tool = (name: string, contract: Contract, needsApproval?: Tool["needsApproval"]): Tool => ({
  name, description: name, parameters: { type: "object" }, contract, execute: never,
  ...(needsApproval ? { needsApproval } : {}),
});
const say = (text: string, ...calls: [string, Args][]): ModelReply => ({
  text, calls: calls.map(([tool, args]) => ({ tool, args })), usage: { input: 100, output: 20 },
});
/** 脚本模型：按已完成的轮数决定下一步，是对话记录的纯函数。 */
const script = (...steps: ModelReply[]) => (m: Message[]): ModelReply =>
  steps[Math.min(m.filter((x) => x.role === "assistant").length, steps.length - 1)]!;

export const refund: Workload = {
  name: "refund", title: "售后退款",
  input: "订单 A17 收到破损商品，请退款、补发并通知客户",
  tools: [
    tool("get_order", { kind: "read" }),
    tool("refund", { kind: "idempotent", keyTtlMs: DAY, settleMs: 60_000 }, () => true),
    tool("create_shipment", { kind: "verifiable", settleMs: 60_000 }),
    tool("send_sms", { kind: "opaque", settleMs: 60_000 }),
  ],
  model: script(
    say("先查订单。", ["get_order", { id: "A17" }]),
    say("确认破损，退款。", ["refund", { order: "A17", cents: 12900 }]),
    say("补发并通知。", ["create_shipment", { order: "A17" }], ["send_sms", { to: "customer", text: "已退款并补发" }]),
    say("已退款、补发并通知客户。"),
  ),
};

export const deploy: Workload = {
  name: "deploy", title: "发布上线",
  input: "把 api 服务发布到 v42",
  tools: [
    tool("read_ci", { kind: "read" }),
    tool("create_release", { kind: "verifiable", settleMs: 60_000 }),
    tool("scale_up", { kind: "idempotent", keyTtlMs: DAY, settleMs: 60_000 }),
  ],
  model: script(
    say("检查 CI。", ["read_ci", { sha: "9f3c" }]),
    say("创建发布。", ["create_release", { tag: "v42" }]),
    say("扩容。", ["scale_up", { service: "api", by: 2 }]),
    say("v42 已发布。"),
  ),
};

const concurrent = (t: Tool): Tool => ({ ...t, concurrent: true });

/** 同一轮内既有并行读，也有三种契约的并行写。 */
export const incident: Workload = {
  name: "incident", title: "故障处置（并行）",
  input: "支付服务报错率升高，请排查并处置",
  tools: [
    tool("read_metrics", { kind: "read" }),
    tool("read_logs", { kind: "read" }),
    concurrent(tool("restart", { kind: "idempotent", keyTtlMs: DAY, settleMs: 60_000 })),
    concurrent(tool("open_ticket", { kind: "verifiable", settleMs: 60_000 })),
    concurrent(tool("page_oncall", { kind: "opaque", settleMs: 60_000 })),
  ],
  model: script(
    say("同时查看指标和日志。", ["read_metrics", { service: "pay" }], ["read_logs", { service: "pay" }]),
    say("重启、建工单并通知值班。", ["restart", { service: "pay" }], ["open_ticket", { title: "支付报错" }], ["page_oncall", { team: "pay" }]),
    say("已重启服务、创建工单并通知值班。"),
  ),
};

export const WORKLOADS: Workload[] = [refund, deploy, incident];

/**
 * 随机任务：工具数量、契约、是否并行、是否需要批准、每轮调用都由种子决定。
 * 模型也会犯错：偶尔重复发起同一个写操作；看到失败后偶尔换一次调用重试。
 */
export function randomWorkload(seed: number, random: (seed: number) => () => number): Workload {
  const r = random(seed);
  const pick = <T>(xs: T[]): T => xs[Math.floor(r() * xs.length)]!;
  const tools = Array.from({ length: 2 + Math.floor(r() * 4) }, (_, i): Tool => {
    const settleMs = pick([5_000, 60_000]);
    const contract = pick<Contract>([
      { kind: "read" }, { kind: "idempotent", settleMs, keyTtlMs: pick([120_000, DAY]) }, { kind: "verifiable", settleMs }, { kind: "opaque", settleMs },
    ]);
    const t = tool(`${contract.kind}_${i}`, contract, r() < 0.2 ? () => true : undefined);
    return r() < 0.6 ? concurrent(t) : t;
  });
  const writes: [string, Args][] = [];
  let n = 0;
  const plan = Array.from({ length: 1 + Math.floor(r() * 4) }, (_, turn) => say(`第 ${turn + 1} 步`,
    ...Array.from({ length: 1 + Math.floor(r() * 3) }, (): [string, Args] => {
      if (writes.length && r() < 0.12) return pick(writes);
      const call: [string, Args] = [pick(tools).name, { n: n++ }];
      if (!call[0].startsWith("read")) writes.push(call);
      return call;
    })));
  plan.push(say("完成"));
  const retries = r() < 0.5;
  const RETRY = "重试失败的操作";
  return {
    name: `random-${seed}`, title: `随机任务 ${seed}`, input: "随机任务", tools,
    model: (m) => {
      const said = m.filter((x) => x.role === "assistant");
      const last = said.at(-1);
      if (retries && last && last.content !== RETRY) {
        const failed = m.slice(m.lastIndexOf(last) + 1).flatMap((x) => (x.role === "tool" && !x.ok ? [last.calls.find((c) => c.id === x.callId)!] : []));
        if (failed.length) return say(RETRY, ...failed.map((c): [string, Args] => [c.tool, c.args]));
      }
      return plan[Math.min(said.filter((x) => x.content !== RETRY).length, plan.length - 1)]!;
    },
  };
}
