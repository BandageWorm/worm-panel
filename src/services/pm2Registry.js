const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

// ── 统一应用配置（单一数据源）──
// data/pm2-apps.json 同时保存 Git 部署项目的源信息，以及手工编辑/托管进程的完整启动配置。
// PM2 守护进程里的 pm2_env 只作为运行态，不再作为配置来源；所有写操作都必须先改这里再同步 PM2。

const APP_ROOT = path.join(__dirname, '..', '..');
const DATA_DIR = process.env.WORM_DATA_DIR ? path.resolve(process.env.WORM_DATA_DIR) : path.join(APP_ROOT, 'data');
const APPS_FILE = path.join(DATA_DIR, 'pm2-apps.json');
const LEGACY_WORKERS_FILE = path.join(DATA_DIR, 'workers.json');
const WORKERS_CODE_DIR = path.join(DATA_DIR, 'workers');
const LOG_DIR = path.join(DATA_DIR, 'logs');

const ALLOWED_TYPES = ['worker', 'generic', 'custom'];
const ALLOWED_COMMANDS = ['npm', 'npx', 'node', 'pnpm', 'yarn', 'bun'];
// 会被 PM2 单独解析、或覆盖后会影响运行行为的字段，不保存进 options
const PM2_OPTION_KEYS = [
  'exec_mode', 'instances', 'watch', 'ignore_watch', 'watch_delay', 'autorestart',
  'restart_delay', 'exp_backoff_restart_delay', 'max_memory_restart', 'kill_timeout',
  'listen_timeout', 'wait_ready', 'shutdown_with_message', 'node_args', 'cron_restart',
  'namespace', 'source_map_support', 'time', 'merge_logs', 'max_restarts', 'min_uptime',
  'log_date_format', 'treekill', 'instance_var', 'increment_var', 'stop_exit_codes', 'force'
];
// PM2 自己注入到 pm2_env.env 里的变量：从运行态回填配置时必须剔除，否则会把旧进程名的身份带进新进程
const ENV_IGNORE_PREFIXES = ['PM2_'];
const ENV_IGNORE_KEYS = new Set([
  'unique_id', 'NODE_APP_INSTANCE', 'INVOCATION_ID', 'JOURNAL_STREAM', 'SYSTEMD_EXEC_PID',
  'LISTEN_FDS', 'LISTEN_PID', 'NOTIFY_SOCKET', 'PWD', '_', 'SHLVL'
]);
// Common.isConfigFile 用的是 indexOf，PM2 会把含这些片段的名字当成配置文件解析
const CONFIG_NAME_PARTS = ['.json', '.yml', '.yaml', '.config.js', '.config.cjs', '.config.mjs'];

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function deepClone(value) {
  return JSON.parse(JSON.stringify(value === undefined ? null : value));
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function normalizeEnv(raw) {
  const env = {};
  if (!isPlainObject(raw)) return env;
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined || value === null) continue;
    env[String(key)] = String(value);
  }
  return env;
}

// 解析带引号的启动参数，避免含空格的参数被拆散
function parseArgs(input) {
  if (Array.isArray(input)) return input.map(String);
  const str = String(input === undefined || input === null ? '' : input);
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(str)) !== null) {
    out.push(m[1] !== undefined ? m[1] : (m[2] !== undefined ? m[2] : m[3]));
  }
  return out;
}

function formatArgs(input) {
  const args = parseArgs(input);
  if (!args.length) return '';
  return args.map(a => (/[\s"'`$|&;<>(){}]/.test(a) ? `"${String(a).replace(/"/g, '\\"')}"` : a)).join(' ');
}

// ── 名字 / 端口 / 仓库等校验 ──

function validateAppName(name) {
  if (typeof name !== 'string' || !name) throw httpError(400, '进程名不能为空');
  if (name.length > 64) throw httpError(400, '进程名不能超过 64 个字符');
  if (name === 'all' || name === '.' || name === '..' || name.includes('..')) {
    throw httpError(400, '进程名不合法：不能使用 PM2 保留名或包含 ..');
  }
  // PM2 的 API 会把纯数字当作 pm_id，也会把 /.../ 当成正则
  if (!Number.isNaN(Number(name))) throw httpError(400, '进程名不能是纯数字');
  if (name.startsWith('/') || name.endsWith('/')) throw httpError(400, '进程名不能以 / 开头或结尾');
  if (!/^[A-Za-z0-9._-]+$/.test(name)) {
    throw httpError(400, '进程名只能包含字母、数字、-、_、.');
  }
  const lower = name.toLowerCase();
  if (CONFIG_NAME_PARTS.some(part => lower.includes(part))) {
    throw httpError(400, '进程名不能包含 .json、.yml、.yaml 或 .config.js 等 PM2 配置文件名片段');
  }
  return name;
}

function normalizePort(value, { allowEmpty = true } = {}) {
  if (value === undefined || value === null || value === '') {
    if (allowEmpty) return null;
    throw httpError(400, '端口不能为空');
  }
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw httpError(400, '端口必须是 1-65535 之间的整数');
  }
  return n;
}

function validateRepo(repo) {
  if (!repo || typeof repo !== 'string') throw httpError(400, 'repo 地址不能为空');
  const safePattern = /^(https?:\/\/[^\s;|&`$]+|git:\/\/[^\s;|&`$]+|git@[^\s;|&`$]+:[^\s;|&`$]+)$/;
  if (!safePattern.test(repo)) throw httpError(400, 'repo 地址格式不合法');
}

function validateBranch(branch) {
  if (!branch) return;
  const safePattern = /^[a-zA-Z0-9._\-\/]+$/;
  if (!safePattern.test(branch)) throw httpError(400, '分支名包含非法字符');
}

function validateEntry(entry) {
  if (entry === undefined || entry === null || entry === '') return;
  if (
    typeof entry !== 'string' ||
    entry.startsWith('/') ||
    entry.includes('\\') ||
    entry.includes('..') ||
    !/^[A-Za-z0-9._][A-Za-z0-9._\-\/]*$/.test(entry) ||
    entry.split('/').some(seg => !seg || seg === '.' || seg === '..')
  ) {
    throw httpError(400, '入口文件路径不合法');
  }
}

function validateCommand(command) {
  const bin = String(command || 'npm start').trim().split(/\s+/)[0];
  if (!ALLOWED_COMMANDS.includes(bin)) {
    throw httpError(400, `不允许的启动命令: ${bin}，仅支持: ${ALLOWED_COMMANDS.join(', ')}`);
  }
}

function isInsideDir(root, target) {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  return resolvedTarget !== resolvedRoot && resolvedTarget.startsWith(resolvedRoot + path.sep);
}

function resolveProjectPath(name) {
  validateAppName(name);
  const root = path.resolve(WORKERS_CODE_DIR);
  const target = path.resolve(root, name);
  if (target === root || !target.startsWith(root + path.sep)) throw httpError(400, '项目路径不合法');
  return target;
}

// 优先使用记录中的路径（重命名后目录可能仍是旧名），但必须位于 data/workers 内
function resolveRecordPath(record) {
  let projectPath = resolveProjectPath(record.name);
  if (record.path) {
    const root = path.resolve(WORKERS_CODE_DIR);
    const recPath = path.resolve(record.path);
    if (recPath !== root && recPath.startsWith(root + path.sep)) projectPath = recPath;
  }
  return projectPath;
}

// ── PATH / 可执行文件解析 ──

function buildPath() {
  const paths = process.env.PATH ? process.env.PATH.split(path.delimiter) : [];
  const nvmDir = process.env.NVM_DIR || path.join(process.env.HOME || '/root', '.nvm');
  try {
    const nvmNodePath = path.join(nvmDir, 'versions', 'node');
    if (fs.existsSync(nvmNodePath)) {
      const versions = fs.readdirSync(nvmNodePath);
      if (versions.length > 0) {
        const parseVer = v => String(v).replace(/^v/, '').split('.').map(n => parseInt(n, 10) || 0);
        const sorted = [...versions].sort((a, b) => {
          const pa = parseVer(a);
          const pb = parseVer(b);
          for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
            const diff = (pa[i] || 0) - (pb[i] || 0);
            if (diff !== 0) return diff;
          }
          return 0;
        });
        const latest = sorted[sorted.length - 1];
        paths.unshift(path.join(nvmNodePath, latest, 'bin'));
      }
    }
  } catch {}
  paths.unshift(path.join(nvmDir, 'bin'));
  return paths.join(path.delimiter);
}

function resolveBin(bin) {
  try {
    const out = execFileSync('which', [bin], {
      encoding: 'utf8',
      env: { ...process.env, PATH: buildPath() },
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
    return out.split('\n')[0] || null;
  } catch {
    return null;
  }
}

function resolveNpxBin() {
  return resolveBin('npx') || 'npx';
}

// ── 记录格式 ──

function pickOptions(raw) {
  const out = {};
  if (!isPlainObject(raw)) return out;
  for (const key of PM2_OPTION_KEYS) {
    if (raw[key] !== undefined) out[key] = deepClone(raw[key]);
  }
  if (raw.out_file !== undefined) out.out_file = String(raw.out_file);
  if (raw.error_file !== undefined) out.error_file = String(raw.error_file);
  return out;
}

function normalizeRecord(raw) {
  if (!isPlainObject(raw)) throw httpError(500, '应用配置记录格式无效');
  let type = 'worker';
  if (raw.type === 'generic') type = 'generic';
  else if (raw.type === 'custom') type = 'custom';
  else if (raw.type === 'worker' || raw.type === undefined) type = 'worker';
  else throw httpError(500, `未知的应用类型: ${raw.type}`);

  const base = { name: raw.name, type };
  if (raw.createdAt) base.createdAt = raw.createdAt;
  if (raw.updatedAt) base.updatedAt = raw.updatedAt;

  if (type === 'custom') {
    return {
      ...base,
      script: raw.script === undefined ? '' : String(raw.script),
      args: parseArgs(raw.args),
      cwd: raw.cwd === undefined ? '' : String(raw.cwd),
      interpreter: raw.interpreter === undefined ? '' : String(raw.interpreter),
      env: normalizeEnv(raw.env),
      options: pickOptions(raw.options)
    };
  }

  return {
    ...base,
    repo: raw.repo,
    branch: raw.branch || 'main',
    ...(type === 'worker' ? { entry: raw.entry || 'index.js' } : {}),
    ...(type === 'generic' ? { command: raw.command || 'npm start' } : {}),
    port: raw.port === undefined || raw.port === null || raw.port === '' ? null : Number(raw.port),
    path: raw.path,
    ...(type === 'worker' && raw.command !== undefined ? { command: raw.command } : {})
  };
}

function normalizeApps(rawApps) {
  if (!Array.isArray(rawApps)) throw httpError(500, '统一配置文件格式错误（应为数组）');
  const apps = rawApps.map(normalizeRecord);
  const seen = new Set();
  for (const app of apps) {
    if (seen.has(app.name)) throw httpError(500, `统一配置文件存在重复的应用名: ${app.name}`);
    seen.add(app.name);
  }
  return apps;
}

// ── 文件读写 ──

function readJsonApps(file) {
  const text = fs.readFileSync(file, 'utf8');
  try {
    return JSON.parse(text);
  } catch (err) {
    throw httpError(500, `读取 ${path.basename(file)} 失败: ${err.message}`);
  }
}

function writeApps(apps) {
  const normalized = normalizeApps(apps);
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const json = JSON.stringify(normalized, null, 2) + '\n';
  const tmp = `${APPS_FILE}.tmp-${process.pid}-${Date.now()}`;
  try {
    if (fs.existsSync(APPS_FILE)) {
      try { fs.copyFileSync(APPS_FILE, `${APPS_FILE}.bak`); } catch {}
    }
    fs.writeFileSync(tmp, json, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, APPS_FILE);
    try { fs.chmodSync(APPS_FILE, 0o600); } catch {}
  } finally {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
  }
}

// 首次读取时把旧的 workers.json 迁移到统一配置源；迁移后旧文件不再参与读写
function readApps() {
  if (fs.existsSync(APPS_FILE)) return normalizeApps(readJsonApps(APPS_FILE));
  if (fs.existsSync(LEGACY_WORKERS_FILE)) {
    const legacy = normalizeApps(readJsonApps(LEGACY_WORKERS_FILE));
    writeApps(legacy);
    return legacy;
  }
  return [];
}

function listApps() {
  return deepClone(readApps());
}

function getApp(name) {
  const found = readApps().find(app => app.name === name);
  return found ? deepClone(found) : null;
}

function upsertApp(record, previousName) {
  const apps = readApps();
  const rec = normalizeRecord(record);
  rec.updatedAt = new Date().toISOString();
  const targetOld = previousName || rec.name;
  const idx = apps.findIndex(app => app.name === targetOld);
  if (apps.some(app => app.name === rec.name && app.name !== targetOld)) {
    throw httpError(409, `已存在同名应用: ${rec.name}`);
  }
  if (idx >= 0) {
    // 重命名/更新时继承原记录的创建时间，避免每次保存都变成“新应用”
    if (!rec.createdAt) rec.createdAt = apps[idx].createdAt || rec.updatedAt;
    apps[idx] = rec;
  }
  else {
    if (previousName && previousName !== rec.name) throw httpError(404, `应用记录不存在: ${previousName}`);
    if (!rec.createdAt) rec.createdAt = rec.updatedAt;
    apps.push(rec);
  }
  writeApps(apps);
  return deepClone(rec);
}

function removeApp(name) {
  const apps = readApps();
  const idx = apps.findIndex(app => app.name === name);
  if (idx < 0) return false;
  apps.splice(idx, 1);
  writeApps(apps);
  return true;
}

function getAppsFile() {
  return APPS_FILE;
}

function getDataDir() {
  return DATA_DIR;
}

function getLogDir() {
  return LOG_DIR;
}

function getWorkersCodeDir() {
  return WORKERS_CODE_DIR;
}

// ── 校验完整记录 ──

function validateCustomRecord(record) {
  if (typeof record.script !== 'string' || !record.script.trim()) throw httpError(400, '启动命令不能为空');
  if (/\s/.test(record.script)) throw httpError(400, '启动命令只填可执行文件或脚本路径，参数请填在启动参数中');
  const script = record.script;
  if (path.isAbsolute(script) || script.includes('/')) {
    if (!fs.existsSync(script)) throw httpError(400, `启动命令不存在: ${script}`);
    if (!fs.statSync(script).isFile()) throw httpError(400, `启动命令不是文件: ${script}`);
  } else if (!resolveBin(script)) {
    throw httpError(400, `找不到启动命令: ${script}`);
  }

  if (typeof record.cwd !== 'string' || !record.cwd.trim()) throw httpError(400, '工作目录不能为空');
  if (!path.isAbsolute(record.cwd)) throw httpError(400, '工作目录必须是绝对路径');
  if (!fs.existsSync(record.cwd) || !fs.statSync(record.cwd).isDirectory()) {
    throw httpError(400, `工作目录不存在: ${record.cwd}`);
  }

  if (!Array.isArray(record.args) || record.args.some(a => typeof a !== 'string')) {
    throw httpError(400, '启动参数必须是字符串数组');
  }
  if (!isPlainObject(record.env)) throw httpError(400, '环境变量格式不合法');

  const interp = record.interpreter;
  if (interp) {
    const allowed = /^(node(@[\w.-]+)?|python3?|bash|sh|none)$/;
    if (!allowed.test(interp)) {
      if (!path.isAbsolute(interp) || !fs.existsSync(interp)) {
        throw httpError(400, `解释器不可用: ${interp}`);
      }
    }
  }

  const options = record.options || {};
  if (options.exec_mode && !['fork', 'fork_mode', 'cluster', 'cluster_mode'].includes(options.exec_mode)) {
    throw httpError(400, `不支持的 exec_mode: ${options.exec_mode}`);
  }
  if (options.instances !== undefined) {
    const n = Number(options.instances);
    if (!Number.isInteger(n) || n < 0) throw httpError(400, '实例数必须是大于等于 0 的整数');
  }
}

function validateGitRecord(record) {
  validateRepo(record.repo);
  validateBranch(record.branch);
  if (!record.path || typeof record.path !== 'string') throw httpError(400, '项目路径不能为空');
  if (!isInsideDir(WORKERS_CODE_DIR, record.path)) throw httpError(400, '项目路径不合法');
  if (!fs.existsSync(record.path) || !fs.statSync(record.path).isDirectory()) {
    throw httpError(400, `项目代码目录不存在: ${record.path}`);
  }
  if (record.type === 'worker') {
    validateEntry(record.entry);
    if (record.port === null || record.port === undefined) throw httpError(400, '端口不能为空');
    record.port = normalizePort(record.port, { allowEmpty: false });
  } else {
    const command = record.command || 'npm start';
    validateCommand(command);
    if (!command.trim()) throw httpError(400, '启动命令不能为空');
    record.command = command.trim();
    record.port = record.port === null || record.port === undefined || record.port === ''
      ? null
      : normalizePort(record.port, { allowEmpty: true });
  }
}

function validateRecord(record) {
  if (!isPlainObject(record)) throw httpError(400, '应用配置格式不合法');
  if (!ALLOWED_TYPES.includes(record.type)) throw httpError(400, `未知的应用类型: ${record.type}`);
  validateAppName(record.name);
  if (record.type === 'custom') validateCustomRecord(record);
  else validateGitRecord(record);
  return record;
}

// ── 启动配置生成（PM2 start 选项）──

function pm2CommonOptions(name) {
  return {
    error_file: path.join(LOG_DIR, `${name}-error.log`),
    out_file: path.join(LOG_DIR, `${name}-out.log`),
    merge_logs: true,
    log_date_format: 'MM-DD HH:mm:ss',
    max_restarts: 5,
    min_uptime: 10000
  };
}

function buildStartOptions(record) {
  if (record.type === 'worker') {
    return {
      script: resolveNpxBin(),
      args: ['wrangler', 'dev', record.entry || 'index.js', '--port', String(record.port || 8787), '--ip', '0.0.0.0', '--compatibility-date', '2026-05-03'],
      cwd: record.path,
      name: record.name,
      env: { PATH: buildPath() },
      ...pm2CommonOptions(record.name)
    };
  }

  if (record.type === 'generic') {
    const parts = String(record.command || 'npm start').trim().split(/\s+/);
    let scriptBin = parts[0];
    const resolved = resolveBin(scriptBin);
    if (resolved) scriptBin = resolved;
    const env = { PATH: buildPath() };
    if (record.port) env.PORT = String(record.port);
    return {
      script: scriptBin,
      args: parts.slice(1),
      cwd: record.path,
      name: record.name,
      env,
      ...pm2CommonOptions(record.name)
    };
  }

  // custom：options 里保留的是从 PM2 pm2_env 回填的原始字段（已剔除 script/name/env 等）
  const options = { ...pm2CommonOptions(record.name), ...(record.options || {}) };
  const out = {
    name: record.name,
    script: record.script,
    args: parseArgs(record.args),
    cwd: record.cwd,
    env: normalizeEnv(record.env),
    ...options
  };
  if (record.interpreter) out.interpreter = record.interpreter;
  return out;
}

// 从 PM2 运行态回填一条 custom 记录：供首次编辑外部进程时接管使用
function recordFromProcess(proc, overrides) {
  const env = proc.pm2_env || {};
  const cleanEnv = {};
  for (const [key, value] of Object.entries(env.env || {})) {
    if (value === undefined || value === null) continue;
    if (key === proc.name) continue;
    if (ENV_IGNORE_KEYS.has(key)) continue;
    if (ENV_IGNORE_PREFIXES.some(prefix => key.startsWith(prefix))) continue;
    cleanEnv[key] = String(value);
  }

  const options = {
    exec_mode: env.exec_mode || 'fork_mode',
    instances: typeof env.instances === 'number' ? env.instances : 1
  };
  for (const key of ['watch', 'ignore_watch', 'watch_delay', 'autorestart', 'restart_delay', 'exp_backoff_restart_delay',
    'max_memory_restart', 'kill_timeout', 'listen_timeout', 'wait_ready', 'shutdown_with_message',
    'node_args', 'cron_restart', 'namespace', 'source_map_support', 'time', 'merge_logs', 'max_restarts',
    'min_uptime', 'log_date_format', 'treekill', 'instance_var', 'increment_var', 'stop_exit_codes', 'force']) {
    if (env[key] !== undefined) options[key] = deepClone(env[key]);
  }
  if (env.pm_out_log_path) options.out_file = env.pm_out_log_path;
  if (env.pm_err_log_path) options.error_file = env.pm_err_log_path;

  const now = new Date().toISOString();
  return normalizeRecord({
    name: (overrides && overrides.name) || proc.name,
    type: 'custom',
    script: env.pm_exec_path || '',
    args: parseArgs(env.args),
    cwd: env.pm_cwd || '',
    interpreter: env.exec_interpreter || '',
    env: cleanEnv,
    options,
    createdAt: now,
    updatedAt: now
  });
}

module.exports = {
  ALLOWED_TYPES,
  ALLOWED_COMMANDS,
  PM2_OPTION_KEYS,
  CONFIG_NAME_PARTS,
  buildPath,
  resolveBin,
  resolveNpxBin,
  parseArgs,
  formatArgs,
  validateAppName,
  normalizePort,
  validateRepo,
  validateBranch,
  validateEntry,
  validateCommand,
  validateRecord,
  validateCustomRecord,
  validateGitRecord,
  resolveProjectPath,
  resolveRecordPath,
  isInsideDir,
  pm2CommonOptions,
  buildStartOptions,
  recordFromProcess,
  normalizeRecord,
  normalizeEnv,
  listApps,
  getApp,
  upsertApp,
  removeApp,
  getAppsFile,
  getDataDir,
  getLogDir,
  getWorkersCodeDir,
  readApps,
  writeApps,
  httpError,
  _test: { parseArgs, formatArgs, normalizeRecord, validateAppName, normalizePort, recordFromProcess, buildStartOptions, pickOptions }
};
