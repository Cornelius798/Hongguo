// SPDX-License-Identifier: GPL-3.0-only
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { normalizePolicy, setPolicy } = require('./source-policy');

// 取源更新包（本地校验）：上游作者的远程拉取已移除——本分支不再从
// raw.githubusercontent.com / jsdelivr 拉取策略包，也不再内置作者的 Ed25519 公钥。
// 只用内置默认路由（openhongguo → SDK → App → web）；本地包校验路径保留，
// 以后他自己签发的包（配自己的密钥）仍可经 bundled/saved 包生效。
const MAX_PACK_BYTES = 256 * 1024;
const PACK_FORMAT = 2;

// 默认不信任任何远程签名密钥：本地包必须用调用方显式传入的 keyring 校验。
const EMPTY_KEYRING = Object.freeze({});

function canonicalize(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalize(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function decodeEnvelope(envelope, keyring = EMPTY_KEYRING) {
  if (!envelope || typeof envelope !== 'object' || envelope.format !== PACK_FORMAT) throw new Error('取源更新包格式无效');
  if (typeof envelope.payload !== 'string' || typeof envelope.signature !== 'string'
      || typeof envelope.keyId !== 'string' || !envelope.keyId) throw new Error('取源更新包缺少签名');
  const key = keyring && Object.prototype.hasOwnProperty.call(keyring, envelope.keyId) ? keyring[envelope.keyId] : null;
  if (!key) throw new Error('取源更新包使用了未知签名密钥');
  if (envelope.payload.length > MAX_PACK_BYTES * 2 || envelope.signature.length > 256) throw new Error('取源更新包过大');
  const raw = Buffer.from(envelope.payload, 'base64');
  if (!raw.length || raw.length > MAX_PACK_BYTES) throw new Error('取源更新包过大');
  const signature = Buffer.from(envelope.signature, 'base64');
  if (!crypto.verify(null, raw, key, signature)) throw new Error('取源更新包签名校验失败');
  let payload;
  try { payload = JSON.parse(raw.toString('utf8')); } catch { throw new Error('取源更新包内容不是有效 JSON'); }
  if (canonicalize(payload) !== raw.toString('utf8')) throw new Error('取源更新包不是规范 JSON');
  if (payload.keyId !== envelope.keyId) throw new Error('取源更新包签名密钥标识不一致');
  return { payload, raw, keyId: envelope.keyId };
}

function validatePack(payload, keyring = EMPTY_KEYRING, now = Date.now) {
  if (!payload || typeof payload !== 'object' || payload.format !== PACK_FORMAT
      || payload.id !== 'hongguo-playback') throw new Error('取源更新包类型无效');
  if (typeof payload.keyId !== 'string' || !Object.prototype.hasOwnProperty.call(keyring || {}, payload.keyId)) {
    throw new Error('取源更新包密钥标识无效');
  }
  const revision = Number(payload.revision);
  if (!Number.isSafeInteger(revision) || revision < 1) throw new Error('取源更新包版本无效');
  const issuedAt = Date.parse(payload.issuedAt);
  if (!Number.isFinite(issuedAt)) throw new Error('取源更新包发布时间无效');
  if (payload.expiresAt != null && (!Number.isFinite(Date.parse(payload.expiresAt)) || Date.parse(payload.expiresAt) <= now())) {
    throw new Error('取源更新包已过期');
  }
  const policy = normalizePolicy({ revision, routes: payload.policy?.routes });
  return {
    format: PACK_FORMAT,
    id: 'hongguo-playback',
    keyId: payload.keyId,
    revision,
    issuedAt: new Date(issuedAt).toISOString(),
    ...(payload.expiresAt ? { expiresAt: new Date(Date.parse(payload.expiresAt)).toISOString() } : {}),
    policy,
  };
}

function parsePack(envelope, source, keyring = EMPTY_KEYRING, now = Date.now) {
  const { payload } = decodeEnvelope(envelope, keyring);
  return { ...validatePack(payload, keyring, now), source, envelope: { ...envelope } };
}

function publicStatus(record, active, extra = {}) {
  return {
    success: true,
    enabled: record?.enabled !== false,
    revision: active?.revision || 0,
    issuedAt: active?.issuedAt || '',
    source: active?.source || 'embedded',
    keyId: active?.keyId || '',
    lastCheckAt: record?.lastCheckAt || 0,
    canRollback: !!record?.previousEnvelope,
    suppressedRevision: record?.suppressAutoThroughRevision || 0,
    error: record?.error || '',
    ...extra,
  };
}

function createSourcePackService({
  filePath, keyring = EMPTY_KEYRING, now = Date.now, bundledEnvelope,
}) {
  const statePath = path.resolve(filePath);
  let record = {
    enabled: true, activeEnvelope: null, activeSource: 'embedded',
    previousEnvelope: null, previousSource: '', lastCheckAt: 0,
    suppressAutoThroughRevision: 0, error: '',
  };
  let active = null;
  let writeChain = Promise.resolve();
  let operationChain = Promise.resolve();
  let writeSeq = 0;

  function persist(next = record) {
    const snapshot = JSON.stringify(next, null, 2);
    const task = writeChain.then(async () => {
      await fs.promises.mkdir(path.dirname(statePath), { recursive: true });
      const temp = `${statePath}.${process.pid}.${++writeSeq}.tmp`;
      try {
        await fs.promises.writeFile(temp, snapshot, { mode: 0o600 });
        await fs.promises.rename(temp, statePath);
      } catch (error) {
        await fs.promises.unlink(temp).catch(() => {});
        throw error;
      }
    });
    // Never let a single disk error poison future persistence attempts.
    writeChain = task.catch(() => {});
    return task;
  }

  function serialize(fn) {
    const run = operationChain.then(fn, fn);
    operationChain = run.catch(() => {});
    return run;
  }

  async function commit(nextRecord, nextActive) {
    await persist(nextRecord);
    record = nextRecord;
    active = nextActive;
    setPolicy(active?.policy || null);
  }

  function readPack(envelope, source) {
    if (!envelope) return null;
    try { return parsePack(envelope, source, keyring, now); } catch { return null; }
  }

  let savedPack = null;
  let hadSavedEnvelope = false;
  try {
    const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (saved && typeof saved === 'object') record = { ...record, ...saved };
    hadSavedEnvelope = !!record.activeEnvelope;
    savedPack = readPack(record.activeEnvelope, record.activeSource || 'saved');
  } catch {}
  const bundledPack = readPack(bundledEnvelope, 'embedded');
  const upgradedToBundled = !!bundledPack && (!savedPack || bundledPack.revision >= savedPack.revision);
  active = upgradedToBundled ? bundledPack : savedPack;
  if (active) {
    record.activeEnvelope = active.envelope;
    record.activeSource = active.source;
    setPolicy(active.policy);
  } else {
    setPolicy(null);
  }
  if (upgradedToBundled && hadSavedEnvelope && (!savedPack || bundledPack.revision > savedPack.revision)) {
    void persist(record).catch(() => {});
  }

  // 远程拉取已移除：check() 不再联网，只返回当前本地策略状态。
  // “立即检查”按钮与 6 小时定时调用因此都变成空操作，不会再从作者仓库取包。
  return {
    status() { return publicStatus(record, active); },
    setEnabled(enabled) {
      return serialize(async () => {
        const nextRecord = { ...record, enabled: enabled !== false, error: '' };
        await persist(nextRecord);
        record = nextRecord;
        return publicStatus(record, active);
      });
    },
    check() {
      return serialize(async () => publicStatus(record, active));
    },
    rollback() {
      return serialize(async () => {
        const previous = readPack(record.previousEnvelope, record.previousSource || 'saved');
        if (!previous) return publicStatus(record, active, { success: false, error: '没有可回滚的取源策略' });
        const rolledBackFrom = Number(active?.revision || 0);
        await commit({
          ...record,
          activeEnvelope: previous.envelope,
          activeSource: previous.source,
          previousEnvelope: null,
          previousSource: '',
          suppressAutoThroughRevision: Math.max(Number(record.suppressAutoThroughRevision || 0), rolledBackFrom),
          error: '',
        }, previous);
        return publicStatus(record, active, { rolledBack: true });
      });
    },
  };
}

module.exports = {
  PACK_FORMAT,
  canonicalize, decodeEnvelope, validatePack, parsePack,
  createSourcePackService,
};
