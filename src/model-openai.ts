import { ToolRejected } from "./types.ts";
import type { Args, Message, Model, ModelReply, Tool } from "./types.ts";

export interface OpenAICompatOptions { baseUrl: string; model: string; apiKey?: string }

const wireId = (id: string) => `call_${id.replace(".", "_")}`;

function toWire(m: Message): Args {
  if (m.role === "user") return { role: "user", content: m.content };
  if (m.role === "tool") {
    const body = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
    return { role: "tool", tool_call_id: wireId(m.callId), content: m.ok ? body : `错误：${body}` };
  }
  const calls = m.calls.map((c) => ({ id: wireId(c.id), type: "function", function: { name: c.tool, arguments: JSON.stringify(c.args) } }));
  return { role: "assistant", content: m.content, ...(calls.length ? { tool_calls: calls } : {}) };
}

/** 任何兼容 OpenAI Chat Completions 的接口：DeepSeek、通义千问、vLLM、Ollama 等。 */
export function openAICompat(o: OpenAICompatOptions): Model {
  return {
    name: o.model,
    async complete(messages: Message[], tools: Tool[], signal: AbortSignal): Promise<ModelReply> {
      const res = await fetch(`${o.baseUrl.replace(/\/$/, "")}/chat/completions`, {
        method: "POST", signal,
        headers: { "content-type": "application/json", ...(o.apiKey ? { authorization: `Bearer ${o.apiKey}` } : {}) },
        body: JSON.stringify({
          model: o.model, messages: messages.map(toWire),
          ...(tools.length ? { tools: tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } })) } : {}),
        }),
      });
      if (!res.ok) {
        const detail = `${res.status} ${(await res.text()).slice(0, 300)}`;
        throw new ToolRejected(detail, res.status === 429 || res.status === 408 || res.status >= 500);
      }
      const body = await res.json() as {
        choices?: { message?: { content?: string | null; tool_calls?: { function: { name: string; arguments: string } }[] } }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      const msg = body.choices?.[0]?.message;
      if (!msg) throw new Error("模型返回了空结果");
      return {
        text: msg.content ?? "",
        // 参数不是合法 JSON 时 JSON.parse 抛错，按可重试的模型错误处理。
        calls: (msg.tool_calls ?? []).map((c) => ({ tool: c.function.name, args: JSON.parse(c.function.arguments || "{}") as Args })),
        usage: { input: body.usage?.prompt_tokens ?? 0, output: body.usage?.completion_tokens ?? 0 },
      };
    },
  };
}
