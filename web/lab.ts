import { explore, extensions, someSpans } from "../src/lab/explore.ts";
import type { Summary } from "../src/lab/explore.ts";
import { ABLATIONS, BASELINES } from "../src/lab/policies.ts";
import type { NamedPolicy } from "../src/lab/policies.ts";
import { simulate } from "../src/lab/sim.ts";
import type { Fault, FaultKind, Outcome, TraceStep } from "../src/lab/sim.ts";
import { WORKLOADS } from "../src/lab/workloads.ts";

const KINDS: [FaultKind, string][] = [
  ["crash", "进程崩溃"], ["crash_long", "崩溃并停机 25 小时"], ["crash_late", "崩溃，请求稍后生效"], ["stall", "进程假死后醒来"],
  ["lost_reply", "已生效，响应丢失"], ["late", "超时，请求稍后生效"], ["dropped", "请求丢失"], ["throttled", "被限流（429）"],
  ["model_error", "模型接口报错"], ["probe_error", "查询接口报错"], ["reorder", "后发的请求先返回"],
];
const kindName = new Map(KINDS);
const OPS: Record<string, string> = {
  acquire: "获取租约", load: "读取日志", append: "写日志", release: "释放租约", sleep: "等待", model: "调用模型", tool: "调用工具", probe: "查询是否生效", start: "发出请求", join: "等待任一结果",
};
const $ = (id: string) => document.getElementById(id)!;
function el(tag: string, attrs: Record<string, string> = {}, ...kids: (Node | string)[]): HTMLElement {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  e.append(...kids);
  return e;
}

let workload = WORKLOADS[0]!;
let chosen: NamedPolicy = BASELINES[1]!;
let faults: Fault[] = [];
const summaries = new Map<string, Summary>();

const verdictOf = (o: Outcome) => (o.violations.length ? "bad" : o.escalations ? "ask" : "ok");
const rank = { ok: 0, ask: 1, bad: 2 };

function renderPolicies(): void {
  const box = $("policies");
  box.replaceChildren();
  const group = (title: string, list: NamedPolicy[]) => {
    box.append(el("h3", {}, title));
    for (const p of list) {
      const k = `${workload.name}/${p.id}`;
      const s = summaries.get(k) ?? explore(workload, p.policy, 1);
      summaries.set(k, s);
      const b = el("button", { type: "button", "aria-pressed": String(p.id === chosen.id) },
        el("strong", {}, p.title), el("span", {}, s.bad ? `${(100 * s.bad / s.schedules).toFixed(1)}% 出错` : list === ABLATIONS ? "需两个故障" : "0 出错"),
        el("small", {}, p.note));
      b.onclick = () => { chosen = p; faults = []; render(); };
      box.append(b);
    }
  };
  group("恢复策略（穷举单个故障）", BASELINES);
  group("从 Ratchet 中拆掉一项机制", ABLATIONS);
}

/** 时间轴画成棘齿：每个操作一齿，调用工具的齿更高。 */
function teeth(trace: TraceStep[], from: number): SVGSVGElement {
  const NS = "http://www.w3.org/2000/svg";
  const W = 22;
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("class", "teeth");
  svg.setAttribute("width", String(trace.length * W));
  svg.setAttribute("height", "94");
  svg.setAttribute("aria-hidden", "true");
  /** 三行标签各自已占用到的横坐标。 */
  const used = [-1, -1, -1];
  for (const [i, s] of trace.entries()) {
    const big = s.op === "tool" || s.op === "start";
    const x = i * W;
    const p = document.createElementNS(NS, "path");
    p.setAttribute("d", `M${x} 94 L${x + W - 3} ${big ? 64 : 80} L${x + W - 3} 94 Z`);
    p.setAttribute("class", `${big ? "tool" : ""}${s.i < from ? " gone" : ""}`);
    svg.append(p);
    if (!big) continue;
    const name = s.detail().split("(")[0]!;
    const width = name.length * 7;
    const left = Math.max(0, Math.min(x + W - 3 - width / 2, trace.length * W - width));
    const row = used.findIndex((end) => left > end);
    if (row < 0) continue; // 都放不下时省略，格子的说明里仍有名称
    used[row] = left + width;
    const t = document.createElementNS(NS, "text");
    t.setAttribute("x", String(left));
    t.setAttribute("y", String(54 - 20 * row));
    t.textContent = name;
    svg.append(t);
  }
  return svg;
}

function renderMap(): void {
  const { trace } = simulate(workload, chosen.policy, faults);
  const from = faults.length ? faults.at(-1)!.at + 1 : 0;
  const cells = new Map<string, { fault: Fault; outcome: Outcome }>();
  for (const f of extensions(trace, from, someSpans)) {
    const outcome = simulate(workload, chosen.policy, [...faults, f]);
    const k = `${f.kind}/${f.at}`;
    const old = cells.get(k);
    // 假死有多种时长，格子显示其中最坏的一种。
    if (!old || rank[verdictOf(outcome)] > rank[verdictOf(old.outcome)]) cells.set(k, { fault: f, outcome });
  }
  const table = el("table", { class: "map" });
  const head = el("tr", {}, el("th", {}), el("td", { colspan: String(trace.length) }));
  head.lastElementChild!.append(teeth(trace, from));
  table.append(head);
  for (const [kind, name] of KINDS) {
    const row = el("tr", {}, el("th", { scope: "row" }, name));
    let any = false;
    for (const s of trace) {
      const hit = cells.get(`${kind}/${s.i}`);
      const td = el("td");
      if (hit) {
        any = true;
        const v = verdictOf(hit.outcome);
        const label = `第 ${s.i + 1} 步“${OPS[s.op]} ${s.detail()}”时${name}：${hit.outcome.violations[0]?.detail ?? (v === "ask" ? "需要人工核实" : "结果正确")}`;
        const b = el("button", { class: `cell ${v}`, type: "button", "aria-label": label }, v === "bad" ? "×" : v === "ask" ? "?" : "");
        b.onmouseenter = b.onfocus = () => { $("tip").textContent = label; };
        b.onclick = () => { faults = [...faults, hit.fault]; render(); $("verdict").scrollIntoView({ block: "nearest" }); };
        td.append(b);
      }
      row.append(td);
    }
    if (any) table.append(row);
  }
  $("map").replaceChildren(table);
  $("maptitle").textContent = faults.length ? `再加一个故障（共 ${cells.size} 个位置）` : `故障地图（共 ${cells.size} 个位置）`;
  $("tip").textContent = "指向或选中一个格子，查看那一刻会发生什么。";
}

function renderChosen(): void {
  const box = $("chosen");
  box.replaceChildren();
  if (!faults.length) { box.append(el("span", { class: "soft" }, "还没有注入故障。每一列是执行中的一步，每一行是一种故障。")); return; }
  for (const f of faults) box.append(el("span", { class: "tag" }, `第 ${f.at + 1} 步：${kindName.get(f.kind)}`));
  const undo = el("button", { type: "button" }, "撤销上一个");
  undo.onclick = () => { faults = faults.slice(0, -1); render(); };
  const clear = el("button", { type: "button" }, "全部清除");
  clear.onclick = () => { faults = []; render(); };
  box.append(undo, clear);
}

function renderOutcome(): void {
  const o = simulate(workload, chosen.policy, faults);
  const v = verdictOf(o);
  $("verdict").textContent = v === "bad" ? o.violations.map((x) => x.detail.replace(/\{.*?\}/, "")).join("；")
    : v === "ask" ? "没有重复，也没有遗漏。Agent 无法自行判断，请人核实了一次。"
    : faults.length ? "没有重复，也没有遗漏。" : "没有故障时，任务正常完成。";
  $("why").textContent = `${chosen.title}：${chosen.note}。共 ${o.ops} 步，调用模型 ${o.modelCalls} 次，经过 ${duration(o.virtualMs)}。`;
  const count = new Map(workload.tools.filter((t) => t.contract.kind !== "read").map((t) => [t.name, 0]));
  for (const c of o.commits) count.set(c.tool, (count.get(c.tool) ?? 0) + 1);
  $("ledger").replaceChildren(...[...count].map(([tool, n]) =>
    el("tr", {}, el("td", {}, tool), el("td", {}, n === 1 ? "1 次" : el("span", { class: "tag bad" }, `${n} 次`)))));
  const t0 = o.trace[0]!.at;
  $("log").replaceChildren(...o.trace.map((s) => el("li", s.fault ? { class: "hit" } : {},
    el("span", { class: "t" }, duration(s.at - t0)), el("span", {}, s.actor),
    el("span", {}, `${OPS[s.op]} ${s.detail()}`, ...(s.fault ? [el("strong", {}, `  ${kindName.get(s.fault)}`)] : [])))));
}

function duration(ms: number): string {
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} 秒`;
  if (ms < 3_600_000) return `${(ms / 60_000).toFixed(1)} 分`;
  return `${(ms / 3_600_000).toFixed(1)} 小时`;
}

function render(): void {
  renderPolicies();
  renderChosen();
  renderMap();
  renderOutcome();
}

const select = $("workload") as HTMLSelectElement;
for (const w of WORKLOADS) select.append(el("option", { value: w.name }, w.title));
select.onchange = () => { workload = WORKLOADS.find((w) => w.name === select.value)!; faults = []; render(); };
render();
