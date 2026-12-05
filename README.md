# database-serialization-retry-eligibility-validator

面向 Node.js 24.16.0 的**事务重试资格判定器**。它不连接数据库、不执行 SQL、不发起任何网络请求，只根据输入的 SQL 类别、读集、写集、外部副作用、错误码、隔离级别与重试记录，判断每一次失败是否允许重试，并产出：

- 不可重试 / 需先核对的事务清单；
- 整事务重试会造成的重复副作用清单；
- 每个问题对应的恢复动作（幂等键、发件箱、提交对账、补偿、死信等）。

## 为什么需要它

序列化冲突（SQLSTATE `40001`）、死锁（MySQL `1213` / PostgreSQL `40P01`）后，中间件常见做法是**从头重放整个事务**。但：

- 事务函数里可能已经调用了支付、消息、通知等外部副作用，且没有幂等键 → 整事务重试会重复扣款 / 重复发消息；
- `COMMIT` 应答丢失（连接重置、超时）属于**提交未知**，事务可能已经提交 → 盲目重试会产生重复写入；
- 结果解码失败是确定性错误 → 重试必然再次失败；
- 纯只读请求可能因为重试队列饥饿而长期没有第二次调度。

本项目把这些安全门控从中间件的“无脑重试”中剥离出来，输出可审计的判定结果。

## 快速开始

```bash
node --version   # v24.16.0（要求 Node >= 24.16.0）
node --test      # 运行 node:test 全套测试（零依赖）
npm test         # 等价于 node --test

node examples/demo.js                       # 查看 8 个典型场景的中文报告
node bin/retry-report.js examples/cases.json          # 文本报告
node bin/retry-report.js examples/cases.json --json   # JSON 报告
echo '[{"id":"t1","sql":"SELECT 1","error":{"code":"40001"}}]' \
  | node bin/retry-report.js --json
```

没有 `package-lock.json`、没有 `node_modules`、没有任何第三方依赖。

## 输入模型

每个事务用例是一个普通 JSON 对象：

| 字段 | 说明 |
| --- | --- |
| `id` | 事务唯一标识（缺失时自动生成） |
| `sql` | SQL 文本，用于在未显式给出 `sqlClass` 时推断类别 |
| `sqlClass` | `read` / `locking_read` / `write` / `ddl` / `unknown`；也接受 `SELECT`、`readonly`、`UPDATE` 等别名 |
| `isolationLevel` | `READ UNCOMMITTED` / `READ COMMITTED` / `REPEATABLE READ` / `SERIALIZABLE`（支持 `RC`、`RR` 等别名） |
| `readSet` | 读集，字符串数组或 `{ table, key }` 对象，如 `["accounts:7"]` |
| `writeSet` | 写集，同上；为空且 `sqlClass=read` 时视为纯只读 |
| `sideEffects` | 外部副作用数组，见下表 |
| `error` | 本次失败：`{ code, sqlState, stage, message, at }` |
| `retryRecords` | 此前重试记录 `[{ attempt, at, outcome, kind, delayMs }]`；当前失败序号 = 记录数 + 1（也可用 `attemptNumber` 覆盖） |
| `reconciliation` | 可选的提交核对结果 `{ outcome: 'committed' \| 'not_committed' \| 'inconclusive' }` |
| `idempotentDdl` | 可选，DDL 是否可幂等重放；缺省时从 `IF NOT EXISTS` / `IF EXISTS` / `OR REPLACE` 推断 |

`sideEffects[]` 字段：

| 字段 | 说明 |
| --- | --- |
| `id` | 副作用标识 |
| `type` / `target` / `operation` | 如 `payment` / `payment-gateway` / `charge` |
| `status` | `planned`、`pending`、`executed`（`succeeded` 同义）、`failed`、`unknown` |
| `idempotencyKey` | 稳定幂等键；存在即视为受幂等保护 |
| `idempotent` | 显式声明；缺省由是否存在幂等键推导 |
| `at` | 发生时间（ISO 或 epoch 毫秒） |

批量输入可以是用例数组，也可以是 `{ "options": { "now": "...", "policy": {...} }, "cases": [...] }`。

策略参数 `policy`：`maxAttempts`（默认 3，含首次尝试）、`baseDelayMs`（100）、`maxDelayMs`（5000）、`jitterRatio`（0.25）、`staleReadonlyAfterMs`（3600000，只读饥饿阈值）。时钟与随机源可通过 `options.now` / `options.rng` 注入，便于测试确定性。

## 失败分类矩阵

分类器 `classifyError(error)` 以错误码/SQLSTATE 为权威依据，阶段与消息特征补位：

| 失败类别 | 典型信号 | 基线是否可盲重试 | 判定后的动作 |
| --- | --- | --- | --- |
| 解码失败 `decode_failure` | 规范码 `DECODE_FAILURE`、`stage:"decode"`、非法 UTF-8/协议解码消息 | 否（确定性） | `do_not_retry`：修复解码器/隔离样本/死信 |
| 死锁 `deadlock` | MySQL `1213`（`ER_LOCK_DEADLOCK`）、PostgreSQL SQLSTATE `40P01` | 是 | `retry`：指数退避整事务重试，统一加锁顺序 |
| 序列化冲突 `serialization_conflict` | SQLSTATE `40001`（PostgreSQL 风格 `code:"40001"`、规范码 `SERIALIZATION_CONFLICT`） | 是 | `retry` / `retry_idempotent`：退避重试，保持隔离级别 |
| 提交未知 `commit_unknown` | 规范码 `COMMIT_UNKNOWN`；`stage:"commit"` 且 `ECONNRESET/ETIMEDOUT/EPIPE/08006/...`；COMMIT 结果未知消息 | 否（先对账） | `reconcile_then_retry`：只读探测/幂等台账核对，`committed` → 跳过，`not_committed` → 过门控重试 |
| 锁等待超时 `lock_timeout` | MySQL `1205`、SQLSTATE `55P03` | 是 | 退避重试 + 降低锁竞争 |
| 未分类 `unknown` / `other` | 未命中任何规则 | 否（保守） | `manual_review`：补充错误码映射与测试 |

注意 MySQL 的 `1213` 常带 SQLSTATE `40001`，分类器让**厂商数字码优先于 SQLSTATE**，因此 `1213` 准确判为死锁而不是序列化冲突。

## 重试门控顺序

`evaluateCase` 按以下优先级产出 `decision` 与 `retryable`：

1. 提交核对结果为 `committed` → `already_committed`（禁止重试）；
2. 解码失败 → `do_not_retry`；
3. 提交未知且尚未核对 → `reconcile_then_retry`；
4. 尝试次数达到 `maxAttempts` → `retry_exhausted`（死信升级）；
5. 未分类错误 → `manual_review`；
6. DDL 无幂等标记 → `do_not_retry`；
7. 存在“已执行但无幂等保护”的副作用 → `blocked_side_effects`，并列入 `duplicateSideEffects`；
8. 存在状态 `unknown` 的副作用 → `reconcile_then_retry`；
9. 纯只读且失败时间超过饥饿阈值、预算未耗尽 → `requeue_stale_readonly`（`nextDelayMs=0`）；
10. 其余可重试类别：有受保护副作用 → `retry_idempotent`，否则 `retry`，并计算指数退避 `nextDelayMs`。

所有问题（即使最终判定不可重试）都会同时输出对应的 `recoveryActions`，因此报告可直接驱动运维或中间件执行。

## 输出结构

`evaluateBatch(cases, options)` 返回：

```ts
{
  schemaVersion, generatedAt, nodeVersion,
  summary: { total, retryable, nonRetryable, byDecision, byFailureKind,
             duplicateSideEffectRecords, recoveryActions, staleReadonlyRequests, evaluationErrors },
  decisions: [ /* 每个用例的完整判定 */ ],
  nonRetryableTransactions: [ { transactionId, decision, failureKind, reasonCodes, recoveryActionIds } ],
  duplicateSideEffects: [ { transactionId, sideEffectId, risk, idempotencyKey, status, recoveryActionId } ],
  recoveryActions: [ { id, transactionId, code, priority, title, description, steps[], delayMs } ],
  staleReadonlyRequests: [ { transactionId, ageMs, thresholdMs, failedAt, nextDelayMs, actionId } ],
  evaluationErrors,
}
```

`duplicateSideEffects[].risk` 取值：

- `would_duplicate_on_whole_transaction_retry`：整事务重放会再次触发未幂等的已执行副作用；
- `outcome_unknown_may_duplicate`：副作用状态未知，需先对账；
- `already_duplicated`：同一逻辑调用已有多条执行记录（按 `type/target/operation` 聚合）。

## 代码布局

- `src/constants.js`：SQL 类别、隔离级别、失败类别、决策、恢复动作与默认策略；
- `src/classify.js`：错误码 / SQLSTATE / 阶段 / 消息分类；
- `src/model.js`：输入归一化、别名、读集写集与副作用校验；
- `src/policy.js`：门控判定、副作用重复分析、退避、批量聚合与 `TransactionRetryValidator` 类；
- `src/report.js`：中文文本报告渲染；
- `src/index.js`：统一出口；
- `bin/retry-report.js`：CLI（文件或 stdin，`--json` / `--now`）；
- `examples/cases.json`、`examples/demo.js`：题目场景的可运行样例；
- `test/classify.test.js`、`test/policy.test.js`：`node:test` 覆盖分类矩阵、误重试拦截与幂等分支。

## 数据库边界声明

本项目是一个**纯策略 / 纯函数判定库**：

- 不依赖 `mysql2`、`pg`、`better-sqlite3` 等任何数据库驱动，`package.json` 没有 `dependencies`；
- 不调用 `net` / `tls` / `http` 发起连接，不读取或写入任何数据库；
- SQL 仅作为字符串元数据参与类别推断，读集/写集/副作用均为调用方提供的描述性数据；
- 测试全部使用内存对象与 `node:test`，CLI 只读写本地 JSON 文件或标准输入输出。

它回答的是“**这次失败能不能安全重试、重试前要先做什么**”；实际的事务执行、退避调度、幂等键落地与对账由接入方的中间件完成。

## 测试覆盖

```bash
node --test
```

覆盖要点包括：四类失败的错误码映射（`1213`、`40001`、`40P01`、`DECODE_FAILURE`、`ECONNRESET@commit`）、解码失败不重试、提交未知先对账及 `committed/not_committed` 两个幂等分支、无幂等键副作用拦截、幂等键放行 `retry_idempotent`、未知副作用对账、只读饥饿立即重入队、预算耗尽、非幂等 DDL 拦截、批量三类输出聚合、非法用例容错与 CLI 冒烟。
