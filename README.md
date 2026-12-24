# Ratchet

**一个崩溃安全的 AI Agent 运行时，以及一个专门攻击它的崩溃实验室。**

Agent 调用“退款”接口后进程崩溃了。重启后该不该再退一次？
再退可能重复扣款；不退可能漏掉；问模型，模型也不知道。Ratchet 让这个问题有确定的答案，并用穷举来检验答案是否正确。

*A crash-safe runtime for tool-using LLM agents. Every bounded crash/fault schedule is enumerated in a deterministic simulator that runs the production kernel, then cross-checked by killing real processes.*

## 结果

同一个任务（售后退款：查单、退款、补发、发短信），穷举至多 2 个故障的全部计划：

| 恢复策略 | 计划数 | 结果出错 | 出错比例 |
|---|---:|---:|---:|
| 从头重跑 | 57,031 | 39,745 | 69.7% |
| 检查点 + 重试 | 39,553 | 9,370 | 23.7% |
| 检查点 + 幂等键 | 39,553 | 6,383 | 16.1% |
| 最多一次（未知当失败） | 47,685 | 8,820 | 18.5% |
| **Ratchet** | **50,312** | **0** | **0%** |

“出错”指重复生效，或日志与外部账本不符。Ratchet 的代价是有 14.0% 的计划需要人工核实一次，因为短信接口既不去重也无法查询，任何程序都不可能自行判断。
比例是在“每种故障计划各算一次”下得到的，不代表生产环境中的发生概率。

对 Ratchet 的更强检验：

| 检验 | 规模 | 违规 |
|---|---:|---:|
| 穷举至多 3 个故障（三个手写任务，含并行调用） | 18,332,087 条计划 | 0 |
| 三个手写任务 × 随机 1–8 个故障 | 180,000 条计划 | 0 |
| **随机生成的任务** × 随机 1–8 个故障 | 240,000 个任务 | 0 |
| 真实进程 `SIGKILL` + SQLite + HTTP | 156 轮，强杀 141 次 | 0 |

随机任务的工具契约、是否并行、审批、调用次序都由种子决定，模型还会偶尔重复发起操作。同样条件下，“检查点 + 幂等键”有 23.4% 的任务出错。

原始数据在 [`bench/results`](bench/results)，均可用下面的命令重现。

## 快速开始

需要 Node.js 24 或更高版本（在 26 上开发和测试）。没有运行时依赖，也不需要 API Key。

```bash
npm install          # 只安装 TypeScript 和类型定义
npm run demo         # 三个写接口的响应全部丢失，每项仍只生效一次
npm run serve        # 控制台 http://127.0.0.1:4173 ，实验室在 /lab/
npm test             # 42 个测试
npm run lab          # 对照、消融、随机计划
npm run lab -- --deep  # 穷举三重故障
npm run kill         # 真实杀进程测试
```

接入真实模型：设置 `RATCHET_MODEL_URL`、`RATCHET_MODEL`、`RATCHET_API_KEY`，支持兼容 OpenAI Chat Completions 的接口。

## 核心想法

**1. 工具必须声明副作用契约，恢复策略由契约决定。**

| 契约 | 含义 | 结果未知时 |
|---|---|---|
| `read` | 没有副作用 | 重跑 |
| `idempotent` | 服务端按键去重 | 用同一个键重试；键可能过期时改为问人 |
| `verifiable` | 可以按键查询 | 等在途请求落定后查询，再决定 |
| `opaque` | 都不支持 | 停下来问人 |

**2. 没有单独的恢复流程。** 崩溃与超时在日志里都是“有意图、无结果”，走同一段代码，因此恢复路径每天都在被执行。

**3. 内核是一个生成器。** 它只 `yield` 想做的操作，由外界执行。换掉解释器，同一份代码就从生产环境搬进了模拟器：

```
            src/engine.ts（纯逻辑，约 270 行）
                 │ yield Op          ▲ 结果
      ┌──────────┴──────────┐
 runtime.ts              lab/sim.ts
 SQLite / HTTP / MCP     虚拟时钟 / 外部账本 / 故障注入
```

**4. 同一轮的工具可以并行。** 读操作默认并行，写操作需要作者声明 `concurrent: true`。每个结果一返回就落盘，崩溃时只有尚未返回的调用存疑。各请求的完成顺序也在枚举范围内。

**5. 测试也要被测试。** 逐一拆掉 7 项安全机制，看实验室能否发现。全部能发现，其中最隐蔽的一个（第 2 次尝试被拒绝，就误以为第 1 次也没生效）在退款任务的 50,312 条双故障计划中**只有 1 条**能触发。

设计细节与取舍见 [docs/DESIGN.md](docs/DESIGN.md)，代码导读与面试问答见 [docs/INTERVIEW.md](docs/INTERVIEW.md)。

## 用法

```ts
const rt = new Runtime({
  store: new SqliteStore("agent.db"),
  model: openAICompat({ baseUrl, model, apiKey }),
  tools: [{
    name: "refund", description: "退款", parameters: { type: "object" },
    contract: { kind: "idempotent", keyTtlMs: 86_400_000, settleMs: 60_000 },
    needsApproval: (a) => Number(a.cents) > 10_000,
    execute: async (args, { key, signal }) => pay.refund(args, { idempotencyKey: key, signal }),
  }],
});
const id = rt.start("给订单 A17 退款");
await rt.run(id);   // completed | failed | waiting（等人）| busy | fenced
```

MCP 工具用 `McpClient.connect({ command, args, contracts })` 接入。没有声明契约的一律按 `opaque` 处理，因为规范要求把服务端自报的注解视为不可信。
轨迹可用 `ratchet trace <任务>` 导出为 OTLP/JSON，属性遵循 OpenTelemetry GenAI 语义约定。

## 局限

- 安全性依赖契约属实。`settleMs` 填小了，或服务端没有真正去重，保证就不成立。
- 模拟器检验的是有界的故障计划，不是数学证明。停顿长度在多故障穷举时是抽样的。
- 没有考虑网络把同一请求投递两次的情况：对 `opaque` 工具，这在客户端无法避免。
- 模拟和测试用的是脚本模型；真实模型接口只针对本地模拟服务测试过。
- SQLite 适合单机多进程，不适合跨机器。
- `SIGKILL` 测试覆盖进程崩溃，没有覆盖整机断电。

## 许可

MIT
