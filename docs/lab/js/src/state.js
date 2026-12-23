










                                    

                     

                                     






















export function emptyState()           {
  return {
    seq: 0, status: "running", input: "", budget: { maxTurns: 0, maxTokens: 0 }, turn: 0,
    modelAttempts: 0, tokens: 0, calls: [], turns: [], output: null, error: null,
  };
}

export function findCall(s          , id        )            {
  const c = s.calls.find((x) => x.id === id);
  if (!c) throw new Error(`日志引用了不存在的调用 ${id}`);
  return c;
}

/**
 * 把一个事件应用到状态上。纯逻辑：不读时钟、不做 IO。
 * forgetDoubt 仅用于消融实验：模拟“一次明确失败就清空全部疑问”的常见错误。
 */
export function apply(s          , e       , forgetDoubt = false)       {
  s.seq++;
  switch (e.t) {
    case "run_started":
      s.input = e.input;
      s.budget = e.budget;
      return;
    case "run_restarted": {
      const { seq, input, budget } = s;
      Object.assign(s, emptyState(), { seq, input, budget });
      return;
    }
    case "model_requested":
      s.modelAttempts++;
      return;
    case "model_responded": {
      s.turn = e.turn;
      s.modelAttempts = 0;
      s.tokens += e.reply.usage.input + e.reply.usage.output;
      const callIds = e.reply.calls.map((_, i) => `${e.turn}.${i}`);
      s.turns.push({ text: e.reply.text, callIds });
      e.reply.calls.forEach((c, i) => s.calls.push({
        id: callIds[i] , tool: c.tool, args: c.args, phase: "new", approved: false, attempts: 0,
        doubtful: [], key: null, firstIntentAt: 0, lastDispatchBy: 0, lastRejection: null, lastError: null, outcome: null, waitingFor: null,
      }));
      return;
    }
    case "approval_requested": {
      const c = findCall(s, e.callId);
      c.phase = "awaiting_approval";
      c.waitingFor = { reason: e.reason, decideAfter: 0 };
      s.status = "waiting";
      return;
    }
    case "approval_decided": {
      const c = findCall(s, e.callId);
      c.waitingFor = null;
      s.status = "running";
      if (e.approved) { c.approved = true; c.phase = "ready"; }
      else { c.phase = "settled"; c.outcome = { ok: false, value: "人工拒绝了这次调用" }; }
      return;
    }
    case "tool_intent": {
      const c = findCall(s, e.callId);
      if (c.doubtful.length === 0) c.firstIntentAt = e.at;
      c.attempts = e.attempt;
      c.doubtful.push(e.attempt);
      c.key = e.key;
      c.lastDispatchBy = Math.max(c.lastDispatchBy, e.dispatchBy);
      c.phase = "in_doubt";
      return;
    }
    case "tool_unknown": {
      const c = findCall(s, e.callId);
      if (!c.doubtful.includes(e.attempt)) c.doubtful.push(e.attempt);
      c.attempts = Math.max(c.attempts, e.attempt);
      c.lastError = e.error;
      c.phase = "in_doubt";
      return;
    }
    case "tool_rejected": {
      const c = findCall(s, e.callId);
      // 第 2 次尝试被拒绝，并不能证明第 1 次没有生效，所以只消除这一次的疑问。
      c.doubtful = forgetDoubt ? [] : c.doubtful.filter((a) => a !== e.attempt);
      c.attempts = Math.max(c.attempts, e.attempt);
      c.lastRejection = { error: e.error, retryable: e.retryable };
      c.phase = c.doubtful.length ? "in_doubt" : "ready";
      return;
    }
    case "tool_absent": {
      const c = findCall(s, e.callId);
      c.doubtful = [];
      c.phase = "ready";
      return;
    }
    case "tool_completed": {
      const c = findCall(s, e.callId);
      c.doubtful = [];
      c.phase = "settled";
      c.outcome = { ok: true, value: e.result };
      return;
    }
    case "tool_failed": {
      const c = findCall(s, e.callId);
      c.doubtful = [];
      c.phase = "settled";
      c.outcome = { ok: false, value: e.error };
      return;
    }
    case "doubt_escalated": {
      const c = findCall(s, e.callId);
      c.phase = "escalated";
      c.waitingFor = { reason: e.reason, decideAfter: e.decideAfter };
      s.status = "waiting";
      return;
    }
    case "doubt_resolved": {
      const c = findCall(s, e.callId);
      c.waitingFor = null;
      c.doubtful = [];
      s.status = "running";
      if (e.verdict === "retry") { c.phase = "ready"; c.attempts = 0; c.lastRejection = null; }
      else {
        c.phase = "settled";
        c.outcome = e.verdict === "happened"
          ? { ok: true, value: "人工确认：已生效" }
          : { ok: false, value: "人工确认：未生效，已放弃" };
      }
      return;
    }
    case "run_completed":
      s.status = "completed";
      s.output = e.output;
      return;
    case "run_failed":
      s.status = "failed";
      s.error = e.error;
      return;
  }
}

export function fold(events         , forgetDoubt = false)           {
  const s = emptyState();
  for (const e of events) apply(s, e, forgetDoubt);
  return s;
}

/** 由状态重建发给模型的对话。崩溃前后重建出的内容完全一致。 */
export function transcript(s          )            {
  const out            = [{ role: "user", content: s.input }];
  for (const t of s.turns) {
    const calls = t.callIds.map((id) => findCall(s, id));
    out.push({ role: "assistant", content: t.text, calls: calls.map(({ id, tool, args }) => ({ id, tool, args })) });
    for (const c of calls) {
      if (c.outcome) out.push({ role: "tool", callId: c.id, tool: c.tool, ok: c.outcome.ok, content: c.outcome.value });
    }
  }
  return out;
}

/** 键顺序无关的序列化，用来判断两次调用的参数是否相同。 */
export function canonical(v      )         {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k] )}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

/** 只看新事件就能得出任务状态，存储层借此把状态与事件放进同一个事务。 */
export function statusAfter(events         , prev           )            {
  let st = prev;
  for (const e of events) {
    if (e.t === "approval_requested" || e.t === "doubt_escalated") st = "waiting";
    else if (e.t === "approval_decided" || e.t === "doubt_resolved" || e.t === "run_restarted") st = "running";
    else if (e.t === "run_completed") st = "completed";
    else if (e.t === "run_failed") st = "failed";
  }
  return st;
}
