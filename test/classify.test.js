import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyError } from '../src/classify.js';
import { FAILURE_KIND } from '../src/constants.js';

test('MySQL 数字错误码 1213 优先判定为死锁（即使 SQLSTATE 是 40001）', () => {
  const result = classifyError({
    code: 1213,
    sqlState: '40001',
    stage: 'execute',
    message: 'Deadlock found when trying to get lock; try restarting transaction',
  });
  assert.equal(result.kind, FAILURE_KIND.DEADLOCK);
  assert.equal(result.matchedBy, 'vendor_code');
  assert.equal(result.blindRetryable, true);
});

test('PostgreSQL SQLSTATE 40001 判定为序列化冲突', () => {
  const result = classifyError({
    code: '40001',
    message: 'could not serialize access due to read/write dependencies',
  });
  assert.equal(result.kind, FAILURE_KIND.SERIALIZATION_CONFLICT);
  assert.equal(result.matchedBy, 'sqlstate');
  assert.equal(result.blindRetryable, true);
});

test('PostgreSQL SQLSTATE 40P01 判定为死锁', () => {
  const result = classifyError({ code: '40P01', message: 'deadlock detected' });
  assert.equal(result.kind, FAILURE_KIND.DEADLOCK);
  assert.equal(result.blindRetryable, true);
});

test('MySQL 1205 判定为锁等待超时', () => {
  const result = classifyError({ code: '1205', message: 'Lock wait timeout exceeded' });
  assert.equal(result.kind, FAILURE_KIND.LOCK_TIMEOUT);
  assert.equal(result.blindRetryable, true);
});

test('规范码 DECODE_FAILURE 与 decode 阶段都能识别解码失败', () => {
  const byCode = classifyError({ code: 'DECODE_FAILURE', stage: 'decode' });
  assert.equal(byCode.kind, FAILURE_KIND.DECODE_FAILURE);
  assert.equal(byCode.blindRetryable, false);

  const byStage = classifyError({ stage: 'decode', message: 'Cannot decode row: invalid UTF-8' });
  assert.equal(byStage.kind, FAILURE_KIND.DECODE_FAILURE);
  assert.equal(byStage.matchedBy, 'stage');
});

test('COMMIT 阶段的连接重置判定为提交未知', () => {
  const result = classifyError({
    code: 'ECONNRESET',
    stage: 'commit',
    message: 'read ECONNRESET while waiting for COMMIT acknowledgement',
  });
  assert.equal(result.kind, FAILURE_KIND.COMMIT_UNKNOWN);
  assert.equal(result.requiresReconciliation, true);
  assert.equal(result.blindRetryable, false);
});

test('消息特征也能识别提交未知', () => {
  const result = classifyError({
    stage: 'execute',
    message: 'COMMIT failed: outcome unknown because connection was reset',
  });
  assert.equal(result.kind, FAILURE_KIND.COMMIT_UNKNOWN);
  assert.equal(result.matchedBy, 'message');
});

test('执行阶段的连接错误保守归为 other，不冒充提交未知', () => {
  const result = classifyError({ code: 'ECONNRESET', stage: 'execute' });
  assert.equal(result.kind, FAILURE_KIND.OTHER);
  assert.equal(result.blindRetryable, false);
});

test('无法识别的错误回落为 unknown', () => {
  const result = classifyError({ code: 'WHATEVER_999', message: 'something unexpected' });
  assert.equal(result.kind, FAILURE_KIND.UNKNOWN);
  assert.equal(result.matchedBy, 'default');
  assert.equal(result.blindRetryable, false);
  assert.equal(classifyError(null).kind, FAILURE_KIND.UNKNOWN);
});
