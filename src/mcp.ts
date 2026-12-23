import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { ToolRejected } from "./types.ts";
import type { Args, Contract, Json, Tool } from "./types.ts";

interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema: Args;
  annotations?: { readOnlyHint?: boolean; idempotentHint?: boolean };
}
interface Pending { resolve: (v: Json) => void; reject: (e: Error) => void }
interface Reply { id?: number; method?: string; result?: Json; error?: { code: number; message: string } }

export interface McpOptions {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  /** 为具体工具声明契约。没有声明的一律按 opaque 处理：宁可多问人，不可重复执行。 */
  contracts?: Record<string, Contract>;
  /** 注解由服务端自报，规范要求视为不可信；只有信任该服务端时才开启。 */
  trustAnnotations?: boolean;
  timeoutMs?: number;
}

/** 最小的 MCP stdio 客户端：initialize、tools/list、tools/call。 */
export class McpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, Pending>();
  private readonly opts: McpOptions;
  private nextId = 1;
  private closed = false;

  private constructor(o: McpOptions) {
    this.opts = o;
    this.child = spawn(o.command, o.args ?? [], { env: { ...process.env, ...o.env }, stdio: "pipe", windowsHide: true });
    this.child.stderr.resume();
    this.child.stdin.on("error", () => {});
    createInterface({ input: this.child.stdout }).on("line", (l) => this.onLine(l));
    const down = (why: string) => {
      this.closed = true;
      for (const p of this.pending.values()) p.reject(new Error(why));
      this.pending.clear();
    };
    this.child.on("error", (e) => down(`MCP 服务端启动失败：${e.message}`));
    this.child.on("exit", (code) => down(`MCP 服务端已退出（${code}）`));
  }

  static async connect(o: McpOptions): Promise<McpClient> {
    const c = new McpClient(o);
    try {
      await c.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "ratchet", version: "0.1.0" } });
      c.send({ jsonrpc: "2.0", method: "notifications/initialized" });
      return c;
    } catch (e) {
      c.close();
      throw e;
    }
  }

  private send(m: Args): void { this.child.stdin.write(`${JSON.stringify(m)}\n`); }

  private onLine(line: string): void {
    let m: Reply;
    try { m = JSON.parse(line) as Reply; } catch { return; }
    if (m.method !== undefined) {
      // 本客户端没有声明任何能力，对服务端发来的请求一律答复“不支持”。
      if (m.id !== undefined) this.send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } });
      return;
    }
    const p = m.id === undefined ? undefined : this.pending.get(m.id);
    if (!p) return;
    this.pending.delete(m.id!);
    if (!m.error) return p.resolve(m.result ?? null);
    // 这几个错误码表示请求没有被执行；其他错误不能排除已产生副作用。
    const clean = [-32700, -32600, -32601, -32602].includes(m.error.code);
    p.reject(clean ? new ToolRejected(m.error.message) : new Error(m.error.message));
  }

  request(method: string, params: Args, signal?: AbortSignal): Promise<Json> {
    if (this.closed) return Promise.reject(new ToolRejected("MCP 服务端未连接", true));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      signal?.addEventListener("abort", () => {
        if (!this.pending.delete(id)) return;
        this.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } });
        reject(new Error("已取消"));
      }, { once: true });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  async tools(): Promise<Tool[]> {
    const infos: McpToolInfo[] = [];
    let cursor: string | undefined;
    do {
      const r = await this.request("tools/list", cursor ? { cursor } : {}) as unknown as { tools: McpToolInfo[]; nextCursor?: string };
      infos.push(...r.tools);
      cursor = r.nextCursor;
    } while (cursor);
    return infos.map((i) => this.wrap(i));
  }

  private contractOf(i: McpToolInfo, timeoutMs: number): Contract {
    const declared = this.opts.contracts?.[i.name];
    if (declared) return declared;
    const settleMs = timeoutMs * 2;
    if (this.opts.trustAnnotations && i.annotations?.readOnlyHint) return { kind: "read" };
    // idempotentHint 的含义是“相同参数重复调用没有额外效果”，与键无关，因此永不过期。
    if (this.opts.trustAnnotations && i.annotations?.idempotentHint) return { kind: "idempotent", settleMs, keyTtlMs: Number.MAX_SAFE_INTEGER / 2 };
    return { kind: "opaque", settleMs };
  }

  private wrap(i: McpToolInfo): Tool {
    const timeoutMs = this.opts.timeoutMs ?? 30_000;
    const contract = this.contractOf(i, timeoutMs);
    if (contract.kind === "verifiable") throw new Error(`${i.name}：MCP 工具没有 probe，不能声明为 verifiable`);
    return {
      name: i.name, description: i.description ?? "", parameters: i.inputSchema, contract, timeoutMs,
      execute: async (args, { key, signal }) => {
        const r = await this.request("tools/call", { name: i.name, arguments: args, _meta: { "ratchet/idempotency-key": key } }, signal) as Args;
        if (r["isError"]) {
          const text = JSON.stringify(r["content"] ?? "工具执行失败");
          // 有副作用的工具报错时可能已经执行了一半，不能当作“没有生效”。
          throw contract.kind === "read" ? new ToolRejected(text) : new Error(text);
        }
        return r["structuredContent"] ?? r["content"] ?? null;
      },
    };
  }

  close(): void { this.closed = true; this.child.kill(); }
}
