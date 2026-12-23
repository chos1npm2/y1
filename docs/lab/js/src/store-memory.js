
import { statusAfter } from "./state.js";



/** 供模拟器和单元测试使用。语义与 SqliteStore 相同，由同一组契约测试约束。 */
export class MemoryStore                  {
          rows = new Map             ();

          row(id        )      {
    const r = this.rows.get(id);
    if (!r) throw new Error(`任务不存在：${id}`);
    return r;
  }
  create(runId        , first       , now        )       {
    if (this.rows.has(runId)) throw new Error(`任务已存在：${runId}`);
    this.rows.set(runId, { events: [first], status: "running", epoch: 0, until: 0, createdAt: now, updatedAt: now });
  }
  acquire(runId        , _worker        , now        , until        )               {
    const r = this.row(runId);
    if (r.until > now) return null;
    r.epoch++;
    r.until = until;
    return { epoch: r.epoch, until };
  }
  renew(runId        , epoch        , until        )          {
    const r = this.row(runId);
    if (r.epoch !== epoch) return false;
    r.until = Math.max(r.until, until);
    return true;
  }
  load(runId        )          {
    return this.row(runId).events.slice();
  }
  append(runId        , epoch        , seq        , events         , until        , now        , fenced         )          {
    const r = this.row(runId);
    if (fenced && (r.epoch !== epoch || r.events.length !== seq)) return false;
    r.events.push(...events);
    r.status = statusAfter(events, r.status);
    r.until = Math.max(r.until, until);
    r.updatedAt = now;
    return true;
  }
  release(runId        , epoch        )       {
    const r = this.row(runId);
    if (r.epoch !== epoch) return;
    r.until = 0;
  }
  runnable(now        )           {
    return [...this.rows].filter(([, r]) => r.status === "running" && r.until <= now).map(([id]) => id);
  }
  list()            {
    return [...this.rows].map(([id, r]) => ({
      id, status: r.status, createdAt: r.createdAt, updatedAt: r.updatedAt, events: r.events.length,
    }));
  }
}
