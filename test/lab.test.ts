import assert from "node:assert/strict";
import { test } from "node:test";
import { SAFE } from "../src/engine.ts";
import { explore, randomSchedule, rng, shrink } from "../src/lab/explore.ts";
import { ABLATIONS, BASELINES } from "../src/lab/policies.ts";
import { simulate } from "../src/lab/sim.ts";
import { WORKLOADS, deploy, incident, randomWorkload } from "../src/lab/workloads.ts";

for (const w of WORKLOADS) {
  test(`${w.title}：穷举全部单故障计划，Ratchet 无违规且总能完成`, () => {
    const s = explore(w, SAFE, 1);
    assert.ok(s.schedules > 500);
    assert.equal(s.bad, 0, JSON.stringify(s.first?.faults));
    assert.equal(s.completed, s.schedules);
  });
}

test("随机多故障计划（最多 6 个故障），Ratchet 无违规", () => {
  for (const w of WORKLOADS) for (let seed = 0; seed < 1500; seed++) {
    const f = randomSchedule(w, SAFE, seed, 6);
    const o = simulate(w, SAFE, f);
    assert.deepEqual(o.violations, [], `seed=${seed} ${JSON.stringify(f)}`);
    assert.equal(o.status, "completed");
  }
});

test("同一计划的两次执行逐事件相同", () => {
  const f = randomSchedule(deploy, SAFE, 7, 6);
  const run = () => {
    const o = simulate(deploy, SAFE, f);
    return { ...o, trace: o.trace.map((t) => ({ ...t, detail: t.detail() })) };
  };
  assert.deepEqual(run(), run());
});

// 若测试抓不到已知的错误，那么“零违规”就没有意义。
for (const p of [...BASELINES.filter((b) => b.id !== "ratchet"), ...ABLATIONS]) {
  test(`实验室能发现：${p.title}`, () => {
    const found = WORKLOADS.some((w) => [1, 2].some((d) => explore(w, p.policy, d, true).first));
    assert.ok(found);
  });
}

test("缩减后的计划更小，且仍触发同类违规", () => {
  const { policy } = ABLATIONS.find((a) => a.id === "no_horizon")!;
  let checked = 0;
  for (let seed = 0; seed < 400 && checked < 5; seed++) {
    const f = randomSchedule(deploy, policy, seed, 6);
    const kind = simulate(deploy, policy, f).violations[0]?.kind;
    if (!kind || f.length < 3) continue;
    checked++;
    const s = shrink(deploy, policy, f, kind);
    assert.ok(s.faults.length < f.length, JSON.stringify({ f, s }));
    assert.ok(simulate(deploy, policy, s.faults).violations.some((v) => v.kind === kind));
  }
  assert.equal(checked, 5);
});

test("随机生成的任务 × 随机故障，Ratchet 无违规", () => {
  let parallel = 0;
  for (let seed = 0; seed < 6000; seed++) {
    const w = randomWorkload(seed, rng);
    const f = randomSchedule(w, SAFE, seed, 5);
    const o = simulate(w, SAFE, f);
    assert.deepEqual(o.violations, [], `seed=${seed} ${JSON.stringify(f)}`);
    if (o.trace.some((x) => x.op === "start")) parallel++;
  }
  assert.ok(parallel > 1500, "应有足够多的任务真正用到并行");
});

test("回归：查询期间整机休眠越过落定时刻，不会产生负的等待时间", () => {
  const w = randomWorkload(362, rng);
  const f = [{ at: 8, kind: "crash" }, { at: 12, kind: "stall", span: 1 }, { at: 17, kind: "stall", span: 3 }, { at: 18, kind: "crash_long" }, { at: 31, kind: "crash" }] as const;
  assert.equal(simulate(w, SAFE, [...f]).status, "completed");
});

test("并行请求的完成顺序也在枚举范围内", () => {
  const o = simulate(incident, SAFE, []);
  const at = o.trace.find((x) => x.op === "join")!.i;
  const swapped = simulate(incident, SAFE, [{ at, kind: "reorder", pick: 1 }]);
  const order = (x: typeof o) => x.events.flatMap((e) => (e.t === "tool_completed" ? [e.callId] : [])).slice(0, 2);
  assert.deepEqual([order(o), order(swapped)], [["1.0", "1.1"], ["1.1", "1.0"]]);
});
