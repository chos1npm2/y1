// 所有来自模型和工具的内容都用 textContent 写入，不拼接 HTML。
const $ = (id) => document.getElementById(id);
const el = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  e.append(...kids);
  return e;
};
const STATUS = { running: "运行中", waiting: "等你处理", completed: "已完成", failed: "失败" };
const TAG = { running: "tag", waiting: "tag ask", completed: "tag", failed: "tag bad" };
let current = null;
let shown = "";

async function api(path, data) {
  const r = await fetch(path, data ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) } : {});
  const v = await r.json();
  if (!r.ok) throw new Error(v.error);
  return v;
}
const act = (fn) => async () => {
  $("error").textContent = "";
  try { await fn(); await refresh(); } catch (e) { $("error").textContent = e.message; }
};

function describe(e, calls) {
  const c = calls.get(e.callId);
  const name = c ? c.tool : "";
  const via = { reply: "收到响应", probe: "查询确认已生效", human: "人工确认" };
  switch (e.t) {
    case "run_started": return `任务开始：${e.input}`;
    case "model_requested": return "调用模型";
    case "model_responded": return `模型：${e.reply.text || "（无文本）"}${e.reply.calls.length ? ` 计划调用 ${e.reply.calls.map((x) => x.tool).join("、")}` : ""}`;
    case "approval_requested": return `${name} 等待批准：${e.reason}`;
    case "approval_decided": return `${name} ${e.approved ? "已批准" : "被拒绝"}`;
    case "tool_intent": return `${name} 第 ${e.attempt} 次派发`;
    case "tool_unknown": return `${name} 结果未知：${e.error}`;
    case "tool_rejected": return `${name} 被拒绝：${e.error}`;
    case "tool_absent": return `${name} 已确认未生效`;
    case "tool_completed": return `${name} 完成（${via[e.via]}）`;
    case "tool_failed": return `${name} 失败：${e.error}`;
    case "doubt_escalated": return `${name} 需要人工核实：${e.reason}`;
    case "doubt_resolved": return `${name} 人工核实：${{ happened: "已生效", retry: "未生效，重试", skip: "未生效，放弃" }[e.verdict]}`;
    case "run_completed": return `任务完成：${e.output}`;
    case "run_failed": return `任务失败：${e.error}`;
    default: return e.t;
  }
}

function decisionBox(d) {
  const c = d.state.calls.find((x) => x.waitingFor);
  if (!c) return [];
  const send = (label, data, disabled) => {
    const b = el("button", { type: "button" }, label);
    b.disabled = disabled;
    b.onclick = act(() => api(`/api/runs/${encodeURIComponent(d.id)}/decide`, { callId: c.id, ...data }));
    return b;
  };
  const left = Math.max(0, Math.ceil((c.waitingFor.decideAfter - d.now) / 1000));
  const code = el("code", {}, `${c.tool} ${JSON.stringify(c.args)}`);
  if (c.phase === "awaiting_approval") {
    return [el("div", { class: "need" }, el("h2", {}, "是否允许执行这个操作？"), el("p", {}, code), el("p", {}, c.waitingFor.reason),
      el("div", { class: "bar" }, send("批准", { approved: true }), send("拒绝", { approved: false })))];
  }
  return [el("div", { class: "need" }, el("h2", {}, "请核实这个操作是否已经生效"), el("p", {}, code),
    el("p", {}, `${c.waitingFor.reason}。${left ? `请求可能还在途中，${left} 秒后才能判定为未生效。` : "请求已不可能仍在途中。"}`),
    el("div", { class: "bar" }, send("已生效", { verdict: "happened" }), send("未生效，重试", { verdict: "retry" }, left > 0), send("未生效，放弃", { verdict: "skip" }, left > 0)))];
}

async function refresh() {
  const runs = await api("/api/runs");
  current ??= runs[0]?.id ?? null;
  const d = current ? await api(`/api/runs/${encodeURIComponent(current)}`) : null;
  const left = d?.state.calls.find((x) => x.waitingFor)?.waitingFor.decideAfter - d?.now;
  const sig = JSON.stringify([runs, current, left > 0 ? Math.ceil(left / 1000) : 0]);
  if (sig === shown) return;
  shown = sig;
  $("runs").replaceChildren(...(runs.length ? runs.map((r) => {
    const b = el("button", { type: "button", "aria-current": String(r.id === current) },
      el("span", {}, new Date(r.createdAt).toLocaleTimeString("zh-CN")), el("span", { class: TAG[r.status] }, STATUS[r.status]));
    b.onclick = act(() => { current = r.id; });
    return b;
  }) : [el("p", { class: "soft" }, "还没有任务，从上面开始一个。")]));
  if (!d) { $("detail").replaceChildren(el("p", { class: "soft" }, "开始任务后，这里显示每一步的记录。")); return; }
  const calls = new Map(d.state.calls.map((c) => [c.id, c]));
  const t0 = d.events[0].at;
  $("detail").replaceChildren(...decisionBox(d), el("h2", {}, "事件日志"),
    el("ol", { class: "log" }, ...d.events.map((e, i) => el("li", /unknown|escalated|rejected|failed/.test(e.t) ? { class: "hit" } : {},
      el("span", { class: "t" }, `${((e.at - t0) / 1000).toFixed(2)} 秒`), el("span", { class: "t" }, String(i + 1)), el("span", {}, describe(e, calls))))),
    el("p", { class: "soft", style: "margin-top:14px" }, `已用 ${d.state.tokens} tokens，任务编号 ${d.id}`));
}

const info = await api("/api/info");
$("info").textContent = `模型：${info.model}。每一步都先写入日志再执行，进程随时可以重启。`;
$("input").value = info.defaultInput;
$("chaosbox").hidden = !info.demo;
if (!info.demo) $("chaosbox").style.display = "none";
$("start").onclick = act(async () => { current = (await api("/api/runs", { input: $("input").value, chaos: $("chaos").checked })).id; });
await refresh();
setInterval(() => refresh().catch(() => { $("error").textContent = "与服务器的连接已断开，正在重试。"; }), 700);
