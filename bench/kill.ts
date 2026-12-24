/**
 * 真实进程 + 真实 SQLite + 真实 HTTP。
 * 第一组：在每一个操作边界各杀一次。第二组：由外部在随机时刻杀进程。
 */
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { decide } from "../src/engine.ts";
import { rng } from "../src/lab/explore.ts";
import { demoInput, startShop } from "../src/demo/shop.ts";
import { fold } from "../src/state.ts";
import { SqliteStore } from "../src/store-sqlite.ts";

const child = fileURLToPath(new URL("./kill-child.ts", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "ratchet-kill-"));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Trial { killed: number; ok: boolean; human: number; why: string }

/** nextKill 返回：{at} 第几个操作前自杀；{after} 就绪后多少毫秒由外部杀死；null 不再注入。 */
async function trial(name: string, mode: "serial" | "parallel", nextKill: (spawnNo: number) => { at: number } | { after: number } | null): Promise<Trial> {
  const shop = await startShop(25);
  const path = join(dir, `${name}.db`);
  const store = new SqliteStore(path);
  store.create("run", { t: "run_started", at: Date.now(), input: demoInput, budget: { maxTurns: 20, maxTokens: 1e6 } }, Date.now());
  let killed = 0;
  let human = 0;
  try {
    for (let n = 0; n < 40; n++) {
      const kill = nextKill(n);
      const p: ChildProcess = spawn(process.execPath, [child, path, shop.url, "run", kill && "at" in kill ? String(kill.at) : "-1", mode], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      let err = "";
      p.stderr!.on("data", (d) => { err += d; });
      p.stdout!.on("data", (d) => {
        if (!out && kill && "after" in kill) setTimeout(() => p.kill("SIGKILL"), kill.after);
        out += d;
      });
      await new Promise((r) => p.on("close", r));
      if (err) return { killed, ok: false, human, why: err.slice(0, 500) };
      const status = out.split("\n")[1]?.split(" ")[0];
      if (!status) killed++;
      if (status === "completed" || status === "failed") break;
      if (status === "busy" || status === undefined) await wait(300);
      if (status !== "waiting") continue;
      const c = fold(store.load("run")).calls.find((x) => x.waitingFor)!;
      if (c.phase === "awaiting_approval") decide(store, "run", c.id, { kind: "approval", approved: true }, "bench", Date.now());
      else {
        human++;
        await wait(Math.max(0, c.waitingFor!.decideAfter - Date.now()) + 5);
        const happened = shop.ledger.some((l) => l.path === "/sms");
        decide(store, "run", c.id, { kind: "doubt", verdict: happened ? "happened" : "retry" }, "bench", Date.now());
      }
    }
    await wait(60);
    const status = store.list()[0]!.status;
    const got = shop.ledger.map((l) => l.path).sort().join(" ");
    const broken = store.verify("run");
    const ok = status === "completed" && got === "/refund /shipment /sms" && broken === null;
    return { killed, ok, human, why: ok ? "" : `${status} [${got}] chain=${broken}` };
  } finally {
    store.close();
    await shop.close();
  }
}

async function pool(jobs: (() => Promise<Trial>)[], size: number): Promise<Trial[]> {
  const out: Trial[] = [];
  let i = 0;
  await Promise.all(Array.from({ length: size }, async () => { while (i < jobs.length) { const k = i++; out[k] = await jobs[k]!(); } }));
  return out;
}

try {
  const t = performance.now();
  // 第一个进程最多执行到等待批准，其余操作在第二个进程里；两段都扫一遍。
  const boundary = (["serial", "parallel"] as const).flatMap((mode) => [0, 1].flatMap((proc) => Array.from({ length: 24 }, (_, k) =>
    () => trial(`b-${mode}-${proc}-${k}`, mode, (n) => (n === proc ? { at: k } : null)))));
  const random = Array.from({ length: 60 }, (_, seed) => {
    const r = rng(seed);
    return () => trial(`r${seed}`, seed % 2 ? "parallel" : "serial", (n) => (n < 5 ? { after: Math.floor(r() * 220) } : null));
  });
  const a = await pool(boundary, 12);
  const b = await pool(random, 12);
  const sum = (x: Trial[]) => ({
    trials: x.length, withKill: x.filter((y) => y.killed).length, kills: x.reduce((s, y) => s + y.killed, 0),
    correct: x.filter((y) => y.ok).length, askedHuman: x.filter((y) => y.human).length, failures: x.filter((y) => !y.ok).map((y) => y.why),
  });
  const result = { boundary: sum(a), random: sum(b), seconds: Math.round((performance.now() - t) / 100) / 10 };
  console.log(JSON.stringify(result, null, 2));
  if (process.argv[2]) writeFileSync(process.argv[2], `${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = result.boundary.failures.length + result.random.failures.length ? 1 : 0;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
