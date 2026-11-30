const fs = require('fs');
const path = require('path');

const ECOSYSTEM_PATHS = [
  path.join(__dirname, '..', '..', 'ecosystem.config.js'),
  '/opt/worm-panel/ecosystem.config.js',
  process.cwd() + '/ecosystem.config.js'
];

let pm2Client = null;

function getClient() {
  if (!pm2Client) {
    pm2Client = require('pm2');
  }
  return pm2Client;
}

function promisify(fn) {
  return (...args) => new Promise((resolve, reject) => {
    fn(...args, (err, result) => {
      if (err) reject(err);
      else resolve(result);
    });
  });
}

async function connect() {
  const pm2 = getClient();
  return new Promise((resolve, reject) => {
    pm2.connect(err => {
      if (err && err.message && err.message.includes('already connected')) {
        return resolve();
      }
      if (err) reject(err);
      else resolve();
    });
  });
}

function disconnect() {
  if (pm2Client) {
    try { pm2Client.disconnect(); } catch {}
    pm2Client = null;
  }
}

function bindClient() {
  const c = getClient();
  return {
    list: promisify(c.list.bind(c)),
    restart: promisify(c.restart.bind(c)),
    stop: promisify(c.stop.bind(c)),
    reload: promisify(c.reload.bind(c)),
    delete: promisify(c.delete.bind(c)),
    start: promisify(c.start.bind(c))
  };
}

// pm2 模块是进程内单例，connect/disconnect 并发交错会让别的请求中途断连。
// 所有 PM2 操作排成一条队列：连接 → 执行 → 断开（finally 保证出错也断开）。
// 单个任务超时后放弃等待并强制断开，避免 PM2 守护进程卡住时整条队列被堵死。
// 注意：超时只能「放弃等待」，无法中止 pm2 侧已经发出的命令。像 updateProcess 这种
// 「先 delete 再 start」的操作若在 start 阶段超时，进程会停在已删除未启动的中间态，
// 需要用户重新点一次启动；reloadAll 超时则可能只重载了一部分进程。
// 因此慢操作（遍历全部进程、等待应用启动）单独使用 SLOW_OP_TIMEOUT_MS。
const OP_TIMEOUT_MS = 30000;
const SLOW_OP_TIMEOUT_MS = 90000;
let queue = Promise.resolve();
function withClient(fn, timeoutMs = OP_TIMEOUT_MS) {
  const run = queue.then(async () => {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('PM2 操作超时')), timeoutMs);
    });
    try {
      return await Promise.race([
        (async () => {
          await connect();
          return fn(bindClient());
        })(),
        timeout
      ]);
    } finally {
      clearTimeout(timer);
      disconnect();
    }
  });
  queue = run.catch(() => {});
  return run;
}

// 进程名用于拼日志路径，只允许安全字符
function assertSafeName(name) {
  if (typeof name !== 'string' || !/^[a-zA-Z0-9._\-]+$/.test(name) || name.includes('..')) {
    throw new Error('进程名不合法');
  }
}

async function list() {
  const processes = await withClient(client => client.list());
  return processes.map(p => ({
    name: p.name,
    pid: p.pid,
    status: p.pm2_env?.status || 'unknown',
    cpu: p.monit?.cpu || 0,
    memory: p.monit?.memory || 0,
    uptime: p.pm2_env?.pm_uptime ? Math.floor((Date.now() - p.pm2_env.pm_uptime) / 1000) : 0,
    restarts: p.pm2_env?.restart_time || 0,
    execMode: p.pm2_env?.exec_mode || 'fork',
    watch: p.pm2_env?.watch || false,
    version: p.pm2_env?.version || ''
  }));
}

async function restart(name) {
  await withClient(client => client.restart(name));
}

async function stop(name) {
  await withClient(client => client.stop(name));
}

async function reload(name) {
  await withClient(client => client.reload(name));
}

async function reloadAll() {
  return withClient(async client => {
    let names = [];
    try {
      const processes = await client.list();
      names = processes.map(p => p.name);
    } catch {
      names = [];
    }

    // 无进程时为空操作
    const reloaded = [];
    for (const name of names) {
      try {
        await client.reload(name);
        reloaded.push(name);
      } catch {
        // 单个进程 reload 失败不影响其余进程
      }
    }
    return reloaded;
  }, SLOW_OP_TIMEOUT_MS);
}

async function start(name) {
  await withClient(async client => {
    // 检查进程是否已在 PM2 列表中
    const processes = await client.list();
    const proc = processes.find(p => p.name === name);

    if (proc) {
      // 进程存在（可能是 stopped 状态），直接 restart
      await client.restart(name);
    } else {
      // 进程完全不在 PM2 中，尝试从 ecosystem 配置启动
      const configPath = getConfigPath();
      if (configPath && fs.existsSync(configPath)) {
        await client.start({
          script: configPath,
          args: ['--only', name]
        });
      } else {
        throw new Error(`进程 ${name} 不存在且未找到 ecosystem 配置`);
      }
    }
  }, SLOW_OP_TIMEOUT_MS);
}

async function removeProcess(name) {
  await withClient(client => client.delete(name));
}

const LOG_DIRS = [
  path.join(process.env.HOME || '/root', '.pm2', 'logs'),
  '/opt/worm-panel/data/logs',
  '/root/worm-panel/data/logs'
];

function clearLogs(name) {
  assertSafeName(name);
  let deleted = false;
  for (const logDir of LOG_DIRS) {
    for (const suffix of ['-out.log', '-error.log']) {
      const logFile = path.join(logDir, `${name}${suffix}`);
      if (fs.existsSync(logFile)) {
        fs.unlinkSync(logFile);
        deleted = true;
      }
    }
  }
  return deleted;
}

function getLogs(name, lines = 200) {
  assertSafeName(name);
  for (const logDir of LOG_DIRS) {
    const logFile = path.join(logDir, `${name}-out.log`);
    if (fs.existsSync(logFile)) {
      const content = fs.readFileSync(logFile, 'utf8');
      const logLines = content.split('\n').filter(Boolean);
      return logLines.slice(-lines).join('\n');
    }
  }

  throw new Error('日志文件不存在');
}

async function describe(name) {
  const processes = await withClient(client => client.list());
  const proc = processes.find(p => p.name === name);
  if (!proc) throw new Error(`进程 ${name} 不存在`);
  return proc;
}

// 先 delete 再 start，两段都可能耗时；超时只会放弃等待，进程可能停在「已删除未启动」
async function updateProcess(name, updates) {
  return withClient(async client => {
    // Get current process to read existing props
    const processes = await client.list();
    const proc = processes.find(p => p.name === name);

    // Delete old process
    try { await client.delete(name); } catch {}

    // Build new start options
    const env = { ...(proc?.pm2_env?.env || {}) };
    if (updates.port) {
      env.PORT = String(updates.port);
    } else if (updates.port === '' || updates.port === null) {
      delete env.PORT;
    }

    const options = {
      script: updates.script || proc?.pm2_env?.pm_exec_path || name,
      name: updates.name || name,
      cwd: updates.cwd || proc?.pm2_env?.pm_cwd || process.cwd(),
      interpreter: updates.interpreter || proc?.pm2_env?.exec_interpreter || undefined,
      env,
      log_date_format: 'MM-DD HH:mm:ss'
    };
    if (updates.args) {
      options.args = typeof updates.args === 'string'
        ? updates.args.split(' ').filter(Boolean)
        : updates.args;
    }

    await client.start(options);
    return options;
  }, SLOW_OP_TIMEOUT_MS);
}

function getConfigPath() {
  for (const p of ECOSYSTEM_PATHS) {
    if (fs.existsSync(p)) return p;
  }
  return ECOSYSTEM_PATHS[0];
}

function getConfig() {
  const configPath = getConfigPath();
  if (!fs.existsSync(configPath)) return '';
  return fs.readFileSync(configPath, 'utf8');
}

function saveConfig(content) {
  const configPath = getConfigPath();
  fs.writeFileSync(configPath, content, 'utf8');
  return configPath;
}

module.exports = { list, restart, stop, reload, reloadAll, start, describe, updateProcess, removeProcess, withClient, OP_TIMEOUT_MS, SLOW_OP_TIMEOUT_MS, getLogs, clearLogs, getConfig, saveConfig };
