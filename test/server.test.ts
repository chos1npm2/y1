import assert from "node:assert/strict";
import { request } from "node:http";
import { test } from "node:test";
import { Runtime } from "../src/runtime.ts";
import { startConsole } from "../src/server.ts";
import { MemoryStore } from "../src/store-memory.ts";

test("控制台只接受同源 JSON 写请求，并拒绝伪造的 Host 与目录穿越", async () => {
  const rt = new Runtime({ store: new MemoryStore(), tools: [], model: { name: "t", complete: async () => ({ text: "", calls: [], usage: { input: 0, output: 0 } }) } });
  const { url, server } = await startConsole(rt, { port: 0, info: { model: "t", demo: false, defaultInput: "" } });
  const post = (headers: Record<string, string>, body = '{"input":"x"}') => fetch(`${url}/api/runs`, { method: "POST", headers, body });
  const raw = (path: string, host?: string) => new Promise<number>((res, rej) => {
    request(url, { path, ...(host ? { headers: { host } } : {}) }, (r) => { r.resume(); res(r.statusCode!); }).on("error", rej).end();
  });
  try {
    const json = { "content-type": "application/json" };
    assert.equal((await post({ ...json, origin: "https://evil.example" })).status, 403);
    assert.equal((await post(json)).status, 403);
    assert.equal((await post({ "content-type": "text/plain", origin: url })).status, 403);
    assert.equal((await post({ ...json, origin: url }, "{")).status, 400);
    assert.equal(rt.store.list().length, 0);
    assert.equal((await post({ ...json, origin: url })).status, 200);
    assert.equal(rt.store.list().length, 1);
    assert.equal(await raw("/api/runs", "evil.example"), 403);
    for (const p of ["/lab/..%2f..%2fpackage.json", "/lab/%2e%2e/%2e%2e/package.json", "/../package.json", "/lab/..%5c..%5cpackage.json", "/api/runs/nope"]) assert.equal(await raw(p), 404, p);
    assert.equal(await raw("/lab/%zz"), 400);
    assert.equal(await raw("/"), 200);
    assert.equal(await raw("/", `localhost:${new URL(url).port}`), 200);
  } finally { server.close(); server.closeAllConnections(); }
});
