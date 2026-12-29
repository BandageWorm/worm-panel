const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const config = require('./config');
const logger = require('../utils/logger');

const DATA_DIR = path.join(__dirname, '..', '..', 'data');
const NOTES_DIR = path.join(DATA_DIR, 'notes');
const DRIVE_DIR = path.join(DATA_DIR, 'drive');
const HISTORY_PATH = path.join(DATA_DIR, 'sync-history.json');
const REMOTE_ROOT = 'syncremote:worm-panel-backup';
// 每天最多写 4 条（笔记备份 + 备份盘同步，各两次），保留 200 条约等于 50 天
const MAX_HISTORY = 200;
// aliyundrive-webdav 的 refresh_token 失效后的统一提示
const AUTH_HINT = '云盘授权已失效（aliyundrive-webdav refresh_token 过期）：请在服务器执行 aliyundrive-webdav qr login 重新扫码，再 systemctl restart aliyundrive-webdav';

let syncInProgress = false;

function getCfg() {
  return config.load();
}

function saveCfg(updates) {
  const cfg = getCfg();
  cfg.sync = { ...(cfg.sync || {}), ...updates };
  config.save(cfg);
}

// ── History storage (separate file) ──

function historyPath() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  return HISTORY_PATH;
}

function readHistory() {
  const hPath = historyPath();
  if (fs.existsSync(hPath)) {
    try {
      return JSON.parse(fs.readFileSync(hPath, 'utf8'));
    } catch { /* fall through */ }
  }
  // Migrate from config.json
  const cfg = getCfg();
  const oldHistory = (cfg.sync && cfg.sync.history) || [];
  if (oldHistory.length > 0) {
    fs.writeFileSync(hPath, JSON.stringify(oldHistory, null, 2), 'utf8');
    const s = cfg.sync || {};
    delete s.history;
    config.save(cfg);
  }
  return oldHistory;
}

function writeHistory(history) {
  const hPath = historyPath();
  fs.writeFileSync(hPath, JSON.stringify(history, null, 2), 'utf8');
}

function addHistoryRecord(record) {
  const history = readHistory();
  history.unshift(record);
  if (history.length > MAX_HISTORY) history.length = MAX_HISTORY;
  writeHistory(history);
  return history;
}

/**
 * 把 0.0.0.0 / [::] 之类的监听地址归一化成回环地址。
 * WebDAV 代理通常监听 0.0.0.0:PORT，直接拿来做客户端地址语义不对，
 * 某些环境下（IPv6 优先、容器网络）还会连不上。
 */
function normalizeWebdavUrl(url) {
  if (!url) return url;
  return String(url)
    .trim()
    .replace(/^(https?:\/\/)0\.0\.0\.0(?=[:/]|$)/i, '$1127.0.0.1')
    .replace(/^(https?:\/\/)\[::\](?=[:/]|$)/i, '$1127.0.0.1')
    .replace(/\/+$/, '');
}

/**
 * 把 rclone 的原始报错翻译成可操作的中文提示。
 * 阿里云盘 refresh_token 过期时 aliyundrive-webdav 会返回 500 / 401，
 * 原始信息只有 "read metadata failed: 500 Internal Server Error"，看不出原因。
 */
function friendlyError(raw) {
  const msg = String(raw || '').trim();
  if (!msg) return 'rclone 执行失败';
  if (/RefreshTokenExpired|expired refresh_token|401 Unauthorized/i.test(msg)) return AUTH_HINT;
  if (/500 Internal Server Error/i.test(msg)) {
    return AUTH_HINT + '（WebDAV 返回 500，若已重新授权请检查 systemctl status aliyundrive-webdav）';
  }
  if (/Failed to create file system/i.test(msg) && /connection refused|dial tcp/i.test(msg)) {
    return '无法连接 WebDAV 服务，请确认 aliyundrive-webdav 已启动（systemctl status aliyundrive-webdav）';
  }
  return msg;
}

function buildRcloneEnv(cfg) {
  return {
    ...process.env,
    RCLONE_CONFIG_SYNCREMOTE_TYPE: 'webdav',
    RCLONE_CONFIG_SYNCREMOTE_URL: normalizeWebdavUrl(cfg.webdavUrl) || '',
    RCLONE_CONFIG_SYNCREMOTE_VENDOR: 'other',
    RCLONE_CONFIG_SYNCREMOTE_USER: cfg.webdavUser || '',
    RCLONE_CONFIG_SYNCREMOTE_PASS: cfg.webdavPass || '',
    RCLONE_CONFIG: '/dev/null'
  };
}

// ── Install check ──

function checkInstall() {
  return new Promise((resolve) => {
    execFile('rclone', ['--version'], { timeout: 5000 }, (err, stdout) => {
      if (err) {
        resolve({ installed: false, version: null });
      } else {
        resolve({ installed: true, version: (stdout.trim().split('\n')[0] || 'unknown') });
      }
    });
  });
}

/**
 * 验证 aliyundrive-webdav 是否已安装（校验 pip 包）
 */
function checkWebdavProxy() {
  return new Promise((resolve) => {
    execFile('aliyundrive-webdav', ['--version'], { timeout: 5000 }, (err, stdout) => {
      if (err) {
        resolve({ installed: false });
      } else {
        resolve({ installed: true });
      }
    });
  });
}

// ── WebDAV 配置流程 ──

async function obscurePassword(plain) {
  return new Promise((resolve, reject) => {
    execFile('rclone', ['obscure', plain], { timeout: 5000 }, (err, stdout) => {
      if (err) reject(new Error('密码加密失败'));
      else resolve(stdout.trim());
    });
  });
}

function generateAuthUrl() {
  return {
    type: 'webdav',
    instruction: '连接前请确保已安装并启动 aliyundrive-webdav：',
    steps: [
      '1. 安装: pip install aliyundrive-webdav',
      '2. 扫码登录: aliyundrive-webdav qr login（手机阿里云盘 App 扫码）',
      '3. 启动服务: aliyundrive-webdav --port 8080 -U admin -W 你的密码',
      '4. 或用 systemd: 编辑 /etc/aliyundrive-webdav.conf → systemctl start aliyundrive-webdav'
    ],
    hint: '启动后在下面填入 WebDAV 连接信息即可',
    docsUrl: 'https://github.com/messense/aliyundrive-webdav'
  };
}

async function completeAuth(webdavConfig) {
  const { url, user, password } = webdavConfig;
  if (!url || !password) {
    throw new Error('WebDAV 地址和密码不能为空');
  }

  // 0.0.0.0 / [::] 统一改回环地址后再保存
  const normalizedUrl = normalizeWebdavUrl(url);

  // 加密密码
  const obscured = await obscurePassword(password);

  const testCfg = {
    webdavUrl: normalizedUrl,
    webdavUser: user || '',
    webdavPass: obscured
  };

  // 验证连通性
  try {
    await webdavExec(['lsf', 'syncremote:'], testCfg);
  } catch (e) {
    throw new Error('WebDAV 连接失败: ' + friendlyError(e.message));
  }

  saveCfg({
    provider: 'webdav',
    webdavUrl: normalizedUrl,
    webdavUser: user || '',
    webdavPass: obscured,
    connectedAt: new Date().toISOString()
  });
  return { success: true };
}

function disconnect() {
  saveCfg({
    provider: undefined,
    webdavUrl: undefined,
    webdavUser: undefined,
    webdavPass: undefined,
    connectedAt: undefined,
    lastSync: undefined
  });
}

// ── rclone execution ──

// 普通命令 2 分钟超时；rclone sync 传输大文件需要更久，调用方显式传入
const SYNC_TIMEOUT = 60 * 60 * 1000;

function webdavExec(args, syncCfg, timeout = 120000) {
  return new Promise((resolve, reject) => {
    const env = buildRcloneEnv(syncCfg);
    const child = execFile('rclone', args, { env, timeout, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const msg = stderr ? stderr.trim().split('\n').pop() : (err.message || 'rclone 执行失败');
        reject(new Error(msg));
      } else {
        resolve(stdout.trim());
      }
    });
    if (child.stderr) {
      child.stderr.on('data', () => {}); // drain
    }
  });
}

// ── Backup ──

async function backup() {
  const cfg = getCfg();
  const sync = cfg.sync || {};
  if (!sync.webdavUrl) {
    throw new Error('未配置 WebDAV 连接');
  }
  if (syncInProgress) {
    throw new Error('正在同步中，请稍后');
  }

  syncInProgress = true;
  const startTime = new Date();
  let status = 'ok';
  let files = 0;
  let size = 0;
  let errMsg = null;
  let errRaw = null;

  try {
    const remotePath = 'syncremote:worm-panel-backup/notes';
    await webdavExec(['mkdir', remotePath], sync).catch(() => {});
    await webdavExec(['sync', NOTES_DIR, remotePath, '--progress', '--stats-one-line'], sync, SYNC_TIMEOUT);
    const listing = await webdavExec(['lsf', '--format', 'sp', '--separator', '|', remotePath], sync);
    if (listing) {
      const lines = listing.split('\n').filter(Boolean);
      files = lines.length;
      for (const line of lines) {
        const parts = line.split('|');
        if (parts.length >= 1) {
          size += parseInt(parts[0], 10) || 0;
        }
      }
    }
  } catch (e) {
    status = 'fail';
    errRaw = e.message;
    errMsg = friendlyError(e.message);
    logger.error('Sync', '备份失败', e);
  } finally {
    syncInProgress = false;
  }

  const record = { time: startTime.toISOString(), status, files, size, error: errMsg, detail: errRaw || undefined };
  addHistoryRecord(record);
  const updatedCfg = getCfg();
  const s = updatedCfg.sync || {};
  updatedCfg.sync = { ...s, lastSync: startTime.toISOString(), lastStatus: status };
  config.save(updatedCfg);

  // 失败即时上报告警（延迟 require 避免模块循环依赖）
  if (status === 'fail') {
    try {
      const alerts = require('./alerts');
      alerts.emit('backup', 'sync', `云备份失败：${errMsg || '未知错误'}`, 'error');
    } catch (emitErr) {
      logger.warn('Sync', '上报备份失败事件时出错：' + (emitErr.message || emitErr));
    }
  }

  return record;
}

// ── Restore ──

async function restore() {
  const cfg = getCfg();
  const sync = cfg.sync || {};
  if (!sync.webdavUrl) throw new Error('未配置 WebDAV 连接');
  if (syncInProgress || driveSyncInProgress) {
    throw new Error('正在同步中，请稍后');
  }
  syncInProgress = true;
  try {
    await webdavExec(['sync', 'syncremote:worm-panel-backup/notes', NOTES_DIR], sync, SYNC_TIMEOUT);
    return { success: true };
  } finally {
    syncInProgress = false;
  }
}

// ── Status ──

async function getStatus() {
  const cfg = getCfg();
  const sync = cfg.sync || {};
  const installed = await checkInstall();
  const webdavInstalled = await checkWebdavProxy();

  // 最近一次失败原因（供前端提示，避免用户翻历史表才知道为什么失败）
  // 只在「最新一条记录就是失败」时返回，避免恢复成功后仍显示旧错误
  const latest = readHistory()[0] || null;
  const lastFail = latest && latest.error ? latest : null;

  const result = {
    installed: installed.installed,
    rcloneVersion: installed.version,
    webdavInstalled: webdavInstalled.installed,
    provider: sync.provider || null,
    connected: !!sync.webdavUrl,
    webdavUrl: sync.webdavUrl || null,
    webdavUser: sync.webdavUser || null,
    lastSync: sync.lastSync || null,
    lastStatus: sync.lastStatus || null,
    lastError: lastFail ? lastFail.error : null,
    lastErrorAt: lastFail ? lastFail.time : null,
    // 授权过期类错误需要用户重新扫码，前端据此给出操作指引
    needsReauth: lastFail ? /重新扫码|qr login/.test(String(lastFail.error)) : false,
    connectedAt: sync.connectedAt || null,
    // 供前端展示上传大小提示
    uploadMaxSize: config.getSettings(cfg).uploadMaxSize,
    syncInterval: config.getSettings(cfg).syncInterval
  };

  return result;
}

// ── History ──

function getHistory() {
  return readHistory().slice(0, MAX_HISTORY);
}

// ── Public trigger (called from notes module) ──

const TRIGGER_MIN_INTERVAL = 60 * 1000;
let lastTriggerAt = 0;

function triggerBackup() {
  const cfg = getCfg();
  const sync = cfg.sync || {};
  if (!sync.webdavUrl || syncInProgress) return;
  const now = Date.now();
  if (now - lastTriggerAt < TRIGGER_MIN_INTERVAL) return;
  lastTriggerAt = now;
  backup().catch(err => logger.warn('Sync', '自动备份失败: ' + err.message));
}

// ── Drive sync ──

let driveSyncInProgress = false;
let driveSyncPending = false;

async function runDriveSync() {
  const cfg = getCfg();
  const syncCfg = cfg.sync || {};
  if (!syncCfg.webdavUrl) {
    logger.info('Drive', 'WebDAV 未连接，跳过同步');
    return { skipped: true };
  }

  // Count local files before syncing
  let files = 0, size = 0;
  try {
    const counts = countDirSync(DRIVE_DIR);
    files = counts.files;
    size = counts.size;
  } catch { /* ignore */ }

  const startTime = new Date();
  let status = 'ok';
  let errMsg = null;
  let errRaw = null;

  try {
    const remotePath = 'syncremote:worm-panel-backup/drive';
    await webdavExec(['mkdir', remotePath], syncCfg).catch(() => {});
    await webdavExec(['sync', DRIVE_DIR, remotePath, '--progress', '--stats-one-line'], syncCfg, SYNC_TIMEOUT);
    logger.info('Drive', '备份盘同步完成');
  } catch (e) {
    status = 'fail';
    errRaw = e.message;
    errMsg = friendlyError(e.message);
    logger.error('Drive', '同步失败', e);
  }

  // Record history
  const record = { time: startTime.toISOString(), status, files, size, error: errMsg, detail: errRaw || undefined, source: 'drive' };
  addHistoryRecord(record);
  const updatedCfg = getCfg();
  const s = updatedCfg.sync || {};
  // 备份盘同步使用独立状态字段，避免覆盖笔记备份的 lastStatus 导致告警误恢复
  updatedCfg.sync = { ...s, driveLastSync: startTime.toISOString(), driveLastStatus: status };
  config.save(updatedCfg);

  return { success: status === 'ok', files, size };
}

async function syncDrive() {
  const cfg = getCfg();
  const syncCfg = cfg.sync || {};
  if (!syncCfg.webdavUrl) {
    logger.info('Drive', 'WebDAV 未连接，跳过同步');
    return { skipped: true };
  }
  if (driveSyncInProgress) {
    // 同步期间的新变更不直接丢弃，当前同步结束后再补跑一次
    driveSyncPending = true;
    logger.info('Drive', '同步进行中，稍后补同步');
    return { skipped: true };
  }

  driveSyncInProgress = true;
  let result = { success: true };
  try {
    do {
      driveSyncPending = false;
      result = await runDriveSync();
    } while (driveSyncPending);
  } finally {
    driveSyncInProgress = false;
  }
  return result;
}

function countDirSync(dirPath) {
  let files = 0, size = 0;
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        const sub = countDirSync(fullPath);
        files += sub.files;
        size += sub.size;
      } else {
        files++;
        size += fs.statSync(fullPath).size;
      }
    }
  } catch { /* ignore */ }
  return { files, size };
}

function isDriveSyncing() {
  return driveSyncInProgress;
}

module.exports = {
  checkInstall,
  generateAuthUrl,
  completeAuth,
  disconnect,
  backup,
  restore,
  getStatus,
  getHistory,
  triggerBackup,
  syncDrive,
  isDriveSyncing
};
