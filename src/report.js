const PRIORITY_ORDER = { critical: 0, high: 1, medium: 2, low: 3 };

function pad(value, width) {
  return String(value ?? '').padEnd(width);
}

function formatDuration(ms) {
  if (ms === null || ms === undefined) return '-';
  if (ms < 1000) return `${ms}ms`;
  const minutes = ms / 60000;
  if (minutes < 60) return `${minutes.toFixed(1)}min`;
  return `${(minutes / 60).toFixed(1)}h`;
}

function formatDecisionLine(decision) {
  const flag = decision.retryable ? '可重试' : '不可盲目重试';
  const delay = decision.nextDelayMs === null ? '' : `，nextDelay=${decision.nextDelayMs}ms`;
  return `  ● [${decision.transactionId}] ${decision.decisionLabel}（${flag}${delay}）`;
}

function formatDecisionDetail(decision) {
  const lines = [formatDecisionLine(decision)];
  lines.push(`    SQL class=${decision.sqlClass}（来源 ${decision.sqlClassSource}） 隔离级别=${decision.isolationLevel ?? '-'} 尝试=${decision.attempt.number}/${decision.attempt.maxAttempts}`);
  lines.push(`    读集=[${decision.readSet.join(', ') || '-'}] 写集=[${decision.writeSet.join(', ') || '-'}]`);
  const failure = decision.failure;
  if (failure) {
    lines.push(`    失败分类=${failure.kindLabel} code=${failure.code ?? '-'} sqlState=${failure.sqlState ?? '-'} stage=${failure.stage ?? '-'} 匹配=${failure.matchedBy}`);
    lines.push(`    分类依据: ${failure.explanation}`);
  }
  if (decision.reasonCodes.length > 0) {
    lines.push(`    原因码: ${decision.reasonCodes.join(', ')}`);
  }
  const counts = decision.safety.sideEffectCounts;
  lines.push(`    副作用: 共 ${counts.total}，受幂等保护 ${counts.executedProtected}，未保护已执行 ${counts.executedUnprotected}，结果未知 ${counts.outcomeUnknown}，未执行 ${counts.notExecuted}`);
  for (const tip of decision.isolationGuidance ?? []) {
    lines.push(`    隔离建议: ${tip}`);
  }
  for (const action of decision.recoveryActions) {
    lines.push(`    → [${action.priority}] ${action.title} (${action.code})`);
  }
  return lines.join('\n');
}

/**
 * Render the batch report as a human-readable Chinese text report.
 * @param {object} report output of evaluateBatch
 * @returns {string}
 */
export function formatReport(report) {
  const lines = [];
  lines.push('============================================================');
  lines.push('事务序列化冲突重试资格判定报告（纯本地计算，未连接任何数据库）');
  lines.push('============================================================');
  lines.push(`生成时间: ${report.generatedAt}  Node: ${report.nodeVersion}`);
  const summary = report.summary;
  lines.push([
    `用例总数=${summary.total}`,
    `可重试=${summary.retryable}`,
    `不可重试=${summary.nonRetryable}`,
    `重复副作用记录=${summary.duplicateSideEffectRecords}`,
    `恢复动作=${summary.recoveryActions}`,
    `只读饥饿=${summary.staleReadonlyRequests}`,
    `评估错误=${summary.evaluationErrors}`,
  ].join('  '));
  lines.push(`决策分布: ${JSON.stringify(summary.byDecision)}`);
  lines.push(`失败分类分布: ${JSON.stringify(summary.byFailureKind)}`);
  lines.push('');

  lines.push('一、逐事务判定');
  lines.push('------------------------------------------------------------');
  for (const decision of report.decisions) {
    lines.push(formatDecisionDetail(decision));
    lines.push('');
  }

  lines.push('二、不可重试事务清单');
  lines.push('------------------------------------------------------------');
  if (report.nonRetryableTransactions.length === 0) {
    lines.push('（无）');
  }
  for (const item of report.nonRetryableTransactions) {
    lines.push(`- ${pad(item.transactionId, 28)} ${item.decision} | ${item.failureKindLabel} | ${item.reasonCodes.join(', ')}`);
    if (item.description) lines.push(`    说明: ${item.description}`);
  }
  lines.push('');

  lines.push('三、重复副作用风险清单');
  lines.push('------------------------------------------------------------');
  if (report.duplicateSideEffects.length === 0) {
    lines.push('（无重复副作用风险）');
  }
  for (const record of report.duplicateSideEffects) {
    const target = [record.type, record.target, record.operation].filter(Boolean).join('/');
    const idPart = record.sideEffectId ?? record.groupKey ?? '-';
    lines.push(`- [${record.risk}] tx=${record.transactionId} effect=${idPart} ${target}`);
    lines.push(`    幂等键=${record.idempotencyKey ?? '无'} 状态=${record.status}${record.count ? ` 次数=${record.count}` : ''} 恢复动作=${record.recoveryActionId}`);
  }
  lines.push('');

  lines.push('四、恢复动作清单（按优先级排序）');
  lines.push('------------------------------------------------------------');
  const sortedActions = [...report.recoveryActions].sort(
    (a, b) => (PRIORITY_ORDER[a.priority] ?? 99) - (PRIORITY_ORDER[b.priority] ?? 99)
      || a.id.localeCompare(b.id),
  );
  if (sortedActions.length === 0) {
    lines.push('（无）');
  }
  for (const action of sortedActions) {
    lines.push(`- [${action.priority.padEnd(6)}] ${action.id}`);
    lines.push(`    ${action.title}`);
    lines.push(`    ${action.description}`);
    for (const [index, step] of action.steps.entries()) {
      lines.push(`    ${index + 1}. ${step}`);
    }
  }
  lines.push('');

  lines.push('五、长期未重试的只读请求');
  lines.push('------------------------------------------------------------');
  if (report.staleReadonlyRequests.length === 0) {
    lines.push('（无）');
  }
  for (const item of report.staleReadonlyRequests) {
    lines.push(`- ${item.transactionId}: 失败于 ${item.failedAt}，已滞留 ${formatDuration(item.ageMs)}（阈值 ${formatDuration(item.thresholdMs)}），建议延迟 ${item.nextDelayMs}ms 立即重入队`);
  }
  lines.push('============================================================');
  return lines.join('\n');
}
