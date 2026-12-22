const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', '..', 'data');
const CONFIG_PATH = path.join(DATA_DIR, 'config.json');

// 可在「系统设置」调整的参数，缺失时不写回 config.json，只按默认值生效
const DEFAULT_SETTINGS = {
  dashboardRefresh: 5,   // 仪表盘刷新间隔（秒）
  syncInterval: 12,      // 云备份自动同步周期（小时），0 = 关闭
  editMaxSize: 1,        // 在线编辑文件大小上限（MB）
  uploadMaxSize: 500,    // 上传 / 直链单文件大小上限（MB）
  metricsRetentionDays: 7, // 指标聚合数据保留天数
  trafficIfaces: '',     // 流量统计网卡，逗号分隔；留空 = 自动选择默认路由网卡
  trafficQuotaGB: 0,     // 月流量配额（GB），0 = 不设配额
  trafficResetDay: 1     // 流量计费周期起始日（1-28）
};

// 告警通道默认值：全部关闭，凭据留空。深层字段由 notify.getAlertConfig 合并
const DEFAULT_ALERTS = {
  telegram: { enabled: false, botToken: '', chatId: '', apiBase: '' },
  email: { enabled: false, host: '', port: 465, user: '', pass: '', from: '', to: [], allowInsecure: false },
  webhook: { enabled: false, url: '', method: 'POST', contentType: 'json', headers: {}, body: '' },
  rules: {}
};

const DEFAULT_CONFIG = {
  version: 1,
  initialized: false,
  port: 4567,
  mode: 'standalone',
  domain: null,
  passwordHash: '',
  setupToken: null,
  transferApiKey: null,
  settings: { ...DEFAULT_SETTINGS },
  alerts: { ...DEFAULT_ALERTS },
};

function ensureDataDir() {
  const dirs = [DATA_DIR, path.join(DATA_DIR, 'notes'), path.join(DATA_DIR, 'backups'), path.join(DATA_DIR, 'logs'), path.join(DATA_DIR, 'drive'), path.join(DATA_DIR, 'cron-history')];
  for (const d of dirs) {
    if (!fs.existsSync(d)) {
      fs.mkdirSync(d, { recursive: true });
    }
  }
}

let corruptBackedUp = false;

function load() {
  ensureDataDir();
  if (!fs.existsSync(CONFIG_PATH)) {
    save(DEFAULT_CONFIG);
    return { ...DEFAULT_CONFIG };
  }
  try {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
    return { ...DEFAULT_CONFIG, ...JSON.parse(raw) };
  } catch {
    // 解析失败：保留损坏文件的副本，避免后续 save 把密码哈希等数据永久覆盖。
    // load() 调用频繁，同一个进程只备份一次，避免磁盘上堆满副本
    if (!corruptBackedUp) {
      corruptBackedUp = true;
      try { fs.copyFileSync(CONFIG_PATH, `${CONFIG_PATH}.corrupt-${Date.now()}`); } catch {}
    }
    return { ...DEFAULT_CONFIG };
  }
}

// 先写临时文件再 rename，进程中途崩溃也不会留下写了一半的 config.json
function save(config) {
  ensureDataDir();
  const tmp = `${CONFIG_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2), 'utf8');
  fs.renameSync(tmp, CONFIG_PATH);
}

// 合并默认值，避免老配置里只写了部分字段时读到 undefined
function getSettings(cfg) {
  const current = cfg || load();
  return { ...DEFAULT_SETTINGS, ...(current.settings || {}) };
}

module.exports = { load, save, getSettings, DEFAULT_CONFIG, DEFAULT_SETTINGS, DEFAULT_ALERTS };
