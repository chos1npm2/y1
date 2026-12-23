import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Decision } from "./engine.ts";
import type { Runtime } from "./runtime.ts";
import { fold } from "./state.ts";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8" };
const CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

class HttpError extends Error {
  readonly code: number;
  constructor(code: number, message: string) { super(message); this.code = code; }
}

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  let s = "";
  for await (const c of req) {
    s += c;
    if (s.length > 100_000) throw new HttpError(413, "请求过大");
  }
  let v: unknown;
  try { v = JSON.parse(s); } catch { throw new HttpError(400, "请求不是合法的 JSON"); }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new HttpError(400, "请求必须是 JSON 对象");
  return v as Record<string, unknown>;
}

function parseDecision(b: Record<string, unknown>): Decision {
  if (typeof b["approved"] === "boolean") return { kind: "approval", approved: b["approved"] };
  const v = b["verdict"];
  if (v === "happened" || v === "retry" || v === "skip") return { kind: "doubt", verdict: v };
  throw new HttpError(400, "缺少 approved 或 verdict");
}

export interface ConsoleOptions { port: number; info: { model: string; demo: boolean; defaultInput: string }; onStart?: (chaos: boolean) => void }

/**
 * 本机控制台。没有登录机制，所以只监听 127.0.0.1，并且：
 * 校验 Host（防 DNS 重绑定），写操作要求 JSON 且同源（防其他网页替用户点“批准”）。
 */
export async function startConsole(rt: Runtime, o: ConsoleOptions): Promise<{ url: string; server: Server }> {
  let origin = "";
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const self = `http://${req.headers.host}`;
    if (self !== origin && self !== origin.replace("127.0.0.1", "localhost")) throw new HttpError(403, "不允许的 Host");
    const path = new URL(req.url ?? "/", origin).pathname;
    const json = (v: unknown) => { res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(v)); };
    const [, api, runs, id, action] = path.split("/").map(decodeURIComponent);

    if (req.method === "POST") {
      if (req.headers.origin !== self || !req.headers["content-type"]?.startsWith("application/json")) throw new HttpError(403, "只接受同源 JSON 请求");
      const b = await body(req);
      if (path === "/api/runs") {
        if (typeof b["input"] !== "string" || !b["input"].trim()) throw new HttpError(400, "请填写任务内容");
        o.onStart?.(b["chaos"] === true);
        return json({ id: rt.start(b["input"]) });
      }
      if (api === "api" && runs === "runs" && id && action === "decide") {
        if (typeof b["callId"] !== "string") throw new HttpError(400, "缺少 callId");
        const d = parseDecision(b);
        try { rt.decide(id, b["callId"], d, "console"); } catch (e) { throw new HttpError(409, (e as Error).message); }
        return json({ ok: true });
      }
      throw new HttpError(404, "没有这个接口");
    }
    if (req.method !== "GET") throw new HttpError(405, "不支持的方法");
    if (path === "/api/info") return json(o.info);
    if (path === "/api/runs") return json(rt.store.list());
    if (api === "api" && runs === "runs" && id && !action) {
      let events;
      try { events = rt.store.load(id); } catch { throw new HttpError(404, "任务不存在"); }
      return json({ id, events, state: fold(events), now: Date.now() });
    }

    const file = path === "/" ? "web/console.html" : path === "/style.css" || path === "/console.js" ? `web${path}`
      : path === "/lab/" ? "docs/lab/index.html" : path.startsWith("/lab/") ? `docs${decodeURIComponent(path)}` : null;
    if (path === "/lab") { res.writeHead(302, { location: "/lab/" }).end(); return; }
    const full = file && resolve(join(ROOT, file));
    if (!full || !(full.startsWith(join(ROOT, "web") + sep) || full.startsWith(join(ROOT, "docs", "lab") + sep))) throw new HttpError(404, "页面不存在");
    const data = await readFile(full).catch(() => { throw new HttpError(404, "页面不存在"); });
    res.writeHead(200, { "content-type": TYPES[extname(full)] ?? "application/octet-stream", "content-security-policy": CSP, "x-content-type-options": "nosniff", "cache-control": "no-cache" }).end(data);
  };
  const server = createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      const code = e instanceof HttpError ? e.code : e instanceof URIError ? 400 : 500;
      if (code === 500) console.error(e);
      if (!res.headersSent) res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: code === 500 ? "服务器内部错误" : (e as Error).message }));
    });
  });
  await new Promise<void>((r, reject) => { server.once("error", reject); server.listen(o.port, "127.0.0.1", r); });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url: origin, server };
}
