import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  DECISION,
  RECOVERY_ACTION,
  backoffDelayMs,
  evaluateBatch,
  evaluateCase,
  formatReport,
  TransactionRetryValidator,
} from '../src/index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(HERE, '..');
const NOW = '2026-12-06T12:00:00+08:00';
const OPTIONS = { now: NOW, policy: { jitterRatio: 0 } };

function baseCase(overrides = {}) {
  return {
    id: 'tx-test',
    description: 'test transaction',
    sql: 'UPDATE accounts SET balance = balance - 1 WHERE id = 1',
    isolationLevel: 'READ COMMITTED',
    readSet: ['accounts:1'],
    writeSet: ['accounts:1'],
    sideEffects: [],
    error: { code: '40001', stage: 'execute', message: 'serialization conflict' },
    retryRecords: [],
    ...overrides,
  };
}

test('退避序列为指数增长并受 maxDelayMs 封顶', () => {
  const policy = { baseDelayMs: 100, maxDelayMs: 5000, jitterRatio: 0 };
  assert.equal(backoffDelayMs(1, policy), 100);
  assert.equal(backoffDelayMs(2, policy), 200);
  assert.equal(backoffDelayMs(3, policy), 400);
  assert.equal(backoffDelayMs(10, policy), 5000);
});

test('纯只读 SELECT 遭遇序列化冲突：允许重试并给出首次退避', () => {
  const decision = evaluateCase(baseCase({
    id: 'ro-fresh',
    sql: 'SELECT * FROM events WHERE day = \'2026-12-06\'',
    sqlClass: 'read',
    writeSet: [],
    error: { code: '40001', stage: 'execute' },
  }), OPTIONS);

  assert.equal(decision.sqlClass, 'read');
  assert.equal(decision.decision, DECISION.RETRY);
  assert.equal(decision.retryable, true);
  assert.equal(decision.nextDelayMs, 100);
  assert.equal(decision.failure.kind, 'serialization_conflict');
  assert.ok(decision.recoveryActions.some((a) => a.code === RECOVERY_ACTION.SCHEDULE_BACKOFF_RETRY));
});

test('MySQL 死锁 1213 且无副作用：整事务可重试', () => {
  const decision = evaluateCase(baseCase({
    id: 'deadlock-clean',
    error: { code: 1213, stage: 'execute', message: 'Deadlock found' },
  }), OPTIONS);
  assert.equal(decision.failure.kind, 'deadlock');
  assert.equal(decision.decision, DECISION.RETRY);
  assert.equal(decision.retryable, true);
});

test('误重试拦截：解码失败是确定性错误，绝不自动重试', () => {
  const decision = evaluateCase(baseCase({
    id: 'decode-poison',
    sql: 'SELECT payload FROM events WHERE id = 42',
    sqlClass: 'read',
    writeSet: [],
    error: { code: 'DECODE_FAILURE', stage: 'decode', message: 'invalid UTF-8 sequence' },
  }), OPTIONS);

  assert.equal(decision.decision, DECISION.DO_NOT_RETRY);
  assert.equal(decision.retryable, false);
  assert.equal(decision.nextDelayMs, null);
  assert.ok(decision.reasonCodes.includes('decode_failure_deterministic'));
  assert.ok(decision.recoveryActions.some((a) => a.code === RECOVERY_ACTION.FIX_DECODER));
});

test('误重试拦截：COMMIT 未知时必须先对账，不能直接重试整事务', () => {
  const decision = evaluateCase(baseCase({
    id: 'commit-unknown',
    error: { code: 'ECONNRESET', stage: 'commit', message: 'reset during COMMIT ack' },
  }), OPTIONS);

  assert.equal(decision.failure.kind, 'commit_unknown');
  assert.equal(decision.decision, DECISION.RECONCILE_THEN_RETRY);
  assert.equal(decision.retryable, false);
  assert.equal(decision.awaitingReconciliation, true);
  assert.ok(decision.recoveryActions.some((a) => a.code === RECOVERY_ACTION.RECONCILE_COMMIT));
});

test('幂等分支：提交核对为 committed 时跳过重试', () => {
  const decision = evaluateCase(baseCase({
    id: 'commit-committed',
    error: { code: 'COMMIT_UNKNOWN', stage: 'commit' },
    reconciliation: { outcome: 'committed', source: 'read-only probe' },
  }), OPTIONS);

  assert.equal(decision.decision, DECISION.ALREADY_COMMITTED);
  assert.equal(decision.retryable, false);
  assert.ok(decision.recoveryActions.some((a) => a.code === RECOVERY_ACTION.VERIFY_COMMIT_SKIP));
});

test('幂等分支：提交核对为 not_committed 后放行重试', () => {
  const decision = evaluateCase(baseCase({
    id: 'commit-not-committed',
    error: { code: 'ECONNRESET', stage: 'commit' },
    reconciliation: { outcome: 'not_committed', source: 'row state probe' },
  }), OPTIONS);

  assert.equal(decision.decision, DECISION.RETRY);
  assert.equal(decision.retryable, true);
  assert.equal(decision.nextDelayMs, 100);
});

test('误重试拦截：已执行且无幂等保护的副作用会在整事务重试时重复', () => {
  const decision = evaluateCase(baseCase({
    id: 'payment-duplicate-risk',
    sideEffects: [{
      id: 'se-charge',
      type: 'payment',
      target: 'payment-gateway',
      operation: 'charge',
      status: 'executed',
      idempotent: false,
      at: '2026-12-06T11:58:10+08:00',
    }],
    error: { code: '40001', stage: 'execute' },
  }), OPTIONS);

  assert.equal(decision.decision, DECISION.BLOCKED_SIDE_EFFECTS);
  assert.equal(decision.retryable, false);
  assert.equal(decision.duplicateSideEffects.length, 1);
  const record = decision.duplicateSideEffects[0];
  assert.equal(record.risk, 'would_duplicate_on_whole_transaction_retry');
  assert.equal(record.sideEffectId, 'se-charge');
  assert.equal(record.idempotencyKey, null);
  assert.ok(decision.recoveryActions.some((a) => a.code === RECOVERY_ACTION.HARDEN_IDEMPOTENCY));
  assert.ok(decision.recoveryActions.some((a) => a.code === RECOVERY_ACTION.MOVE_AFTER_COMMIT));
});

test('幂等分支：带稳定幂等键的已执行副作用不构成重复风险，允许 retry_idempotent', () => {
  const decision = evaluateCase(baseCase({
    id: 'idempotent-effects',
    sideEffects: [
      { id: 'se-mq', type: 'message_queue', target: 'mq', operation: 'publish', status: 'executed', idempotencyKey: 'evt-1' },
      { id: 'se-audit', type: 'audit', operation: 'append', status: 'executed', idempotent: true },
      { id: 'se-email', type: 'email', operation: 'send', status: 'planned' },
    ],
    error: { code: 'SERIALIZATION_CONFLICT' },
    retryRecords: [{ attempt: 1, at: '2026-12-06T11:59:00+08:00', outcome: 'failed' }],
  }), OPTIONS);

  assert.equal(decision.decision, DECISION.RETRY_IDEMPOTENT);
  assert.equal(decision.retryable, true);
  assert.equal(decision.duplicateSideEffects.length, 0);
  assert.deepEqual(decision.safety.protectedSideEffectIds, ['se-mq', 'se-audit']);
  assert.equal(decision.attempt.number, 2);
  assert.equal(decision.nextDelayMs, 200);
});

test('副作用状态未知时先对账，不直接重试', () => {
  const decision = evaluateCase(baseCase({
    id: 'side-effect-unknown',
    sideEffects: [{
      id: 'se-http',
      type: 'http',
      target: 'inventory-api',
      operation: 'reserve',
      status: 'unknown',
      idempotencyKey: 'reserve-9',
    }],
  }), OPTIONS);

  assert.equal(decision.decision, DECISION.RECONCILE_THEN_RETRY);
  assert.equal(decision.retryable, false);
  assert.ok(decision.duplicateSideEffects.some((r) => r.risk === 'outcome_unknown_may_duplicate'));
  assert.ok(decision.recoveryActions.some((a) => a.code === RECOVERY_ACTION.RECONCILE_SIDE_EFFECT));
});

test('同一逻辑副作用多次执行会被识别为 already_duplicated 并给出补偿动作', () => {
  const decision = evaluateCase(baseCase({
    id: 'already-duped',
    sideEffects: [
      { id: 'se-call-1', type: 'payment', target: 'gw', operation: 'charge', status: 'executed', at: '2026-12-06T11:00:00+08:00' },
      { id: 'se-call-2', type: 'payment', target: 'gw', operation: 'charge', status: 'executed', at: '2026-12-06T11:01:00+08:00' },
    ],
  }), OPTIONS);

  assert.ok(decision.duplicateSideEffects.some((r) => r.risk === 'already_duplicated' && r.count === 2));
  assert.ok(decision.recoveryActions.some((a) => a.code === RECOVERY_ACTION.COMPENSATE_DUPLICATE));
  assert.equal(decision.decision, DECISION.BLOCKED_SIDE_EFFECTS);
});

test('长期未重试的纯只读请求被标记为饥饿并立即重新入队（delay=0）', () => {
  const decision = evaluateCase(baseCase({
    id: 'readonly-starved',
    sql: 'SELECT COUNT(*) FROM analytics.events WHERE day = \'2026-12-05\'',
    sqlClass: 'read',
    writeSet: [],
    error: { code: '40001', stage: 'execute', at: '2026-12-06T09:00:00+08:00' },
  }), OPTIONS);

  assert.equal(decision.decision, DECISION.REQUEUE_STALE_READONLY);
  assert.equal(decision.retryable, true);
  assert.equal(decision.nextDelayMs, 0);
  assert.ok(decision.staleReadonly);
  assert.equal(decision.staleReadonly.ageMs, 3 * 60 * 60 * 1000);
  assert.ok(decision.recoveryActions.some((a) => a.code === RECOVERY_ACTION.REQUEUE_STALE_READONLY));
});

test('刚失败的只读请求不算饥饿，按正常退避重试', () => {
  const decision = evaluateCase(baseCase({
    id: 'readonly-fresh',
    sqlClass: 'read',
    writeSet: [],
    error: { code: '40001', at: NOW },
  }), OPTIONS);
  assert.equal(decision.decision, DECISION.RETRY);
  assert.equal(decision.staleReadonly, null);
  assert.equal(decision.nextDelayMs, 100);
});

test('饥饿规则只适用于无写集只读事务，旧的写事务仍走普通退避', () => {
  const decision = evaluateCase(baseCase({
    id: 'write-old',
    error: { code: '40001', at: '2026-12-06T09:00:00+08:00' },
  }), OPTIONS);
  assert.equal(decision.staleReadonly, null);
  assert.equal(decision.decision, DECISION.RETRY);
  assert.equal(decision.nextDelayMs, 100);
});

test('重试预算耗尽后判定 retry_exhausted 并要求死信升级', () => {
  const decision = evaluateCase(baseCase({
    id: 'budget-out',
    error: { code: '40P01', stage: 'execute' },
    retryRecords: [
      { attempt: 1, at: '2026-12-06T11:52:00+08:00', outcome: 'failed', kind: 'deadlock', delayMs: 100 },
      { attempt: 2, at: '2026-12-06T11:52:20+08:00', outcome: 'failed', kind: 'deadlock', delayMs: 200 },
    ],
  }), OPTIONS);

  assert.equal(decision.attempt.number, 3);
  assert.equal(decision.attempt.budgetExhausted, true);
  assert.equal(decision.decision, DECISION.RETRY_EXHAUSTED);
  assert.equal(decision.retryable, false);
  assert.ok(decision.recoveryActions.some((a) => a.code === RECOVERY_ACTION.DEAD_LETTER_ESCALATE));
});

test('非幂等 DDL 被拦截；带 IF NOT EXISTS 的 DDL 可重试', () => {
  const plain = evaluateCase(baseCase({
    id: 'ddl-plain',
    sql: 'CREATE TABLE metrics_2026_12_06 (id BIGINT PRIMARY KEY)',
    writeSet: [],
    error: { code: '40P01' },
  }), OPTIONS);
  assert.equal(plain.sqlClass, 'ddl');
  assert.equal(plain.safety.idempotentDdl, false);
  assert.equal(plain.decision, DECISION.DO_NOT_RETRY);
  assert.ok(plain.reasonCodes.includes('non_idempotent_ddl'));
  assert.ok(plain.recoveryActions.some((a) => a.code === RECOVERY_ACTION.MAKE_DDL_IDEMPOTENT));

  const guarded = evaluateCase(baseCase({
    id: 'ddl-guarded',
    sql: 'CREATE TABLE IF NOT EXISTS metrics_2026_12_06 (id BIGINT PRIMARY KEY)',
    writeSet: [],
    error: { code: '40001' },
  }), OPTIONS);
  assert.equal(guarded.safety.idempotentDdl, true);
  assert.equal(guarded.decision, DECISION.RETRY);
});

test('未知错误保守转人工，不自动重试', () => {
  const decision = evaluateCase(baseCase({
    id: 'mystery',
    error: { code: 'WEIRD_9000', message: 'no known pattern' },
  }), OPTIONS);
  assert.equal(decision.decision, DECISION.MANUAL_REVIEW);
  assert.equal(decision.retryable, false);
});

test('TransactionRetryValidator 类与函数式 API 行为一致', () => {
  const validator = new TransactionRetryValidator(OPTIONS);
  const decision = validator.evaluate(baseCase({ id: 'class-api' }));
  assert.equal(decision.decision, DECISION.RETRY);
  const report = validator.evaluateBatch([baseCase({ id: 'class-batch' })]);
  assert.equal(report.summary.total, 1);
});

test('批量报告聚合题目要求的三类输出与只读饥饿清单', () => {
  const payload = JSON.parse(
    readFileSync(path.join(REPO_ROOT, 'examples', 'cases.json'), 'utf8'),
  );
  const report = evaluateBatch(payload.cases, {
    now: payload.options.now,
    policy: payload.options.policy,
    rng: () => 0.5,
  });

  assert.equal(report.summary.total, 8);
  assert.equal(report.summary.retryable, 3);
  assert.equal(report.summary.nonRetryable, 5);

  const nonRetryableIds = report.nonRetryableTransactions.map((item) => item.transactionId);
  for (const id of [
    'tx-payment-serial-conflict',
    'tx-commit-unknown',
    'tx-result-decode-failure',
    'tx-retry-budget-exhausted',
    'tx-ddl-non-idempotent',
  ]) {
    assert.ok(nonRetryableIds.includes(id), `不可重试清单应包含 ${id}`);
  }

  const paymentRecords = report.duplicateSideEffects.filter(
    (record) => record.transactionId === 'tx-payment-serial-conflict',
  );
  assert.equal(paymentRecords.length, 1);
  assert.equal(paymentRecords[0].sideEffectId, 'se-payment-charge');
  assert.equal(paymentRecords[0].risk, 'would_duplicate_on_whole_transaction_retry');
  assert.equal(report.duplicateSideEffects.length, 1);

  assert.ok(report.recoveryActions.length >= 9);
  for (const action of report.recoveryActions) {
    assert.ok(action.id.startsWith('action:'));
    assert.ok(['critical', 'high', 'medium', 'low'].includes(action.priority));
    assert.ok(action.title.length > 0);
    assert.ok(Array.isArray(action.steps));
  }
  const actionCodes = new Set(report.recoveryActions.map((action) => action.code));
  for (const code of [
    RECOVERY_ACTION.HARDEN_IDEMPOTENCY,
    RECOVERY_ACTION.MOVE_AFTER_COMMIT,
    RECOVERY_ACTION.RECONCILE_COMMIT,
    RECOVERY_ACTION.FIX_DECODER,
    RECOVERY_ACTION.REQUEUE_STALE_READONLY,
    RECOVERY_ACTION.DEAD_LETTER_ESCALATE,
    RECOVERY_ACTION.MAKE_DDL_IDEMPOTENT,
    RECOVERY_ACTION.SCHEDULE_BACKOFF_RETRY,
  ]) {
    assert.ok(actionCodes.has(code), `恢复动作应包含 ${code}`);
  }

  assert.equal(report.staleReadonlyRequests.length, 1);
  assert.equal(report.staleReadonlyRequests[0].transactionId, 'tx-readonly-starved');

  const byId = Object.fromEntries(report.decisions.map((d) => [d.transactionId, d]));
  assert.equal(byId['tx-inventory-deadlock'].decision, DECISION.RETRY);
  assert.equal(byId['tx-inventory-deadlock'].nextDelayMs, 100);
  assert.equal(byId['tx-coupon-idempotent-retry'].decision, DECISION.RETRY_IDEMPOTENT);
  assert.equal(byId['tx-coupon-idempotent-retry'].nextDelayMs, 200);
  assert.equal(byId['tx-readonly-starved'].nextDelayMs, 0);
  assert.equal(byId['tx-payment-serial-conflict'].decision, DECISION.BLOCKED_SIDE_EFFECTS);
  assert.equal(byId['tx-result-decode-failure'].decision, DECISION.DO_NOT_RETRY);

  const text = formatReport(report);
  assert.match(text, /不可重试事务清单/);
  assert.match(text, /重复副作用风险清单/);
  assert.match(text, /恢复动作清单/);
  assert.match(text, /未连接任何数据库/);
});

test('批量评估对非法用例容错，不影响其他用例', () => {
  const report = evaluateBatch([
    baseCase({ id: 'valid-one' }),
    { id: 'missing-error' },
    baseCase({ id: 'valid-two', error: { code: '40P01' } }),
  ], OPTIONS);
  assert.equal(report.summary.total, 3);
  assert.equal(report.summary.evaluationErrors, 1);
  assert.equal(report.decisions[1].decision, DECISION.MANUAL_REVIEW);
  assert.ok(report.nonRetryableTransactions.some((item) => item.transactionId === 'missing-error'));
  assert.equal(report.decisions[0].decision, DECISION.RETRY);
  assert.equal(report.decisions[2].decision, DECISION.RETRY);
});

test('CLI 读取示例文件并输出 JSON 报告', () => {
  const result = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'bin', 'retry-report.js'), path.join('examples', 'cases.json'), '--json'],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.summary.total, 8);
  assert.ok(Array.isArray(report.nonRetryableTransactions));
  assert.ok(Array.isArray(report.duplicateSideEffects));
  assert.ok(Array.isArray(report.recoveryActions));
});

test('CLI 支持从 stdin 读取用例数组', () => {
  const result = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'bin', 'retry-report.js'), '--json'],
    {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      input: JSON.stringify([baseCase({ id: 'stdin-case' })]),
    },
  );
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.summary.total, 1);
  assert.equal(report.decisions[0].transactionId, 'stdin-case');
});
