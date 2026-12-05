export const SQL_CLASS = Object.freeze({
  READ: 'read',
  LOCKING_READ: 'locking_read',
  WRITE: 'write',
  DDL: 'ddl',
  UNKNOWN: 'unknown',
});

export const ISOLATION_LEVEL = Object.freeze({
  READ_UNCOMMITTED: 'READ UNCOMMITTED',
  READ_COMMITTED: 'READ COMMITTED',
  REPEATABLE_READ: 'REPEATABLE READ',
  SERIALIZABLE: 'SERIALIZABLE',
});

export const FAILURE_KIND = Object.freeze({
  DECODE_FAILURE: 'decode_failure',
  DEADLOCK: 'deadlock',
  SERIALIZATION_CONFLICT: 'serialization_conflict',
  COMMIT_UNKNOWN: 'commit_unknown',
  LOCK_TIMEOUT: 'lock_timeout',
  OTHER: 'other',
  UNKNOWN: 'unknown',
});

export const DECISION = Object.freeze({
  RETRY: 'retry',
  RETRY_IDEMPOTENT: 'retry_idempotent',
  REQUEUE_STALE_READONLY: 'requeue_stale_readonly',
  RECONCILE_THEN_RETRY: 'reconcile_then_retry',
  BLOCKED_SIDE_EFFECTS: 'blocked_side_effects',
  DO_NOT_RETRY: 'do_not_retry',
  RETRY_EXHAUSTED: 'retry_exhausted',
  ALREADY_COMMITTED: 'already_committed',
  MANUAL_REVIEW: 'manual_review',
});

export const SIDE_EFFECT_STATUS = Object.freeze({
  PLANNED: 'planned',
  PENDING: 'pending',
  EXECUTED: 'executed',
  SUCCEEDED: 'succeeded',
  FAILED: 'failed',
  UNKNOWN: 'unknown',
});

export const RECOVERY_ACTION = Object.freeze({
  RECONCILE_COMMIT: 'reconcile_commit_outcome',
  VERIFY_COMMIT_SKIP: 'verify_commit_and_skip_retry',
  HARDEN_IDEMPOTENCY: 'harden_side_effect_idempotency',
  MOVE_AFTER_COMMIT: 'move_side_effect_after_commit',
  RECONCILE_SIDE_EFFECT: 'reconcile_side_effect_outcome',
  COMPENSATE_DUPLICATE: 'compensate_duplicate_side_effect',
  FIX_DECODER: 'fix_decode_failure_and_quarantine',
  MAKE_DDL_IDEMPOTENT: 'make_ddl_idempotent',
  DEAD_LETTER_ESCALATE: 'dead_letter_and_escalate',
  REQUEUE_STALE_READONLY: 'requeue_stale_readonly',
  SCHEDULE_BACKOFF_RETRY: 'schedule_backoff_retry',
  REDUCE_LOCK_CONTENTION: 'reduce_lock_contention',
  CLASSIFY_MANUALLY: 'classify_failure_manually',
});

export const DEFAULT_POLICY = Object.freeze({
  maxAttempts: 3,
  baseDelayMs: 100,
  maxDelayMs: 5000,
  jitterRatio: 0.25,
  staleReadonlyAfterMs: 60 * 60 * 1000,
});

export const FAILURE_KIND_LABELS = Object.freeze({
  [FAILURE_KIND.DECODE_FAILURE]: '解码失败（结果/协议解码）',
  [FAILURE_KIND.DEADLOCK]: '死锁',
  [FAILURE_KIND.SERIALIZATION_CONFLICT]: '序列化冲突',
  [FAILURE_KIND.COMMIT_UNKNOWN]: '提交结果未知',
  [FAILURE_KIND.LOCK_TIMEOUT]: '锁等待超时',
  [FAILURE_KIND.OTHER]: '其他已识别错误',
  [FAILURE_KIND.UNKNOWN]: '未分类错误',
});

export const DECISION_LABELS = Object.freeze({
  [DECISION.RETRY]: '可以重试（退避后整事务重试）',
  [DECISION.RETRY_IDEMPOTENT]: '可以重试（副作用已幂等保护）',
  [DECISION.REQUEUE_STALE_READONLY]: '只读请求长期饥饿，立即重新入队',
  [DECISION.RECONCILE_THEN_RETRY]: '先核对结果，再决定是否重试',
  [DECISION.BLOCKED_SIDE_EFFECTS]: '禁止盲目重试（存在重复副作用风险）',
  [DECISION.DO_NOT_RETRY]: '不可重试（确定性失败/非幂等 DDL）',
  [DECISION.RETRY_EXHAUSTED]: '重试预算耗尽，进入死信/升级',
  [DECISION.ALREADY_COMMITTED]: '事务确认已提交，跳过重试',
  [DECISION.MANUAL_REVIEW]: '无法自动判定，转人工',
});

export const RETRYABLE_DECISIONS = Object.freeze(new Set([
  DECISION.RETRY,
  DECISION.RETRY_IDEMPOTENT,
  DECISION.REQUEUE_STALE_READONLY,
]));
