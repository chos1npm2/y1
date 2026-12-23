


const DAY = 86_400_000;
const never = async ()                 => { throw new Error("模拟器中的工具由 World 执行"); };
const tool = (name        , contract          , needsApproval                        )       => ({
  name, description: name, parameters: { type: "object" }, contract, execute: never,
  ...(needsApproval ? { needsApproval } : {}),
});
const say = (text        , ...calls                  )             => ({
  text, calls: calls.map(([tool, args]) => ({ tool, args })), usage: { input: 100, output: 20 },
});
/** 脚本模型：按已完成的轮数决定下一步，是对话记录的纯函数。 */
const script = (...steps              ) => (m           )             =>
  steps[Math.min(m.filter((x) => x.role === "assistant").length, steps.length - 1)] ;

export const refund           = {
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

export const deploy           = {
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

export const WORKLOADS             = [refund, deploy];
