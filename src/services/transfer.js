const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const logger = require('../utils/logger');

const MAX_UPLOAD_MB = 100;
const DEFAULT_EXPIRE_DAYS = 10;
const MIN_EXPIRE_DAYS = 1;
const MAX_EXPIRE_DAYS = 30;
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
const ORPHAN_GRACE_MS = 10 * 60 * 1000;

const TOKEN_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const TOKEN_LENGTH = 10;
const API_KEY_PREFIX = 'wp_';

// 测试时可覆盖存储目录、直链索引路径与 API Key，避免读写真实 data/ 与 config.json
let transferDirOverride = null;
let directlinkIndexOverride = null;
let apiKeyOverride;

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function transferDir() {
  return transferDirOverride || path.join(__dirname, '..', '..', 'data', 'transfer');
}
function filesDir() {
  return path.join(transferDir(), 'files');
}
function indexPath() {
  return path.join(transferDir(), 'index.json');
}
function directlinkIndexPath() {
  return directlinkIndexOverride || path.join(__dirname, '..', '..', 'data', 'directlink', 'index.json');
}

// 确保目录与 index.json 存在
function ensureDirs() {
  if (!fs.existsSync(transferDir())) fs.mkdirSync(transferDir(), { recursive: true });
  if (!fs.existsSync(filesDir())) fs.mkdirSync(filesDir(), { recursive: true });
  if (!fs.existsSync(indexPath())) fs.writeFileSync(indexPath(), JSON.stringify({}, null, 2), 'utf8');
}

// 读取整个索引（token -> meta 映射）
function readIndex() {
  ensureDirs();
  try {
    const raw = fs.readFileSync(indexPath(), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    // 文件损坏时先备份，避免后续写入覆盖掉原始数据
    try { fs.copyFileSync(indexPath(), `${indexPath()}.corrupt-${Date.now()}`); } catch {}
    return {};
  }
}

function writeIndex(index) {
  ensureDirs();
  fs.writeFileSync(indexPath(), JSON.stringify(index, null, 2), 'utf8');
}

function readDirectlinkIndex() {
  try {
    const raw = fs.readFileSync(directlinkIndexPath(), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

// 判断 token 是否已被中转或直链占用
function isTokenTaken(token) {
  return hasOwn(readIndex(), token) || hasOwn(readDirectlinkIndex(), token);
}

// 生成不可猜测的 token，同时避开中转与直链两个索引
function generateToken() {
  const index = readIndex();
  const directIndex = readDirectlinkIndex();
  let token;
  do {
    const bytes = crypto.randomBytes(TOKEN_LENGTH);
    token = '';
    for (let i = 0; i < TOKEN_LENGTH; i++) {
      token += TOKEN_CHARS[bytes[i] % TOKEN_CHARS.length];
    }
  } while (hasOwn(index, token) || hasOwn(directIndex, token));
  return token;
}

function filePath(token) {
  return path.join(filesDir(), token);
}

// ── API Key ──

function generateApiKey() {
  return API_KEY_PREFIX + crypto.randomBytes(24).toString('hex');
}

function getApiKey() {
  if (apiKeyOverride !== undefined) return apiKeyOverride || null;
  const cfg = config.load();
  return cfg && typeof cfg.transferApiKey === 'string' && cfg.transferApiKey ? cfg.transferApiKey : null;
}

function resetApiKey() {
  const key = generateApiKey();
  if (apiKeyOverride !== undefined) {
    apiKeyOverride = key;
    return key;
  }
  const cfg = config.load();
  cfg.transferApiKey = key;
  config.save(cfg);
  return key;
}

function verifyApiKey(candidate, expected = getApiKey()) {
  if (typeof candidate !== 'string' || !candidate || typeof expected !== 'string' || !expected) {
    return false;
  }
  const a = Buffer.from(candidate, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// ── 记录管理 ──

function computeMd5(fp) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('md5');
    const stream = fs.createReadStream(fp);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

// 新增一条中转记录
// meta: { originalName, size, mime, createdAt, expiresAt, md5 }
function add(token, meta) {
  const index = readIndex();
  index[token] = {
    originalName: meta.originalName,
    size: meta.size,
    mime: meta.mime || 'application/octet-stream',
    md5: meta.md5 || null,
    createdAt: meta.createdAt || new Date().toISOString(),
    expiresAt: meta.expiresAt || null
  };
  writeIndex(index);
  return index[token];
}

function list() {
  const index = readIndex();
  return Object.keys(index).map(token => ({ token, ...index[token] }));
}

function get(token) {
  const index = readIndex();
  return hasOwn(index, token) ? index[token] : null;
}

// 删除中转记录与物理文件
function remove(token) {
  const index = readIndex();
  if (!hasOwn(index, token)) return false;
  const fp = filePath(token);
  if (fs.existsSync(fp)) {
    try { fs.unlinkSync(fp); } catch { /* 忽略删除失败，仍移除记录 */ }
  }
  delete index[token];
  writeIndex(index);
  return true;
}

// 过期判断：expiresAt 为 null 视为永久（中转记录始终写入 expiresAt）
function isExpired(meta, now = Date.now()) {
  if (!meta || !meta.expiresAt) return false;
  return new Date(meta.expiresAt).getTime() <= now;
}

// 清理过期记录与物理文件，并清理超过宽限期的孤儿文件
function cleanup(options = {}) {
  const { now = Date.now(), orphanGraceMs = ORPHAN_GRACE_MS, removeOrphans = true } = options;
  ensureDirs();
  const index = readIndex();
  let removed = 0;
  let changed = false;

  for (const token of Object.keys(index)) {
    const meta = index[token];
    const fp = filePath(token);
    const exists = fs.existsSync(fp);
    if (isExpired(meta, now) || !exists) {
      if (exists) {
        try { fs.unlinkSync(fp); } catch { /* 忽略删除失败 */ }
      }
      delete index[token];
      changed = true;
      removed++;
    }
  }

  if (changed) writeIndex(index);

  let orphans = 0;
  if (removeOrphans) {
    let entries = [];
    try { entries = fs.readdirSync(filesDir()); } catch { /* 目录读取失败时跳过 */ }
    for (const name of entries) {
      if (hasOwn(index, name)) continue;
      const fp = path.join(filesDir(), name);
      let stat;
      try { stat = fs.statSync(fp); } catch { continue; }
      if (!stat.isFile()) continue;
      // 仅删除超过宽限期的孤儿文件，避免误删刚落盘、尚未写入索引的上传文件
      if (now - stat.mtimeMs >= orphanGraceMs) {
        try {
          fs.unlinkSync(fp);
          orphans++;
        } catch { /* 忽略删除失败 */ }
      }
    }
  }

  return { removed, orphans };
}

// ── 定时清理 ──

let timer = null;

function start(options) {
  stop();
  try {
    const result = cleanup(options);
    if (result.removed || result.orphans) {
      logger.info('Transfer', `启动清理完成：删除 ${result.removed} 个过期文件，${result.orphans} 个孤儿文件`);
    }
  } catch (e) {
    logger.warn('Transfer', `启动清理失败: ${e.message}`);
  }

  timer = setInterval(() => {
    try {
      const result = cleanup();
      if (result.removed || result.orphans) {
        logger.info('Transfer', `定时清理完成：删除 ${result.removed} 个过期文件，${result.orphans} 个孤儿文件`);
      }
    } catch (e) {
      logger.warn('Transfer', `定时清理失败: ${e.message}`);
    }
  }, CLEANUP_INTERVAL_MS);
  if (timer.unref) timer.unref();
  return timer;
}

function stop() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

const _test = {
  setPaths({ transferDir: dir, directlinkIndexPath: dl } = {}) {
    if (dir !== undefined) transferDirOverride = dir;
    if (dl !== undefined) directlinkIndexOverride = dl;
  },
  resetPaths() {
    transferDirOverride = null;
    directlinkIndexOverride = null;
  },
  setApiKey(key) {
    apiKeyOverride = key;
  },
  clearApiKey() {
    apiKeyOverride = undefined;
  },
  isTokenTaken,
  paths() {
    return {
      transferDir: transferDir(),
      filesDir: filesDir(),
      indexPath: indexPath(),
      directlinkIndexPath: directlinkIndexPath()
    };
  }
};

module.exports = {
  MAX_UPLOAD_MB,
  DEFAULT_EXPIRE_DAYS,
  MIN_EXPIRE_DAYS,
  MAX_EXPIRE_DAYS,
  CLEANUP_INTERVAL_MS,
  ORPHAN_GRACE_MS,
  ensureDirs,
  filesDir,
  generateToken,
  filePath,
  generateApiKey,
  getApiKey,
  resetApiKey,
  verifyApiKey,
  computeMd5,
  add,
  list,
  get,
  remove,
  isExpired,
  cleanup,
  start,
  stop,
  _test
};
