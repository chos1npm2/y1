#!/usr/bin/env node
import { parseArgs } from "node:util";
import { demoInput, scriptedModel, shopTools, startShop } from "./demo/shop.ts";
import { openAICompat } from "./model-openai.ts";
import { toOtlp } from "./otel.ts";
import { Runtime } from "./runtime.ts";
import { startConsole } from "./server.ts";
import { fold } from "./state.ts";
import { SqliteStore } from "./store-sqlite.ts";
import type { Model } from "./types.ts";

const HELP = `用法：ratchet <命令> [选项]

  demo            让每个写接口都丢一次响应，观察 Agent 如何恢复
  serve           启动本机控制台（默认 http://127.0.0.1:4173）
  list            列出任务
  trace <任务>    以 OTLP/JSON 输出轨迹
  verify <任务>   校验事件日志的哈希链

选项
  --db <文件>     数据库，默认 ratchet.db
  --port <端口>   控制台端口

使用真实模型：设置 RATCHET_MODEL_URL、RATCHET_MODEL 和 RATCHET_API_KEY（兼容 OpenAI 的接口）`;

function modelFromEnv(): Model {
  const { RATCHET_MODEL_URL: baseUrl, RATCHET_MODEL: model, RATCHET_API_KEY: apiKey } = process.env;
  if (!baseUrl) return scriptedModel;
  if (!model) throw new Error("设置了 RATCHET_MODEL_URL，还需要设置 RATCHET_MODEL");
  return openAICompat({ baseUrl, model, ...(apiKey ? { apiKey } : {}) });
}

async function demo(): Promise<void> {
  const shop = await startShop(20);
  const store = new SqliteStore(":memory:");
  const rt = new Runtime({ store, model: scriptedModel, tools: shopTools(shop.url, 1500, 1000), leaseMs: 1000, backoffMs: 50 });
  const id = rt.start(demoInput);
  shop.loseReplies("/refund", "/shipment", "/sms");
  let seen = 0;
  for (let status = await rt.run(id); ; status = await rt.run(id)) {
    const events = store.load(id);
    for (const e of events.slice(seen)) console.log(`${String(++seen).padStart(3)}  ${e.t.padEnd(19)}${"callId" in e ? e.callId : ""}  ${"error" in e ? e.error : "via" in e ? e.via : "reason" in e ? e.reason : ""}`);
    if (status !== "waiting") break;
    const c = fold(events).calls.find((x) => x.waitingFor)!;
    if (c.phase === "awaiting_approval") rt.decide(id, c.id, { kind: "approval", approved: true }, "demo");
    else {
      // 代替人工去查账本：这里短信确实已经发出。
      const happened = shop.ledger.some((l) => l.path === "/sms");
      if (!happened) throw new Error("演示环境异常：短信没有发出");
      rt.decide(id, c.id, { kind: "doubt", verdict: "happened" }, "demo");
    }
  }
  console.log("\n外部账本（三个响应全部丢失，每项仍只生效一次）：");
  for (const c of shop.ledger) console.log(`  ${c.path}  ${JSON.stringify(c.body)}`);
  store.close();
  await shop.close();
}

async function serve(db: string, port: number): Promise<void> {
  const shop = await startShop(150);
  const store = new SqliteStore(db);
  const model = modelFromEnv();
  const rt = new Runtime({ store, model, tools: shopTools(shop.url, 8000, 3000), leaseMs: 5000 });
  const { url, server } = await startConsole(rt, {
    port, info: { model: model.name === "scripted" ? "脚本模型（无需 API Key）" : model.name, demo: true, defaultInput: demoInput },
    onStart: (chaos) => { if (chaos) shop.loseReplies("/refund", "/shipment", "/sms"); },
  });
  console.log(`控制台：${url}`);
  const ac = new AbortController();
  const stop = () => { ac.abort(); server.close(); server.closeAllConnections(); };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  await rt.work(ac.signal, 200);
  store.close();
  await shop.close();
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { db: { type: "string", default: "ratchet.db" }, port: { type: "string", default: "4173" }, help: { type: "boolean", short: "h" } },
});
const [command, target] = positionals;
try {
  if (values.help || !command) console.log(HELP);
  else if (command === "demo") await demo();
  else if (command === "serve") await serve(values.db, Number(values.port));
  else if (command === "list" || ((command === "trace" || command === "verify") && target)) {
    const store = new SqliteStore(values.db);
    if (command === "list") console.table(store.list().map((r) => ({ 任务: r.id, 状态: r.status, 事件数: r.events })));
    else if (command === "trace") console.log(JSON.stringify(toOtlp(target!, store.load(target!), "agent")));
    else {
      store.load(target!);
      const bad = store.verify(target!);
      console.log(bad === null ? "哈希链完好" : `第 ${bad} 条事件与哈希不符`);
      if (bad !== null) process.exitCode = 1;
    }
    store.close();
  } else { console.error(HELP); process.exitCode = 2; }
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
}
