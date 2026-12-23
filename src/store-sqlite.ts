import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { StatementSync } from "node:sqlite";
import { statusAfter } from "./state.ts";
import type { Event, Lease, RunInfo, RunStatus, Store } from "./types.ts";

type Row = Record<string, string | number | null>;
const digest = (prev: string, body: string) => createHash("sha256").update(prev).update("\n").update(body).digest("hex");

/**
 * SQLite 事件日志。WAL + synchronous=FULL：每次提交都 fsync。
 * 多个进程可以打开同一个文件，靠 epoch 互斥。
 */
export class SqliteStore implements Store {
  private readonly db: DatabaseSync;
  private readonly q: Record<"get" | "tail" | "insert" | "load" | "bump" | "renew" | "touch" | "free", StatementSync>;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS runs(
        id TEXT PRIMARY KEY, status TEXT NOT NULL, epoch INTEGER NOT NULL, worker TEXT,
        lease_until INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS events(
        run_id TEXT NOT NULL REFERENCES runs(id), seq INTEGER NOT NULL, epoch INTEGER NOT NULL,
        body TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY(run_id, seq)) STRICT, WITHOUT ROWID;`);
    this.q = {
      get: this.db.prepare("SELECT * FROM runs WHERE id = ?"),
      tail: this.db.prepare("SELECT seq, hash FROM events WHERE run_id = ? ORDER BY seq DESC LIMIT 1"),
      insert: this.db.prepare("INSERT INTO events(run_id, seq, epoch, body, hash) VALUES(?, ?, ?, ?, ?)"),
      load: this.db.prepare("SELECT body, hash FROM events WHERE run_id = ? ORDER BY seq"),
      bump: this.db.prepare("UPDATE runs SET epoch = epoch + 1, worker = ?, lease_until = ? WHERE id = ? AND lease_until <= ? RETURNING epoch"),
      renew: this.db.prepare("UPDATE runs SET lease_until = max(lease_until, ?) WHERE id = ? AND epoch = ?"),
      touch: this.db.prepare("UPDATE runs SET status = ?, updated_at = ?, lease_until = max(lease_until, ?) WHERE id = ?"),
      free: this.db.prepare("UPDATE runs SET lease_until = 0, worker = NULL WHERE id = ? AND epoch = ?"),
    };
  }

  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const r = fn();
      this.db.exec("COMMIT");
      return r;
    } catch (e) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw e;
    }
  }
  private row(runId: string): Row {
    const r = this.q.get.get(runId) as Row | undefined;
    if (!r) throw new Error(`任务不存在：${runId}`);
    return r;
  }

  create(runId: string, first: Event, now: number): void {
    this.tx(() => {
      if (this.q.get.get(runId)) throw new Error(`任务已存在：${runId}`);
      this.db.prepare("INSERT INTO runs VALUES(?, 'running', 0, NULL, 0, ?, ?)").run(runId, now, now);
      const body = JSON.stringify(first);
      this.q.insert.run(runId, 1, 0, body, digest(runId, body));
    });
  }
  acquire(runId: string, worker: string, now: number, until: number): Lease | null {
    const r = this.q.bump.get(worker, until, runId, now) as Row | undefined;
    if (r) return { epoch: r["epoch"] as number, until };
    this.row(runId);
    return null;
  }
  renew(runId: string, epoch: number, until: number): boolean {
    return this.q.renew.run(until, runId, epoch).changes === 1;
  }
  load(runId: string): Event[] {
    this.row(runId);
    return (this.q.load.all(runId) as Row[]).map((r) => JSON.parse(r["body"] as string) as Event);
  }
  append(runId: string, epoch: number, seq: number, events: Event[], until: number, now: number, fenced: boolean): boolean {
    return this.tx(() => {
      const run = this.row(runId);
      const tail = this.q.tail.get(runId) as Row;
      let n = tail["seq"] as number;
      let hash = tail["hash"] as string;
      if (fenced && (run["epoch"] !== epoch || n !== seq)) return false;
      for (const e of events) {
        const body = JSON.stringify(e);
        hash = digest(hash, body);
        this.q.insert.run(runId, ++n, epoch, body, hash);
      }
      this.q.touch.run(statusAfter(events, run["status"] as RunStatus), now, until, runId);
      return true;
    });
  }
  release(runId: string, epoch: number): void {
    this.q.free.run(runId, epoch);
  }
  runnable(now: number): string[] {
    return (this.db.prepare("SELECT id FROM runs WHERE status = 'running' AND lease_until <= ? ORDER BY created_at").all(now) as Row[])
      .map((r) => r["id"] as string);
  }
  list(): RunInfo[] {
    const rows = this.db.prepare(`SELECT r.*, (SELECT count(*) FROM events e WHERE e.run_id = r.id) AS n
      FROM runs r ORDER BY created_at DESC LIMIT 200`).all() as Row[];
    return rows.map((r) => ({
      id: r["id"] as string, status: r["status"] as RunStatus, createdAt: r["created_at"] as number,
      updatedAt: r["updated_at"] as number, events: r["n"] as number,
    }));
  }

  /** 校验哈希链。返回第一条不匹配的序号，完好则返回 null。能重写整个库的人可以重算整条链，需配合外部锚定。 */
  verify(runId: string): number | null {
    let prev = runId;
    for (const [i, r] of (this.q.load.all(runId) as Row[]).entries()) {
      if (digest(prev, r["body"] as string) !== r["hash"]) return i + 1;
      prev = r["hash"] as string;
    }
    return null;
  }
  close(): void { this.db.close(); }
}
