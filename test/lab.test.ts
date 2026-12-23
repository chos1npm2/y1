import assert from "node:assert/strict";
import { test } from "node:test";
import { SAFE } from "../src/engine.ts";
import { explore, randomSchedule, shrink } from "../src/lab/explore.ts";
import { ABLATIONS, BASELINES } from "../src/lab/policies.ts";
import { simulate } from "../src/lab/sim.ts";
import { WORKLOADS, deploy } from "../src/lab/workloads.ts";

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
