/** 测试用的最小 MCP 服务端。 */
import { createInterface } from "node:readline";

const out = (m: unknown) => process.stdout.write(`${JSON.stringify(m)}\n`);
const tools = [
  { name: "echo", description: "回显", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
  { name: "set", description: "设置", inputSchema: { type: "object" }, annotations: { idempotentHint: true } },
  { name: "die", description: "执行中途退出", inputSchema: { type: "object" } },
];
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line) as { id?: number; method: string; params?: { name?: string; cursor?: string; arguments?: { text?: string } } };
  const ok = (result: unknown) => out({ jsonrpc: "2.0", id: m.id, result });
  if (m.method === "initialize") ok({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "0" } });
  // 分两页返回，覆盖游标逻辑。
  if (m.method === "tools/list") ok(m.params?.cursor ? { tools: tools.slice(1) } : { tools: tools.slice(0, 1), nextCursor: "1" });
  if (m.method === "tools/call") {
    if (m.params?.name === "die") process.exit(1);
    const text = m.params?.arguments?.text;
    ok(text ? { content: [{ type: "text", text }] } : { isError: true, content: [{ type: "text", text: "缺少 text" }] });
  }
});
