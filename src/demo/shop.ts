import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { refund } from "../lab/workloads.ts";
import { ToolRejected } from "../types.ts";
import type { Args, Contract, Json, Model, ProbeResult, Tool, ToolContext } from "../types.ts";

export interface ShopCommit { at: number; path: string; key: string; body: Args }
export interface Shop {
  url: string;
  ledger: ShopCommit[];
  /** 这些路径的下一次写请求照常生效，但断开连接、不返回响应。 */
  loseReplies: (...paths: string[]) => void;
  close: () => Promise<void>;
}

async function readJson(req: IncomingMessage): Promise<Args> {
  let s = "";
  for await (const c of req) s += c;
  return JSON.parse(s || "{}") as Args;
}

/** 独立于 Agent 进程的“外部世界”。它的账本就是判断有没有重复执行的依据。 */
export async function startShop(latencyMs = 0): Promise<Shop> {
  const ledger: ShopCommit[] = [];
  const lose = new Set<string>();
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://shop");
    const key = req.headers["idempotency-key"];
    const reply = (code: number, v: Json) => { res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(v)); };
    if (req.method === "GET" && url.pathname === "/order") return reply(200, { id: url.searchParams.get("id"), status: "破损", cents: 12900 });
    if (req.method === "GET" && url.pathname === "/shipment") {
      return reply(200, { found: ledger.some((c) => c.path === "/shipment" && c.key === url.searchParams.get("ref")) });
    }
    if (req.method !== "POST" || typeof key !== "string") return reply(404, { error: "not found" });
    const body = await readJson(req);
    // 客户端断开后仍会继续执行，与真实服务一致。
    await delay(latencyMs);
    const duplicate = url.pathname === "/refund" && ledger.some((c) => c.path === "/refund" && c.key === key);
    if (!duplicate) ledger.push({ at: Date.now(), path: url.pathname, key, body });
    if (lose.delete(url.pathname)) { res.destroy(); return; }
    reply(200, { ok: true });
  };
  const server = createServer((req, res) => {
    handle(req, res).catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, ledger,
    loseReplies: (...paths) => { for (const p of paths) lose.add(p); },
    close: () => new Promise((r) => { server.close(() => r()); server.closeAllConnections(); }),
  };
}

export function shopTools(url: string, settleMs: number, timeoutMs: number): Tool[] {
  const check = (res: Response) => {
    if (res.status >= 400 && res.status < 500) throw new ToolRejected(`HTTP ${res.status}`, res.status === 429);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res;
  };
  const get = async (path: string, signal: AbortSignal) => await check(await fetch(url + path, { signal })).json() as Json;
  const post = (path: string) => async (body: Args, { key, signal }: ToolContext) =>
    await check(await fetch(url + path, {
      method: "POST", signal, body: JSON.stringify(body), headers: { "content-type": "application/json", "idempotency-key": key },
    })).json() as Json;
  const obj = (props: Args): Args => ({ type: "object", properties: props, required: Object.keys(props) });
  const str = { type: "string" };
  const base = { timeoutMs };
  const contract = (c: Contract) => c;
  return [
    { ...base, name: "get_order", description: "查询订单", parameters: obj({ id: str }), contract: contract({ kind: "read" }),
      execute: (a, { signal }) => get(`/order?id=${encodeURIComponent(String(a["id"]))}`, signal) },
    { ...base, name: "refund", description: "给订单退款，金额单位为分", parameters: obj({ order: str, cents: { type: "integer", minimum: 1 } }),
      contract: contract({ kind: "idempotent", keyTtlMs: 86_400_000, settleMs }), needsApproval: () => true, execute: post("/refund") },
    { ...base, name: "create_shipment", description: "为订单创建补发物流单", parameters: obj({ order: str }),
      contract: contract({ kind: "verifiable", settleMs }), execute: post("/shipment"),
      probe: async (_a, { key, signal }): Promise<ProbeResult> => {
        const r = await get(`/shipment?ref=${encodeURIComponent(key)}`, signal) as { found: boolean };
        return r.found ? { found: true, result: { ok: true } } : { found: false };
      } },
    { ...base, name: "send_sms", description: "给客户发送短信", parameters: obj({ to: str, text: str }),
      contract: contract({ kind: "opaque", settleMs }), execute: post("/sms") },
  ];
}

/** 不需要 API Key 的脚本模型，与实验室使用同一个剧本。 */
export const scriptedModel: Model = { name: "scripted", complete: async (m) => refund.model(m) };
export const demoInput = refund.input;
