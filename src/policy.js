import { classifyError } from './classify.js';
import {
  DECISION,
  DECISION_LABELS,
  FAILURE_KIND,
  FAILURE_KIND_LABELS,
  ISOLATION_LEVEL,
  RECOVERY_ACTION,
  RETRYABLE_DECISIONS,
  SQL_CLASS,
} from './constants.js';
import { normalizeCase, ValidationError } from './model.js';

const SLUG_RE = /[^a-z0-9]+/g;

export function slugify(value) {
  const slug = String(value ?? '').toLowerCase().replace(SLUG_RE, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  return slug || 'item';
}

export function actionId(transactionId, code, targetId = null) {
  return `action:${slugify(transactionId)}:${code}${targetId ? `:${slugify(targetId)}` : ''}`;
}

/**
 * Exponential backoff with optional symmetric multiplicative jitter.
 * `attemptNumber` is the ordinal of the failed attempt (1 = first failure).
 */
export function backoffDelayMs(attemptNumber, policy, rng = Math.random) {
  const safeAttempt = Math.max(1, Math.floor(attemptNumber));
  const exponential = Math.min(
    policy.maxDelayMs,
    policy.baseDelayMs * 2 ** (safeAttempt - 1),
  );
  const jitterRatio = policy.jitterRatio ?? 0;
  const jitter = jitterRatio > 0 ? exponential * (rng() * 2 - 1) * jitterRatio : 0;
  return Math.max(0, Math.round(exponential + jitter));
}

/**
 * Split side effects into safety buckets and detect repeated logical calls.
 */
export function analyzeSideEffects(sideEffects) {
  const executedProtected = [];
  const executedUnprotected = [];
  const outcomeUnknown = [];
  const notExecuted = [];

  for (const effect of sideEffects) {
    if (effect.outcomeUnknown) {
      outcomeUnknown.push(effect);
    } else if (effect.executed) {
      if (effect.idempotent) executedProtected.push(effect);
      else executedUnprotected.push(effect);
    } else {
      notExecuted.push(effect);
    }
  }

  const logicalGroups = new Map();
  for (const effect of sideEffects) {
    if (effect.executed && !effect.idempotencyKey) {
      const key = `${effect.type}\u0000${effect.target ?? ''}\u0000${effect.operation ?? ''}`;
      if (!logicalGroups.has(key)) logicalGroups.set(key, []);
      logicalGroups.get(key).push(effect);
    }
  }
  const repeatedGroups = [...logicalGroups.values()].filter((group) => group.length > 1);

  return { executedProtected, executedUnprotected, outcomeUnknown, notExecuted, repeatedGroups };
}

function isolationGuidance(input) {
  const tips = [];
  if (input.isolation === ISOLATION_LEVEL.SERIALIZABLE
    && input.classification.kind === FAILURE_KIND.SERIALIZATION_CONFLICT) {
    tips.push('SERIALIZABLE 下序列化冲突是预期检查结果：回滚后整事务重试是标准恢复路径，保持同一隔离级别。');
  }
  if (input.classification.kind === FAILURE_KIND.DEADLOCK) {
    tips.push('死锁通常来自相反的加锁顺序：重试时统一加锁顺序并缩短事务。');
  }
  if (input.isolation === ISOLATION_LEVEL.READ_UNCOMMITTED) {
    tips.push('READ UNCOMMITTED 允许脏读，重试判定不会消除该隔离级别的语义风险。');
  }
  if (input.sqlClass === SQL_CLASS.LOCKING_READ) {
    tips.push('锁定读持有行锁，应与后续写操作放在同一个短事务内。');
  }
  if (input.isolationKnown === false) {
    tips.push(`隔离级别 "${input.isolation}" 不在已知枚举中，按通用规则判定。`);
  }
  return tips;
}

function buildDuplicateRecords(input, analysis) {
  const records = [];

  for (const effect of analysis.executedUnprotected) {
    records.push({
      transactionId: input.id,
      sideEffectId: effect.id,
      type: effect.type,
      target: effect.target,
      operation: effect.operation,
      idempotencyKey: null,
      status: effect.status,
      producedAt: effect.atMs ? new Date(effect.atMs).toISOString() : null,
      risk: 'would_duplicate_on_whole_transaction_retry',
      detail: effect.detail,
      recoveryActionId: actionId(input.id, RECOVERY_ACTION.HARDEN_IDEMPOTENCY, effect.id),
    });
  }

  for (const effect of analysis.outcomeUnknown) {
    records.push({
      transactionId: input.id,
      sideEffectId: effect.id,
      type: effect.type,
      target: effect.target,
      operation: effect.operation,
      idempotencyKey: effect.idempotencyKey,
      status: effect.status,
      producedAt: effect.atMs ? new Date(effect.atMs).toISOString() : null,
      risk: 'outcome_unknown_may_duplicate',
      detail: effect.detail,
      recoveryActionId: actionId(input.id, RECOVERY_ACTION.RECONCILE_SIDE_EFFECT, effect.id),
    });
  }

  for (const group of analysis.repeatedGroups) {
    const first = group[0];
    records.push({
      transactionId: input.id,
      sideEffectId: null,
      groupKey: `${first.type}:${first.target ?? ''}:${first.operation ?? ''}`,
      sideEffectIds: group.map((effect) => effect.id),
      type: first.type,
      target: first.target,
      operation: first.operation,
      idempotencyKey: null,
      status: 'executed',
      count: group.length,
      risk: 'already_duplicated',
      recoveryActionId: actionId(input.id, RECOVERY_ACTION.COMPENSATE_DUPLICATE),
    });
  }

  return records;
}

function makeAction(input, { code, priority, title, target = null, description, steps = [], delayMs = null }) {
  return {
    id: actionId(input.id, code, target),
    transactionId: input.id,
    code,
    priority,
    title,
    target,
    description,
    steps,
    delayMs,
  };
}

function errorDecisionFallback(rawCase, error, options) {
  const id = rawCase?.id ?? rawCase?.transactionId ?? 'invalid-case';
  const nowMs = Number.isFinite(Date.parse(options?.now ?? '')) ? Date.parse(options.now) : Date.now();
  return {
    transactionId: String(id),
    description: rawCase?.description ?? null,
    evaluatedAt: new Date(nowMs).toISOString(),
    sqlClass: SQL_CLASS.UNKNOWN,
    isolationLevel: null,
    readSet: [],
    writeSet: [],
    failure: {
      kind: FAILURE_KIND.UNKNOWN,
      kindLabel: FAILURE_KIND_LABELS[FAILURE_KIND.UNKNOWN],
      code: rawCase?.error?.code ?? null,
      sqlState: rawCase?.error?.sqlState ?? null,
      stage: rawCase?.error?.stage ?? null,
      matchedBy: 'validation',
      explanation: `输入用例无法解析: ${error.message}`,
      blindRetryable: false,
      requiresReconciliation: false,
    },
    attempt: { number: 1, maxAttempts: options?.policy?.maxAttempts ?? 3, priorRetries: 0, budgetExhausted: false },
    timing: { failedAt: new Date(nowMs).toISOString(), ageMs: 0 },
    safety: {
      readOnly: false,
      hasWriteSet: false,
      sideEffectCounts: { total: 0, executedProtected: 0, executedUnprotected: 0, outcomeUnknown: 0, notExecuted: 0 },
      unprotectedExecutedSideEffectIds: [],
      unknownOutcomeSideEffectIds: [],
      protectedSideEffectIds: [],
      commitReconciliation: null,
      idempotentDdl: false,
    },
    staleReadonly: null,
    decision: DECISION.MANUAL_REVIEW,
    decisionLabel: DECISION_LABELS[DECISION.MANUAL_REVIEW],
    retryable: false,
    awaitingReconciliation: false,
    reasonCodes: ['input_validation_error'],
    reasons: [{ code: 'input_validation_error', severity: 'critical', message: error.message }],
    nextDelayMs: null,
    duplicateSideEffects: [],
    recoveryActions: [{
      id: actionId(String(id), RECOVERY_ACTION.CLASSIFY_MANUALLY),
      transactionId: String(id),
      code: RECOVERY_ACTION.CLASSIFY_MANUALLY,
      priority: 'critical',
      title: '修正输入后重新判定',
      target: 'case-input',
      description: `用例未通过归一化校验：${error.message}`,
      steps: ['核对必填字段与枚举值', '修正后重新提交判定'],
      delayMs: null,
    }],
    validationError: { name: error.name, message: error.message },
  };
}

/**
 * Adjudicate a single failed transaction attempt.
 *
 * @param {object} rawCase transaction case (see README for the schema)
 * @param {object} [options]
 * @param {number|string|Date} [options.now] evaluation clock
 * @param {object} [options.policy] policy overrides
 * @param {() => number} [options.rng] injectable random source for jitter
 * @returns {object} decision with retryable flag, gates, duplicates and actions
 */
export function evaluateCase(rawCase, options = {}) {
  const input = normalizeCase(rawCase, options);
  const failure = input.classification;
  const rng = typeof options.rng === 'function' ? options.rng : Math.random;

  const attemptsMade = input.attemptNumber;
  const budgetExhausted = attemptsMade >= input.policy.maxAttempts;
  const analysis = analyzeSideEffects(input.sideEffects);
  const ageMs = Math.max(0, input.nowMs - input.errorAtMs);
  const isReadOnly = input.sqlClass === SQL_CLASS.READ;
  const hasWriteSet = input.writeSet.length > 0;
  const ddlNonIdempotent = input.sqlClass === SQL_CLASS.DDL && !input.idempotentDdl;
  const reconciliationOutcome = input.reconciliation?.outcome ?? null;
  const commitCleared = failure.kind === FAILURE_KIND.COMMIT_UNKNOWN
    && reconciliationOutcome === 'not_committed';

  const staleReadonly = isReadOnly
    && !hasWriteSet
    && analysis.executedUnprotected.length === 0
    && analysis.outcomeUnknown.length === 0
    && ageMs >= input.policy.staleReadonlyAfterMs
    && !budgetExhausted;

  const reasonCodes = [];
  const reasons = [];
  const addReason = (code, severity, message) => {
    reasonCodes.push(code);
    reasons.push({ code, severity, message });
  };

  const duplicateSideEffects = buildDuplicateRecords(input, analysis);
  const recoveryActions = [];

  for (const record of duplicateSideEffects) {
    if (record.risk === 'would_duplicate_on_whole_transaction_retry') {
      addReason(
        'unprotected_executed_side_effect',
        'critical',
        `副作用 ${record.sideEffectId} (${record.type}${record.target ? `@${record.target}` : ''}) 已执行且无幂等保护，整事务重放会产生重复调用`,
      );
      recoveryActions.push(makeAction(input, {
        code: RECOVERY_ACTION.HARDEN_IDEMPOTENCY,
        priority: 'critical',
        target: record.sideEffectId,
        title: `为副作用 ${record.sideEffectId} 接入幂等键`,
        description: '用事务 ID + 副作用 ID 派生稳定 Idempotency-Key，下游按 key 去重；重试时重复调用只会命中同一结果。',
        steps: [
          '为该外部调用生成稳定幂等键（如 txnId + ":" + sideEffectId）',
          '下游服务对幂等键做唯一约束/去重表',
          '重试时携带同一幂等键，禁止每次生成新键',
        ],
      }));
      recoveryActions.push(makeAction(input, {
        code: RECOVERY_ACTION.MOVE_AFTER_COMMIT,
        priority: 'high',
        target: record.sideEffectId,
        title: `将副作用 ${record.sideEffectId} 移到提交之后`,
        description: '改用事务发件箱（outbox）：事务内只写 outbox 表，提交后由中继投递外部调用，从根上避免回滚后副作用已发出。',
        steps: [
          '在同一事务内写入 outbox 记录',
          '提交成功后由 relay 投递并记录投递状态',
          '消费端仍需幂等，防止 relay 至少一次投递',
        ],
      }));
    } else if (record.risk === 'outcome_unknown_may_duplicate') {
      addReason(
        'side_effect_outcome_unknown',
        'high',
        `副作用 ${record.sideEffectId} 状态未知，直接重试可能在首次已成功时重复执行`,
      );
      recoveryActions.push(makeAction(input, {
        code: RECOVERY_ACTION.RECONCILE_SIDE_EFFECT,
        priority: 'critical',
        target: record.sideEffectId,
        title: `核对副作用 ${record.sideEffectId} 的真实结果`,
        description: record.idempotencyKey
          ? `携带幂等键 ${record.idempotencyKey} 向依赖方查询/重放查询，确认首次调用是否生效。`
          : '缺少幂等键，需按请求 trace/业务单号向依赖方对账确认。',
        steps: [
          record.idempotencyKey ? `用幂等键 ${record.idempotencyKey} 查询下游记录` : '用 traceId/业务单号查询下游',
          '已生效则跳过该副作用；未生效才允许随事务重试',
        ],
      }));
    } else if (record.risk === 'already_duplicated') {
      addReason(
        'duplicate_side_effect_observed',
        'critical',
        `同一逻辑副作用 ${record.groupKey} 已出现 ${record.count} 次执行记录 (${record.sideEffectIds.join(', ')})`,
      );
      recoveryActions.push(makeAction(input, {
        code: RECOVERY_ACTION.COMPENSATE_DUPLICATE,
        priority: 'critical',
        target: record.groupKey,
        title: `补偿已重复的副作用 ${record.groupKey}`,
        description: '检测到同一逻辑调用被执行多次，需要按业务语义退款/冲正/撤回，并补上幂等键防止再次发生。',
        steps: ['比对下游流水确认重复笔数', '执行退款/冲正/撤回等补偿动作', '为后续调用接入幂等键或 outbox'],
      }));
    }
  }

  if (failure.kind === FAILURE_KIND.DECODE_FAILURE) {
    addReason('decode_failure_deterministic', 'critical', failure.explanation);
    recoveryActions.push(makeAction(input, {
      code: RECOVERY_ACTION.FIX_DECODER,
      priority: 'critical',
      target: 'result-decoder',
      title: '修复解码失败并隔离样本',
      description: '解码失败是确定性错误：同样的结果再次解码仍会失败，自动重试整事务没有意义。保留出错样本，修复列类型/字符集/协议解码后人工重放。',
      steps: ['保存错误样本与原始字节/行数据', '核对表结构、字符集与客户端解码实现', '修复后通过人工/受控任务重放，当前失败进入死信'],
    }));
  }

  if (failure.kind === FAILURE_KIND.COMMIT_UNKNOWN) {
    if (reconciliationOutcome === 'committed') {
      addReason('commit_confirmed_committed', 'critical', '提交核对结果为 committed：事务实际已提交');
      recoveryActions.push(makeAction(input, {
        code: RECOVERY_ACTION.VERIFY_COMMIT_SKIP,
        priority: 'critical',
        target: 'transaction-commit',
        title: '确认已提交，禁止重试并核对下游',
        description: 'COMMIT 应答丢失但核对证明提交已生效；重试会造成重复写。应跳过事务重试，并确认事务内副作用/发件箱是否需要补投。',
        steps: ['记录提交已确认结论', '检查 outbox/副作用投递状态', '如业务需要，仅补投未完成的副作用'],
      }));
    } else if (reconciliationOutcome === 'not_committed') {
      addReason('commit_confirmed_not_committed', 'medium', '提交核对结果为 not_committed：服务端未提交，可继续走安全门控');
    } else {
      addReason('commit_outcome_unknown', 'critical', failure.explanation);
      recoveryActions.push(makeAction(input, {
        code: RECOVERY_ACTION.RECONCILE_COMMIT,
        priority: 'critical',
        target: 'transaction-commit',
        title: '先核对提交结果，禁止盲目重放',
        description: 'COMMIT 发出后连接/应答故障时，事务可能已提交也可能回滚；直接重试整事务可能产生重复写入。必须先对账。',
        steps: [
          '用独立只读连接查询事务状态/提交标记或业务行当前值',
          '比对幂等台账/outbox/写集指纹判断提交是否生效',
          '结论为 committed 则跳过重试；not_committed 才进入重试门控',
        ],
      }));
    }
  }

  if (failure.kind === FAILURE_KIND.UNKNOWN || failure.kind === FAILURE_KIND.OTHER) {
    addReason('failure_unclassified', 'high', failure.explanation);
    recoveryActions.push(makeAction(input, {
      code: RECOVERY_ACTION.CLASSIFY_MANUALLY,
      priority: 'high',
      target: 'error-classification',
      title: '人工分类未识别错误',
      description: '错误码/阶段/消息均未命中已知重试类别，保守起见不自动重试；补充错误码映射后再纳入策略。',
      steps: ['收集完整错误对象与驱动版本', '判定是否瞬时/确定性/提交未知', '将新错误码加入分类表并补充测试'],
    }));
  }

  if (failure.kind === FAILURE_KIND.LOCK_TIMEOUT) {
    recoveryActions.push(makeAction(input, {
      code: RECOVERY_ACTION.REDUCE_LOCK_CONTENTION,
      priority: 'medium',
      target: 'lock-contention',
      title: '降低锁竞争后重试',
      description: '锁等待超时通常是热点行/长事务导致；退避重试之外，应缩短事务、按固定顺序加锁、拆分热点更新。',
      steps: ['检查热点行与持锁时长', '统一加锁顺序', '缩短事务或拆分批量更新'],
    }));
  }

  if (budgetExhausted) {
    addReason(
      'retry_budget_exhausted',
      'high',
      `已完成 ${attemptsMade} 次尝试，达到 maxAttempts=${input.policy.maxAttempts}，不再自动重试`,
    );
    recoveryActions.push(makeAction(input, {
      code: RECOVERY_ACTION.DEAD_LETTER_ESCALATE,
      priority: 'critical',
      target: 'retry-budget',
      title: '转入死信队列并升级处理',
      description: '重试预算耗尽仍失败；保留完整尝试记录、错误分类与副作用状态，交人工或补偿流程处理。',
      steps: ['写入死信队列并附带 retryRecords', '触发告警/值班介入', '按错误类别执行对应恢复动作'],
    }));
  }

  if (ddlNonIdempotent) {
    addReason(
      'non_idempotent_ddl',
      'high',
      `SQL class=${SQL_CLASS.DDL} 且未声明幂等标记（sqlClassSource=${input.sqlClassSource}）`,
    );
    recoveryActions.push(makeAction(input, {
      code: RECOVERY_ACTION.MAKE_DDL_IDEMPOTENT,
      priority: 'high',
      target: 'ddl-statement',
      title: '让 DDL 可安全重放',
      description: '多数数据库中 DDL 会隐式提交，失败点可能已经生效；非幂等 DDL 直接整句重试可能报错或重复变更。使用 IF NOT EXISTS / IF EXISTS / CREATE OR REPLACE，或先查元数据再执行。',
      steps: ['CREATE 加 IF NOT EXISTS，DROP 加 IF EXISTS', '或执行前查询 information_schema 判定对象是否存在', '将 DDL 与事务重试策略分开管理'],
    }));
  }

  if (staleReadonly) {
    addReason(
      'stale_readonly_starved',
      'medium',
      `只读请求失败于 ${new Date(input.errorAtMs).toISOString()}，已 ${Math.round(ageMs / 60000)} 分钟无重试，超过 ${input.policy.staleReadonlyAfterMs / 60000} 分钟阈值`,
    );
    recoveryActions.push(makeAction(input, {
      code: RECOVERY_ACTION.REQUEUE_STALE_READONLY,
      priority: 'high',
      target: 'retry-queue',
      title: '将长期未重试的只读请求立即重新入队',
      description: '纯只读、无写集、无副作用的请求不存在重复副作用风险；历史重试记录显示其长期滞留，应绕过退避立即重新调度。',
      steps: ['把该失败事件重新放入重试队列头部', '重置该请求的饥饿计时', '监控重试队列年龄，避免再次饿死'],
      delayMs: 0,
    }));
  }

  const kindAllowsRetry = failure.blindRetryable || commitCleared;

  let decision;
  if (reconciliationOutcome === 'committed') {
    decision = DECISION.ALREADY_COMMITTED;
  } else if (failure.kind === FAILURE_KIND.DECODE_FAILURE) {
    decision = DECISION.DO_NOT_RETRY;
  } else if (failure.kind === FAILURE_KIND.COMMIT_UNKNOWN && !commitCleared) {
    decision = DECISION.RECONCILE_THEN_RETRY;
  } else if (budgetExhausted) {
    decision = DECISION.RETRY_EXHAUSTED;
  } else if (failure.kind === FAILURE_KIND.UNKNOWN || failure.kind === FAILURE_KIND.OTHER) {
    decision = DECISION.MANUAL_REVIEW;
  } else if (ddlNonIdempotent) {
    decision = DECISION.DO_NOT_RETRY;
  } else if (analysis.executedUnprotected.length > 0) {
    decision = DECISION.BLOCKED_SIDE_EFFECTS;
  } else if (analysis.outcomeUnknown.length > 0) {
    decision = DECISION.RECONCILE_THEN_RETRY;
  } else if (!kindAllowsRetry) {
    decision = DECISION.MANUAL_REVIEW;
  } else if (staleReadonly) {
    decision = DECISION.REQUEUE_STALE_READONLY;
  } else if (analysis.executedProtected.length > 0) {
    decision = DECISION.RETRY_IDEMPOTENT;
  } else {
    decision = DECISION.RETRY;
  }

  let nextDelayMs = null;
  if (decision === DECISION.RETRY || decision === DECISION.RETRY_IDEMPOTENT) {
    nextDelayMs = backoffDelayMs(attemptsMade, input.policy, rng);
    recoveryActions.push(makeAction(input, {
      code: RECOVERY_ACTION.SCHEDULE_BACKOFF_RETRY,
      priority: 'low',
      target: 'transaction-retry',
      title: `按指数退避调度第 ${attemptsMade + 1} 次尝试`,
      description: `当前为第 ${attemptsMade} 次失败；下一次整事务重试建议延迟 ${nextDelayMs}ms（上限 ${input.policy.maxDelayMs}ms）。`,
      steps: ['等待 nextDelayMs 后从头执行整个事务', '保持隔离级别与 SQL 语义不变', '重试继续携带幂等键'],
      delayMs: nextDelayMs,
    }));
  } else if (decision === DECISION.REQUEUE_STALE_READONLY) {
    nextDelayMs = 0;
  }

  return {
    transactionId: input.id,
    description: input.description,
    evaluatedAt: new Date(input.nowMs).toISOString(),
    sql: input.sql,
    sqlClass: input.sqlClass,
    sqlClassSource: input.sqlClassSource,
    isolationLevel: input.isolation,
    isolationKnown: input.isolationKnown,
    isolationGuidance: isolationGuidance(input),
    readSet: input.readSet.map((ref) => ref.ref),
    writeSet: input.writeSet.map((ref) => ref.ref),
    failure: {
      kind: failure.kind,
      kindLabel: FAILURE_KIND_LABELS[failure.kind],
      code: failure.code,
      sqlState: failure.sqlState,
      stage: failure.stage,
      matchedBy: failure.matchedBy,
      explanation: failure.explanation,
      blindRetryable: failure.blindRetryable,
      requiresReconciliation: failure.requiresReconciliation,
    },
    attempt: {
      number: attemptsMade,
      maxAttempts: input.policy.maxAttempts,
      priorRetries: Math.max(0, attemptsMade - 1),
      budgetExhausted,
    },
    timing: {
      failedAt: new Date(input.errorAtMs).toISOString(),
      evaluatedAt: new Date(input.nowMs).toISOString(),
      ageMs,
    },
    safety: {
      readOnly: isReadOnly,
      hasWriteSet: hasWriteSet,
      sideEffectCounts: {
        total: input.sideEffects.length,
        executedProtected: analysis.executedProtected.length,
        executedUnprotected: analysis.executedUnprotected.length,
        outcomeUnknown: analysis.outcomeUnknown.length,
        notExecuted: analysis.notExecuted.length,
      },
      protectedSideEffectIds: analysis.executedProtected.map((effect) => effect.id),
      unprotectedExecutedSideEffectIds: analysis.executedUnprotected.map((effect) => effect.id),
      unknownOutcomeSideEffectIds: analysis.outcomeUnknown.map((effect) => effect.id),
      commitReconciliation: reconciliationOutcome,
      idempotentDdl: input.idempotentDdl,
    },
    staleReadonly: staleReadonly
      ? { ageMs, thresholdMs: input.policy.staleReadonlyAfterMs, requeueDelayMs: 0 }
      : null,
    decision,
    decisionLabel: DECISION_LABELS[decision],
    retryable: RETRYABLE_DECISIONS.has(decision),
    awaitingReconciliation: decision === DECISION.RECONCILE_THEN_RETRY,
    reasonCodes,
    reasons,
    nextDelayMs,
    duplicateSideEffects,
    recoveryActions,
  };
}

function countBy(items, keyFn) {
  return items.reduce((acc, item) => {
    const key = keyFn(item) ?? 'unknown';
    acc[key] = (acc[key] ?? 0) + 1;
    return acc;
  }, {});
}

/**
 * Evaluate a batch of failure cases and produce the aggregate report with the
 * three required outputs: non-retryable transactions, duplicate side effects
 * and recovery actions (plus stale read-only requests).
 */
export function evaluateBatch(cases, options = {}) {
  const list = Array.isArray(cases) ? cases : cases?.cases ?? [];
  if (!Array.isArray(list)) {
    throw new ValidationError('evaluateBatch 输入必须是用例数组或 { cases: [] }');
  }

  const decisions = [];
  const evaluationErrors = [];
  list.forEach((rawCase, index) => {
    try {
      decisions.push(evaluateCase(rawCase, options));
    } catch (error) {
      evaluationErrors.push({
        index,
        transactionId: rawCase?.id ?? rawCase?.transactionId ?? null,
        name: error.name,
        message: error.message,
      });
      decisions.push(errorDecisionFallback(rawCase, error, options));
    }
  });

  const nonRetryableTransactions = decisions
    .filter((decision) => !decision.retryable)
    .map((decision) => ({
      transactionId: decision.transactionId,
      description: decision.description,
      decision: decision.decision,
      decisionLabel: decision.decisionLabel,
      failureKind: decision.failure?.kind ?? 'evaluation_error',
      failureKindLabel: decision.failure?.kindLabel ?? '输入校验/评估错误',
      reasonCodes: decision.reasonCodes,
      nextDelayMs: decision.nextDelayMs,
      recoveryActionIds: decision.recoveryActions.map((action) => action.id),
    }));

  const duplicateSideEffects = decisions.flatMap((decision) => decision.duplicateSideEffects);
  const recoveryActions = decisions.flatMap((decision) => decision.recoveryActions);
  const staleReadonlyRequests = decisions
    .filter((decision) => decision.staleReadonly)
    .map((decision) => ({
      transactionId: decision.transactionId,
      ageMs: decision.staleReadonly.ageMs,
      thresholdMs: decision.staleReadonly.thresholdMs,
      failedAt: decision.timing.failedAt,
      nextDelayMs: decision.nextDelayMs,
      actionId: decision.recoveryActions
        .find((action) => action.code === RECOVERY_ACTION.REQUEUE_STALE_READONLY)?.id ?? null,
    }));

  return {
    schemaVersion: '1.0',
    generatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    summary: {
      total: decisions.length,
      retryable: decisions.filter((decision) => decision.retryable).length,
      nonRetryable: nonRetryableTransactions.length,
      byDecision: countBy(decisions, (decision) => decision.decision),
      byFailureKind: countBy(decisions, (decision) => decision.failure?.kind ?? 'evaluation_error'),
      duplicateSideEffectRecords: duplicateSideEffects.length,
      criticalDuplicateRisks: duplicateSideEffects.filter(
        (record) => record.risk === 'would_duplicate_on_whole_transaction_retry'
          || record.risk === 'already_duplicated',
      ).length,
      recoveryActions: recoveryActions.length,
      staleReadonlyRequests: staleReadonlyRequests.length,
      evaluationErrors: evaluationErrors.length,
    },
    evaluationErrors,
    decisions,
    nonRetryableTransactions,
    duplicateSideEffects,
    recoveryActions,
    staleReadonlyRequests,
  };
}

/** Convenience class matching the "validator" naming of the repository. */
export class TransactionRetryValidator {
  constructor(options = {}) {
    this.options = options;
  }

  evaluate(caseInput) {
    return evaluateCase(caseInput, this.options);
  }

  evaluateBatch(cases) {
    return evaluateBatch(cases, this.options);
  }
}

export { classifyError };
