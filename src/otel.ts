import { createHash } from "node:crypto";
import type { Args, Event, Json } from "./types.ts";

const nano = (ms: number) => `${ms}000000`;
const id = (seed: string, bytes: number) => createHash("sha256").update(seed).digest("hex").slice(0, bytes * 2);
const attrs = (o: Record<string, string | number | boolean>): Json => Object.entries(o).map(([key, v]) => ({
  key, value: (typeof v === "string" ? { stringValue: v } : typeof v === "boolean" ? { boolValue: v } : { intValue: String(v) }) as Args,
}));

/**
 * 把事件日志转换成 OTLP/JSON 轨迹，属性名遵循 OpenTelemetry GenAI 语义约定。
 * 轨迹从日志推导而来，因此崩溃前后的片段属于同一条轨迹，重复导出得到相同的 ID。
 */
export function toOtlp(runId: string, events: Event[], model: string): Args {
  const traceId = id(runId, 16);
  const root = id(`${runId}/root`, 8);
  const spans: Args[] = [];
  const tools = new Map<string, string>();
  const open = new Map<string, { name: string; start: number; attrs: Record<string, string | number | boolean> }>();
  const close = (key: string, at: number, error: string | null, extra: Record<string, string | number | boolean> = {}) => {
    const s = open.get(key);
    if (!s) return;
    open.delete(key);
    spans.push({
      traceId, spanId: id(`${runId}/${spans.length}`, 8), parentSpanId: root, name: s.name, kind: 3,
      startTimeUnixNano: nano(s.start), endTimeUnixNano: nano(at), attributes: attrs({ ...s.attrs, ...extra }),
      status: error ? { code: 2, message: error } : { code: 1 },
    });
  };

  for (const e of events) {
    switch (e.t) {
      case "model_requested":
        close("model", e.at, "进程中断或调用失败");
        open.set("model", { name: `chat ${model}`, start: e.at, attrs: { "gen_ai.operation.name": "chat", "gen_ai.request.model": model } });
        break;
      case "model_responded":
        e.reply.calls.forEach((c, i) => tools.set(`${e.turn}.${i}`, c.tool));
        close("model", e.at, null, { "gen_ai.usage.input_tokens": e.reply.usage.input, "gen_ai.usage.output_tokens": e.reply.usage.output });
        break;
      case "tool_intent": {
        close(e.callId, e.at, "结果未知，重新派发");
        const tool = tools.get(e.callId) ?? "unknown";
        open.set(e.callId, { name: `execute_tool ${tool}`, start: e.at, attrs: {
          "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": tool, "gen_ai.tool.call.id": e.callId, "ratchet.attempt": e.attempt,
        } });
        break;
      }
      case "tool_completed": close(e.callId, e.at, null, { "ratchet.resolved_via": e.via }); break;
      case "tool_rejected": case "tool_failed": close(e.callId, e.at, e.error); break;
      case "tool_absent": close(e.callId, e.at, "已确认未生效"); break;
      case "doubt_resolved": close(e.callId, e.at, e.verdict === "happened" ? null : "人工确认未生效", { "ratchet.resolved_via": "human" }); break;
      default: break;
    }
  }
  const last = events.at(-1)!;
  for (const k of [...open.keys()]) close(k, last.at, "尚无结果");
  spans.unshift({
    traceId, spanId: root, name: "invoke_agent ratchet", kind: 1,
    startTimeUnixNano: nano(events[0]!.at), endTimeUnixNano: nano(last.at),
    attributes: attrs({ "gen_ai.operation.name": "invoke_agent", "gen_ai.conversation.id": runId }),
    status: last.t === "run_failed" ? { code: 2, message: last.error } : { code: 1 },
  });
  return { resourceSpans: [{ resource: { attributes: attrs({ "service.name": "ratchet" }) }, scopeSpans: [{ scope: { name: "ratchet" }, spans }] }] };
}
