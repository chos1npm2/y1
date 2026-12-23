import type { Event, Lease, RunInfo, RunStatus, Store } from "./types.ts";
import { statusAfter } from "./state.ts";

interface Row { events: Event[]; status: RunStatus; epoch: number; until: number; createdAt: number; updatedAt: number }

/** 供模拟器和单元测试使用。语义与 SqliteStore 相同，由同一组契约测试约束。 */
export class MemoryStore implements Store {
  private rows = new Map<string, Row>();

  private row(id: string): Row {
    const r = this.rows.get(id);
    if (!r) throw new Error(`任务不存在：${id}`);
    return r;
  }
  create(runId: string, first: Event, now: number): void {
    if (this.rows.has(runId)) throw new Error(`任务已存在：${runId}`);
    this.rows.set(runId, { events: [first], status: "running", epoch: 0, until: 0, createdAt: now, updatedAt: now });
  }
  acquire(runId: string, _worker: string, now: number, until: number): Lease | null {
    const r = this.row(runId);
    if (r.until > now) return null;
    r.epoch++;
    r.until = until;
    return { epoch: r.epoch, until };
  }
  renew(runId: string, epoch: number, until: number): boolean {
    const r = this.row(runId);
    if (r.epoch !== epoch) return false;
    r.until = Math.max(r.until, until);
    return true;
  }
  load(runId: string): Event[] {
    return this.row(runId).events.slice();
  }
  append(runId: string, epoch: number, seq: number, events: Event[], until: number, now: number, fenced: boolean): boolean {
    const r = this.row(runId);
    if (fenced && (r.epoch !== epoch || r.events.length !== seq)) return false;
    r.events.push(...events);
    r.status = statusAfter(events, r.status);
    r.until = Math.max(r.until, until);
    r.updatedAt = now;
    return true;
  }
  release(runId: string, epoch: number): void {
    const r = this.row(runId);
    if (r.epoch !== epoch) return;
    r.until = 0;
  }
  runnable(now: number): string[] {
    return [...this.rows].filter(([, r]) => r.status === "running" && r.until <= now).map(([id]) => id);
  }
  list(): RunInfo[] {
    return [...this.rows].map(([id, r]) => ({
      id, status: r.status, createdAt: r.createdAt, updatedAt: r.updatedAt, events: r.events.length,
    }));
  }
}
