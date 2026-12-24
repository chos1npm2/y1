/** 由 kill.ts 启动：推进一个任务，并在指定的第 k 个操作之前强制杀死自己。 */
import { scriptedModel, shopTools } from "../src/demo/shop.ts";
import { Runtime } from "../src/runtime.ts";
import { SqliteStore } from "../src/store-sqlite.ts";

const [db, url, run, killAt, mode] = process.argv.slice(2) as [string, string, string, string, string];
const store = new SqliteStore(db);
let n = 0;
const rt = new Runtime({
  store, model: scriptedModel, tools: shopTools(url, 900, 800).map((t) => ({ ...t, concurrent: mode === "parallel" })), leaseMs: 700, backoffMs: 20,
  onOp: () => { if (n++ === Number(killAt)) process.kill(process.pid, "SIGKILL"); },
});
process.stdout.write("ready\n");
const status = await rt.run(run);
store.close();
process.stdout.write(`${status} ${n}\n`);
