import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { MemoryStore } from "../src/store-memory.ts";
import { SqliteStore } from "../src/store-sqlite.ts";
import type { Event, Store } from "../src/types.ts";

const start: Event = { t: "run_started", at: 1, input: "x", budget: { maxTurns: 1, maxTokens: 1 } };
const ask: Event = { t: "model_requested", at: 2, turn: 1 };

function contract(name: string, make: () => Store) {
  test(`${name}：租约互斥，过期后 epoch 递增`, () => {
    const s = make();
    s.create("r", start, 0);
    assert.deepEqual(s.acquire("r", "a", 0, 100), { epoch: 1, until: 100 });
    assert.equal(s.acquire("r", "b", 99, 200), null);
    assert.deepEqual(s.acquire("r", "b", 100, 200), { epoch: 2, until: 200 });
    assert.equal(s.renew("r", 1, 500), false);
    assert.equal(s.renew("r", 2, 500), true);
    assert.equal(s.acquire("r", "c", 499, 600), null);
  });
  test(`${name}：旧 epoch 与错误 seq 的追加不写入任何内容`, () => {
    const s = make();
    s.create("r", start, 0);
    s.acquire("r", "a", 0, 10);
    s.acquire("r", "b", 10, 20);
    assert.equal(s.append("r", 1, 1, [ask], 20, 11, true), false);
    assert.equal(s.append("r", 2, 5, [ask], 20, 11, true), false);
    assert.deepEqual(s.load("r"), [start]);
    assert.equal(s.append("r", 2, 1, [ask, ask], 20, 11, true), true);
    assert.deepEqual(s.load("r"), [start, ask, ask]);
  });
  test(`${name}：状态随事件更新，旧持有者不能释放新租约`, () => {
    const s = make();
    s.create("r", start, 0);
    s.acquire("r", "a", 0, 10);
    assert.deepEqual(s.runnable(5), []);
    assert.deepEqual(s.runnable(10), ["r"]);
    s.acquire("r", "b", 10, 20);
    s.release("r", 1);
    assert.deepEqual(s.runnable(15), []);
    s.append("r", 2, 1, [{ t: "run_completed", at: 3, output: "ok" }], 20, 12, true);
    s.release("r", 2);
    assert.deepEqual(s.runnable(100), []);
    assert.equal(s.list()[0]!.status, "completed");
    assert.throws(() => s.create("r", start, 0), /已存在/);
    assert.throws(() => s.load("nope"), /不存在/);
  });
}
contract("MemoryStore", () => new MemoryStore());
contract("SqliteStore", () => new SqliteStore(":memory:"));

test("SqliteStore：重新打开后内容仍在，篡改会被哈希链发现", () => {
  const dir = mkdtempSync(join(tmpdir(), "ratchet-"));
  try {
    const path = join(dir, "a.db");
    let s = new SqliteStore(path);
    s.create("r", start, 0);
    s.acquire("r", "a", 0, 10);
    s.append("r", 1, 1, [ask, ask], 10, 1, true);
    s.close();
    s = new SqliteStore(path);
    assert.equal(s.load("r").length, 3);
    assert.equal(s.verify("r"), null);
    s.close();
    const raw = new DatabaseSync(path);
    raw.exec("UPDATE events SET body = replace(body, '\"turn\":1', '\"turn\":9') WHERE seq = 2");
    raw.close();
    s = new SqliteStore(path);
    assert.equal(s.verify("r"), 2);
    s.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
