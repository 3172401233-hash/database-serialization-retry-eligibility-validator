import { classifyError } from './classify.js';
import {
  DEFAULT_POLICY,
  ISOLATION_LEVEL,
  SIDE_EFFECT_STATUS,
  SQL_CLASS,
} from './constants.js';

export class ValidationError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'ValidationError';
    if (details) this.details = details;
  }
}

export function parseTime(value, fallback = null) {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value === 'number') return Number.isFinite(value) ? value : fallback;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : fallback;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? fallback : parsed;
}

const SQL_CLASS_ALIASES = new Map([
  ['read', SQL_CLASS.READ],
  ['readonly', SQL_CLASS.READ],
  ['read-only', SQL_CLASS.READ],
  ['read_only', SQL_CLASS.READ],
  ['select', SQL_CLASS.READ],
  ['query', SQL_CLASS.READ],
  ['locking_read', SQL_CLASS.LOCKING_READ],
  ['locking-read', SQL_CLASS.LOCKING_READ],
  ['locking', SQL_CLASS.LOCKING_READ],
  ['select_for_update', SQL_CLASS.LOCKING_READ],
  ['select for update', SQL_CLASS.LOCKING_READ],
  ['for_update', SQL_CLASS.LOCKING_READ],
  ['write', SQL_CLASS.WRITE],
  ['read_write', SQL_CLASS.WRITE],
  ['read-write', SQL_CLASS.WRITE],
  ['dml', SQL_CLASS.WRITE],
  ['insert', SQL_CLASS.WRITE],
  ['update', SQL_CLASS.WRITE],
  ['delete', SQL_CLASS.WRITE],
  ['upsert', SQL_CLASS.WRITE],
  ['ddl', SQL_CLASS.DDL],
  ['schema', SQL_CLASS.DDL],
  ['unknown', SQL_CLASS.UNKNOWN],
]);

const ISOLATION_ALIASES = new Map([
  ['readuncommitted', ISOLATION_LEVEL.READ_UNCOMMITTED],
  ['read uncommitted', ISOLATION_LEVEL.READ_UNCOMMITTED],
  ['read-uncommitted', ISOLATION_LEVEL.READ_UNCOMMITTED],
  ['ru', ISOLATION_LEVEL.READ_UNCOMMITTED],
  ['readcommitted', ISOLATION_LEVEL.READ_COMMITTED],
  ['read committed', ISOLATION_LEVEL.READ_COMMITTED],
  ['read-committed', ISOLATION_LEVEL.READ_COMMITTED],
  ['rc', ISOLATION_LEVEL.READ_COMMITTED],
  ['repeatableread', ISOLATION_LEVEL.REPEATABLE_READ],
  ['repeatable read', ISOLATION_LEVEL.REPEATABLE_READ],
  ['repeatable-read', ISOLATION_LEVEL.REPEATABLE_READ],
  ['rr', ISOLATION_LEVEL.REPEATABLE_READ],
  ['serializable', ISOLATION_LEVEL.SERIALIZABLE],
  ['serializable isolation', ISOLATION_LEVEL.SERIALIZABLE],
  ['snapshot', ISOLATION_LEVEL.REPEATABLE_READ],
]);

function stripLeadingComments(sql) {
  return String(sql).replace(/^\s*(?:--[^\n]*\n|\/\*[\s\S]*?\*\/|\s)+/, '').trim();
}

export function deriveSqlClass(sql) {
  if (!sql || typeof sql !== 'string') return SQL_CLASS.UNKNOWN;
  const text = stripLeadingComments(sql).toUpperCase();
  const firstKeyword = text.match(/^([A-Z]+)/)?.[1] ?? '';

  if (firstKeyword === 'SELECT' || firstKeyword === 'WITH') {
    if (/FOR\s+(?:NO\s+KEY\s+)?UPDATE|LOCK\s+IN\s+SHARE\s+MODE|FOR\s+SHARE\b/.test(text)) {
      return SQL_CLASS.LOCKING_READ;
    }
    if (firstKeyword === 'WITH' && /\b(?:INSERT|UPDATE|DELETE|MERGE)\b/.test(text)) {
      return SQL_CLASS.WRITE;
    }
    return SQL_CLASS.READ;
  }
  if (['INSERT', 'REPLACE', 'UPDATE', 'DELETE', 'MERGE', 'UPSERT'].includes(firstKeyword)) {
    return SQL_CLASS.WRITE;
  }
  if (['CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'RENAME'].includes(firstKeyword)) {
    return SQL_CLASS.DDL;
  }
  return SQL_CLASS.UNKNOWN;
}

export function normalizeSqlClass(inputClass, sql) {
  if (inputClass !== undefined && inputClass !== null && inputClass !== '') {
    const key = String(inputClass).trim().toLowerCase();
    const mapped = SQL_CLASS_ALIASES.get(key)
      ?? SQL_CLASS_ALIASES.get(key.replace(/[\s-]+/g, '_'));
    if (mapped) return { value: mapped, source: 'input' };
    const fromSqlText = deriveSqlClass(String(inputClass));
    if (fromSqlText !== SQL_CLASS.UNKNOWN) {
      return { value: fromSqlText, source: 'input-sql-text' };
    }
    return { value: SQL_CLASS.UNKNOWN, source: 'input-unrecognized', raw: String(inputClass) };
  }
  const derived = deriveSqlClass(sql);
  return { value: derived, source: sql ? 'sql-text' : 'missing' };
}

export function normalizeIsolationLevel(input) {
  if (input === undefined || input === null || input === '') {
    return { value: ISOLATION_LEVEL.REPEATABLE_READ, known: false, source: 'default' };
  }
  const key = String(input).trim().toLowerCase();
  const mapped = ISOLATION_ALIASES.get(key)
    ?? ISOLATION_ALIASES.get(key.replace(/[\s-]+/g, '_'));
  if (mapped) return { value: mapped, known: true, source: 'input' };
  return { value: String(input).trim().toUpperCase(), known: false, source: 'input-unrecognized' };
}

export function normalizeRef(ref) {
  if (ref === null || ref === undefined) return null;
  if (typeof ref === 'string' || typeof ref === 'number') {
    const value = String(ref).trim();
    return value ? { ref: value, table: null, key: null } : null;
  }
  if (typeof ref === 'object') {
    const table = ref.table ?? ref.name ?? ref.entity ?? null;
    const key = ref.key ?? ref.id ?? ref.primaryKey ?? null;
    const explicit = ref.ref ?? ref.resource ?? null;
    const refValue = explicit ?? (table && key !== null ? `${table}:${key}` : table);
    if (!refValue) return null;
    return { ref: String(refValue), table: table ? String(table) : null, key: key === null ? null : String(key) };
  }
  return null;
}

export function normalizeRefSet(set, fieldName) {
  if (set === undefined || set === null) return [];
  if (!Array.isArray(set)) {
    throw new ValidationError(`${fieldName} 必须是数组`, { field: fieldName, received: typeof set });
  }
  return set.map(normalizeRef).filter(Boolean);
}

const EXECUTED_STATUSES = new Set([SIDE_EFFECT_STATUS.EXECUTED, SIDE_EFFECT_STATUS.SUCCEEDED]);

export function normalizeSideEffect(effect, index) {
  if (!effect || typeof effect !== 'object') {
    throw new ValidationError(`sideEffects[${index}] 必须是对象`, { index });
  }
  const id = effect.id ?? effect.sideEffectId ?? `side-effect-${index + 1}`;
  const statusRaw = effect.status ?? SIDE_EFFECT_STATUS.EXECUTED;
  const status = String(statusRaw).trim().toLowerCase();
  const knownStatuses = new Set(Object.values(SIDE_EFFECT_STATUS));
  if (!knownStatuses.has(status)) {
    throw new ValidationError(`sideEffects[${index}] 的 status 不被识别: ${statusRaw}`, {
      index, id, allowed: [...knownStatuses],
    });
  }
  const idempotencyKey = effect.idempotencyKey ?? effect.idempotency_key ?? effect.key ?? null;
  const explicitIdempotent = effect.idempotent ?? effect.idempotentFlag ?? null;
  const idempotent = explicitIdempotent === null
    ? Boolean(idempotencyKey)
    : Boolean(explicitIdempotent);

  return {
    id: String(id),
    type: String(effect.type ?? effect.kind ?? 'external_call'),
    target: effect.target ?? effect.destination ?? effect.service ?? null,
    operation: effect.operation ?? effect.action ?? effect.method ?? null,
    idempotencyKey: idempotencyKey ? String(idempotencyKey) : null,
    idempotent,
    status,
    executed: EXECUTED_STATUSES.has(status),
    outcomeUnknown: status === SIDE_EFFECT_STATUS.UNKNOWN,
    atMs: parseTime(effect.at ?? effect.timestamp ?? effect.occurredAt, null),
    attempt: effect.attempt ?? effect.attemptNumber ?? null,
    detail: effect.detail ?? effect.description ?? null,
  };
}

export function normalizeRetryRecord(record, index) {
  if (!record || typeof record !== 'object') {
    return { attempt: index + 1, atMs: null, outcome: String(record ?? 'unknown'), kind: null, delayMs: null };
  }
  return {
    attempt: Number.isFinite(record.attempt) ? record.attempt : index + 1,
    atMs: parseTime(record.at ?? record.timestamp ?? record.time, null),
    outcome: String(record.outcome ?? 'failed').toLowerCase(),
    kind: record.kind ?? record.failureKind ?? null,
    delayMs: Number.isFinite(record.delayMs) ? record.delayMs : null,
  };
}

function mergePolicy(policyOverride) {
  const policy = { ...DEFAULT_POLICY, ...(policyOverride ?? {}) };
  for (const key of ['maxAttempts', 'baseDelayMs', 'maxDelayMs', 'jitterRatio', 'staleReadonlyAfterMs']) {
    if (!Number.isFinite(policy[key]) || policy[key] < 0) {
      throw new ValidationError(`policy.${key} 必须是非负有限数字`, { key, value: policy[key] });
    }
  }
  if (policy.maxAttempts < 1) throw new ValidationError('policy.maxAttempts 至少为 1');
  if (policy.baseDelayMs > policy.maxDelayMs) {
    throw new ValidationError('policy.baseDelayMs 不能大于 policy.maxDelayMs');
  }
  return Object.freeze(policy);
}

export function normalizeCase(rawCase, options = {}) {
  if (!rawCase || typeof rawCase !== 'object' || Array.isArray(rawCase)) {
    throw new ValidationError('事务用例必须是对象', { received: typeof rawCase });
  }

  const nowMs = parseTime(options.now ?? rawCase.now ?? rawCase.evaluatedAt, Date.now());
  const policy = mergePolicy(options.policy ?? rawCase.policy);

  const sqlClass = normalizeSqlClass(rawCase.sqlClass ?? rawCase.sql_class, rawCase.sql);
  const isolation = normalizeIsolationLevel(rawCase.isolationLevel ?? rawCase.isolation ?? rawCase.isolation_level);
  const readSet = normalizeRefSet(rawCase.readSet ?? rawCase.read_set, 'readSet');
  const writeSet = normalizeRefSet(rawCase.writeSet ?? rawCase.write_set, 'writeSet');
  const sideEffects = (rawCase.sideEffects ?? rawCase.side_effects ?? []).map(normalizeSideEffect);
  const retryRecords = (rawCase.retryRecords ?? rawCase.retry_records ?? []).map(normalizeRetryRecord);

  if (!rawCase.error && !rawCase.failure) {
    throw new ValidationError('用例必须包含 error（本次失败的错误对象）');
  }
  const error = rawCase.error ?? rawCase.failure;
  const classification = classifyError(error);
  const errorAtMs = parseTime(error.at ?? error.timestamp ?? rawCase.failedAt ?? rawCase.at, nowMs);

  const explicitAttempt = Number.isFinite(rawCase.attemptNumber)
    ? rawCase.attemptNumber
    : Number.isFinite(rawCase.attempt)
      ? rawCase.attempt
      : null;
  const attemptNumber = explicitAttempt ?? retryRecords.length + 1;
  if (!Number.isInteger(attemptNumber) || attemptNumber < 1) {
    throw new ValidationError('attemptNumber 必须是正整数', { attemptNumber });
  }

  const reconciliation = rawCase.reconciliation ?? rawCase.commitProbe ?? null;
  if (reconciliation && typeof reconciliation === 'object') {
    const outcome = reconciliation.outcome ?? reconciliation.status ?? null;
    if (outcome && !['committed', 'not_committed', 'inconclusive', 'unknown'].includes(String(outcome).toLowerCase())) {
      throw new ValidationError('reconciliation.outcome 只能是 committed / not_committed / inconclusive / unknown');
    }
  }

  const idempotentDdl = rawCase.idempotentDdl ?? rawCase.idempotent_ddl ?? null;
  const sql = typeof rawCase.sql === 'string' ? rawCase.sql : null;
  const ddlIdempotentFromSql = sqlClass.value === SQL_CLASS.DDL && sql
    && /\bIF\s+NOT\s+EXISTS\b|\bIF\s+EXISTS\b|\bOR\s+REPLACE\b/i.test(sql);

  return Object.freeze({
    id: String(rawCase.id ?? rawCase.transactionId ?? `tx-${Math.random().toString(36).slice(2, 8)}`),
    description: rawCase.description ?? null,
    sql,
    sqlClass: sqlClass.value,
    sqlClassSource: sqlClass.source,
    sqlClassRaw: sqlClass.raw ?? null,
    isolation: isolation.value,
    isolationKnown: isolation.known,
    readSet,
    writeSet,
    sideEffects,
    retryRecords,
    error,
    classification,
    errorAtMs,
    attemptNumber,
    reconciliation: reconciliation ? Object.freeze({
      outcome: String(reconciliation.outcome ?? reconciliation.status ?? 'inconclusive').toLowerCase(),
      checkedAtMs: parseTime(reconciliation.at ?? reconciliation.checkedAt, null),
      source: reconciliation.source ?? null,
      detail: reconciliation.detail ?? null,
    }) : null,
    idempotentDdl: idempotentDdl === null ? ddlIdempotentFromSql : Boolean(idempotentDdl),
    nowMs,
    policy,
    meta: rawCase.meta ?? null,
  });
}
