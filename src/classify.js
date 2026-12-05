import { FAILURE_KIND } from './constants.js';

const CANONICAL_CODE_TO_KIND = new Map([
  ['DECODE_FAILURE', FAILURE_KIND.DECODE_FAILURE],
  ['DECODE_ERROR', FAILURE_KIND.DECODE_FAILURE],
  ['RESULT_DECODE_FAILED', FAILURE_KIND.DECODE_FAILURE],
  ['SERIALIZATION_CONFLICT', FAILURE_KIND.SERIALIZATION_CONFLICT],
  ['SERIALIZATION_FAILURE', FAILURE_KIND.SERIALIZATION_CONFLICT],
  ['SQLSTATE_40001', FAILURE_KIND.SERIALIZATION_CONFLICT],
  ['DEADLOCK', FAILURE_KIND.DEADLOCK],
  ['DEADLOCK_DETECTED', FAILURE_KIND.DEADLOCK],
  ['SQLSTATE_40P01', FAILURE_KIND.DEADLOCK],
  ['COMMIT_UNKNOWN', FAILURE_KIND.COMMIT_UNKNOWN],
  ['COMMIT_OUTCOME_UNKNOWN', FAILURE_KIND.COMMIT_UNKNOWN],
  ['UNKNOWN_COMMIT_OUTCOME', FAILURE_KIND.COMMIT_UNKNOWN],
  ['LOCK_TIMEOUT', FAILURE_KIND.LOCK_TIMEOUT],
  ['LOCK_WAIT_TIMEOUT', FAILURE_KIND.LOCK_TIMEOUT],
]);

const MYSQL_NUMERIC_CODES = new Map([
  ['1213', { kind: FAILURE_KIND.DEADLOCK, label: 'ER_LOCK_DEADLOCK' }],
  ['1205', { kind: FAILURE_KIND.LOCK_TIMEOUT, label: 'ER_LOCK_WAIT_TIMEOUT' }],
]);

const SQLSTATE_TO_KIND = new Map([
  ['40001', FAILURE_KIND.SERIALIZATION_CONFLICT],
  ['40P01', FAILURE_KIND.DEADLOCK],
  ['55P03', FAILURE_KIND.LOCK_TIMEOUT],
]);

const AMBIGUOUS_TRANSPORT_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ECONNABORTED',
  'EHOSTUNREACH',
  'ENETRESET',
  'PROTOCOL_CONNECTION_LOST',
  'CONNECTION_LOST',
  'SERVER_CLOSED_CONNECTION',
  '08001',
  '08003',
  '08006',
  '57P01',
  '57P02',
  '57P03',
]);

const DECODE_MESSAGE_PATTERN = /\b(?:decode|decoding|deserialize|deserialization|invalid\s+utf-?8|invalid\s+encoding|malformed\s+(?:packet|response|row|column|payload|result)|unexpected\s+end\s+of\s+(?:data|packet|buffer))\b/i;

const COMMIT_MESSAGE_PATTERN = /(?:commit|COMMIT)[^\n]{0,80}(?:unknown|lost|timeout|timed\s*out|reset|closed|connection|acknowledg)|(?:unknown|lost|ambiguous)[^\n]{0,60}(?:commit|COMMIT)/i;

const TRANSPORT_MESSAGE_PATTERN = /(?:connection|socket|network|stream)[^\n]{0,60}(?:reset|closed|lost|timeout|timed\s*out|aborted)/i;

function normalizeCode(code) {
  if (code === null || code === undefined) return null;
  return String(code).trim();
}

function normalizeStage(stage) {
  if (!stage) return null;
  return String(stage).trim().toLowerCase();
}

function isCommitStage(stage) {
  return stage === 'commit' || stage === 'committing' || stage === 'commit_ack';
}

function isDecodeStage(stage) {
  return stage === 'decode' || stage === 'decoding' || stage === 'decode_result' || stage === 'row_decode';
}

function isAmbiguousTransportSignal(code, message) {
  if (code && AMBIGUOUS_TRANSPORT_CODES.has(code.toUpperCase())) return true;
  return Boolean(message && TRANSPORT_MESSAGE_PATTERN.test(message));
}

/**
 * Classify a raw database/driver error into one of the canonical failure kinds.
 *
 * The classifier is deliberately code-first: vendor numeric codes and SQLSTATE
 * are authoritative. Stage and message heuristics only fill gaps (for example
 * a connection reset while waiting for the COMMIT acknowledgement).
 *
 * @param {object|null|undefined} error
 * @param {string|number} [error.code] vendor code, SQLSTATE or canonical code
 * @param {string} [error.sqlState] explicit SQLSTATE
 * @param {string} [error.message]
 * @param {string} [error.stage] where the error surfaced: execute|decode|commit|...
 * @returns {Classification}
 */
export function classifyError(error) {
  const raw = error ?? {};
  const code = normalizeCode(raw.code);
  const sqlState = raw.sqlState ? String(raw.sqlState).trim().toUpperCase() : null;
  const stage = normalizeStage(raw.stage);
  const message = typeof raw.message === 'string' ? raw.message : '';

  const base = {
    code,
    sqlState,
    stage,
    message: message.slice(0, 300) || null,
    matchedBy: 'default',
  };

  if (code) {
    const canonical = CANONICAL_CODE_TO_KIND.get(code.toUpperCase());
    if (canonical) {
      return finish(base, canonical, 'canonical_code',
        `规范错误码 ${code} 映射为 ${canonical}`);
    }

    if (/^\d+$/.test(code)) {
      const mysql = MYSQL_NUMERIC_CODES.get(code);
      if (mysql) {
        return finish({ ...base, sqlState: sqlState ?? '40001' }, mysql.kind, 'vendor_code',
          `厂商错误码 ${code} (${mysql.label}) 映射为 ${mysql.kind}`);
      }
    }

    const codeSqlState = SQLSTATE_TO_KIND.get(code.toUpperCase());
    if (codeSqlState) {
      return finish({ ...base, sqlState: sqlState ?? code.toUpperCase() }, codeSqlState, 'sqlstate',
        `SQLSTATE ${code} 映射为 ${codeSqlState}`);
    }
  }

  if (sqlState) {
    const mapped = SQLSTATE_TO_KIND.get(sqlState);
    if (mapped) {
      return finish(base, mapped, 'sqlstate', `SQLSTATE ${sqlState} 映射为 ${mapped}`);
    }
  }

  if (isDecodeStage(stage)) {
    return finish(base, FAILURE_KIND.DECODE_FAILURE, 'stage',
      `错误发生在结果解码阶段 (stage=${stage})`);
  }

  if (isCommitStage(stage) && isAmbiguousTransportSignal(code, message)) {
    return finish(base, FAILURE_KIND.COMMIT_UNKNOWN, 'stage+transport',
      'COMMIT 阶段出现连接/传输故障，提交是否生效无法确认');
  }

  if (DECODE_MESSAGE_PATTERN.test(message)) {
    return finish(base, FAILURE_KIND.DECODE_FAILURE, 'message',
      '错误消息匹配结果/数据解码失败特征');
  }

  if (COMMIT_MESSAGE_PATTERN.test(message)) {
    return finish(base, FAILURE_KIND.COMMIT_UNKNOWN, 'message',
      '错误消息表明 COMMIT 结果未知');
  }

  if (isCommitStage(stage)) {
    return finish(base, FAILURE_KIND.COMMIT_UNKNOWN, 'stage',
      'COMMIT 阶段失败且无明确回滚信号，按提交未知处理');
  }

  if (isAmbiguousTransportSignal(code, message)) {
    return finish(base, FAILURE_KIND.OTHER, 'transport',
      '传输层错误（非 COMMIT 阶段），结果取决于服务端事务状态');
  }

  return finish(base, FAILURE_KIND.UNKNOWN, 'default',
    '没有匹配任何已知错误码/阶段特征，保守判定为未分类');
}

function finish(base, kind, matchedBy, explanation) {
  const blindRetryable = kind === FAILURE_KIND.DEADLOCK
    || kind === FAILURE_KIND.SERIALIZATION_CONFLICT
    || kind === FAILURE_KIND.LOCK_TIMEOUT;
  const requiresReconciliation = kind === FAILURE_KIND.COMMIT_UNKNOWN;
  return Object.freeze({
    ...base,
    kind,
    matchedBy,
    explanation,
    blindRetryable,
    requiresReconciliation,
  });
}

/**
 * @typedef {object} Classification
 * @property {string|null} code
 * @property {string|null} sqlState
 * @property {string|null} stage
 * @property {string|null} message
 * @property {string} kind
 * @property {string} matchedBy
 * @property {string} explanation
 * @property {boolean} blindRetryable
 * @property {boolean} requiresReconciliation
 */
