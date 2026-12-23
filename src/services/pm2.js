'use strict';

const fs = require('fs');
const registry = require('./pm2Registry');
const logger = require('../utils/logger');

const { httpError, parseArgs, normalizePort, validateEntry, validateCommand } = registry;

const OP_TIMEOUT_MS = 30000;
const SLOW_OP_TIMEOUT_MS = 90000;
const MAX_LOG_BYTES = 1024 * 1024;

// 每次操作使用独立的 PM2 API 实例：pm2 的 API 对象带有 Client 连接状态，
// 进程内共享单例时旧连接的回调会污染新连接；被超时放弃的操作也可能与新操作互相干扰。
let createClient = () => {
  const pm2 = require('pm2');
  return new pm2.custom();
};

// ── 队列与连接生命周期 ──
// 1) 所有操作按调用顺序排队（避免并发修改 PM2 状态）；
// 2) 操作超过时限只向调用方返回超时错误，后台 PM2 命令不会被强行中断；
// 3) 超时的写操作会进入 abandonedWork，后续写操作必须等它真正结束后才能开始；
// 4) 连接在操作真正结束（而不是超时返回时）才断开，确保后台收尾/回滚能完成。
let queue = Promise.resolve();
let abandonedWork = Promise.resolve();

function normalizeError(err) {
  if (Array.isArray(err)) {
    return new Error(err.map(e => (e && e.message ? e.message : String(e))).join('; ') || 'PM2 操作失败');
  }
  if (err instanceof Error) return err;
  if (err && err.message) return new Error(String(err.message));
  if (typeof err === 'string' && err) return new Error(err);
  return new Error('PM2 操作失败');
}

function callClient(api, method, ...args) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err, result) => {
      if (settled) return;
      settled = true;
      if (err) reject(normalizeError(err));
      else resolve(result);
    };
    try {
      api[method](...args, done);
    } catch (err) {
      done(err);
    }
  });
}

function bindClient(api) {
  return {
    list: (...args) => callClient(api, 'list', ...args),
    restart: (...args) => callClient(api, 'restart', ...args),
    stop: (...args) => callClient(api, 'stop', ...args),
    reload: (...args) => callClient(api, 'reload', ...args),
    delete: (...args) => callClient(api, 'delete', ...args),
    start: (...args) => callClient(api, 'start', ...args),
    dump: (...args) => callClient(api, 'dump', ...args)
  };
}

function connectClient(api) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err) => {
      if (settled) return;
      settled = true;
      if (err) reject(normalizeError(err));
      else resolve();
    };
    try {
      api.connect(done);
    } catch (err) {
      done(err);
    }
  });
}

function disconnectClient(api) {
  return new Promise((resolve) => {
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      resolve();
    };
    const timer = setTimeout(done, 1000);
    if (timer.unref) timer.unref();
    try {
      api.disconnect(() => {
        clearTimeout(timer);
        done();
      });
    } catch {
      clearTimeout(timer);
      done();
    }
  });
}

function withClient(fn, timeoutMs = OP_TIMEOUT_MS, opts = {}) {
  const mutating = opts.mutating !== false;
  const run = queue.then(() => {
    const previousAbandoned = abandonedWork;
    let api = null;
    let timer = null;
    let timedOut = false;
    let work;

    const cleanup = () => {
      if (api) {
        const current = api;
        api = null;
        disconnectClient(current);
      }
    };

    work = (async () => {
      if (mutating) await previousAbandoned;
      api = createClient();
      await connectClient(api);
      return await fn(bindClient(api));
    })();

    // 后台操作的真实结局只影响清理/后继写操作的等待，不能再抛未处理的 rejection
    work.then(cleanup, cleanup);

    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        const err = httpError(504, 'PM2 操作超时，操作可能仍在后台执行，请稍后刷新确认状态');
        err.code = 'PM2_TIMEOUT';
        reject(err);
      }, timeoutMs);
    });

    return Promise.race([work, timeout])
      .catch((err) => {
        if (timedOut) {
          // 仅写操作需要阻塞后续写操作；后继写操作会等真实工作结束后才放行
          const settled = work.catch((workErr) => {
            logger.warn('PM2', `超时后的后台操作结束: ${workErr.message || workErr}`);
          });
          abandonedWork = Promise.all([previousAbandoned, settled]).then(() => {});
        }
        throw err;
      })
      .finally(() => clearTimeout(timer));
  });

  queue = run.then(() => {}, () => {});
  return run;
}

// ── PM2 进程选择 / 基础操作 ──

function procName(p) {
  return (p && (p.name || (p.pm2_env && p.pm2_env.name))) || '';
}

function procId(p) {
  if (!p) return undefined;
  if (p.pm_id !== undefined && p.pm_id !== null) return p.pm_id;
  return p.pm2_env ? p.pm2_env.pm_id : undefined;
}

// PM2 API 会把 'all'、数字、/正则/ 以及配置文件样式的名字当成特殊参数；
// 只有“普通名字”才能直接传给 PM2，其余情况一律解析成 pm_id 再操作。
function isDirectSelectorSafe(name) {
  if (typeof name !== 'string' || !name) return false;
  if (name === 'all') return false;
  if (!Number.isNaN(Number(name))) return false;
  if (name.startsWith('/') && name.endsWith('/')) return false;
  const lower = name.toLowerCase();
  if (registry.CONFIG_NAME_PARTS.some(part => lower.includes(part))) return false;
  return true;
}

async function runOnProcesses(client, method, name, procs) {
  if (isDirectSelectorSafe(name)) return client[method](name);
  const ids = [...new Set(procs.map(procId).filter(id => id !== undefined && id !== null))];
  if (!ids.length) throw httpError(404, `进程 ${name} 不存在`);
  const results = [];
  for (const id of ids) results.push(await client[method](id));
  return results;
}

async function findProcesses(client, name) {
  const list = await client.list();
  return (Array.isArray(list) ? list : []).filter(p => procName(p) === name);
}

async function saveDumpSafely(client) {
  try {
    await client.dump();
    return null;
  } catch (err) {
    const msg = err.message || String(err);
    logger.warn('PM2', `保存开机恢复配置失败: ${msg}`);
    return msg;
  }
}

async function list() {
  const processes = await withClient(client => client.list(), OP_TIMEOUT_MS, { mutating: false });
  let recordsByName = new Map();
  try {
    recordsByName = new Map(registry.listApps().map(r => [r.name, r]));
  } catch (err) {
    logger.warn('PM2', `读取统一配置失败: ${err.message || err}`);
  }
  return (Array.isArray(processes) ? processes : []).map((p) => {
    const env = p.pm2_env || {};
    const record = recordsByName.get(p.name);
    return {
      name: p.name,
      pm_id: p.pm_id,
      pid: p.pid,
      status: env.status || 'unknown',
      cpu: p.monit && p.monit.cpu ? p.monit.cpu : 0,
      memory: p.monit && p.monit.memory ? p.monit.memory : 0,
      uptime: env.pm_uptime ? Math.floor((Date.now() - env.pm_uptime) / 1000) : 0,
      restarts: env.restart_time || 0,
      execMode: env.exec_mode || 'fork',
      instances: env.instances || 1,
      watch: env.watch || false,
      version: env.version || '',
      managed: !!record,
      kind: record ? record.type : 'external'
    };
  });
}

async function describe(name) {
  const proc = await withClient(async (client) => {
    const listRaw = await client.list();
    return (Array.isArray(listRaw) ? listRaw : []).find(p => procName(p) === name) || null;
  }, OP_TIMEOUT_MS, { mutating: false });
  if (!proc) throw httpError(404, `进程 ${name} 不存在`);
  return proc;
}

// 兼容旧调用：重启指定进程；不存在时返回 404（启动缺失进程请用 start）
async function restart(name) {
  return withClient(async (client) => {
    const procs = await findProcesses(client, name);
    if (!procs.length) throw httpError(404, `进程 ${name} 不存在`);
    await runOnProcesses(client, 'restart', name, procs);
    return { dumpError: await saveDumpSafely(client) };
  }, SLOW_OP_TIMEOUT_MS);
}

async function stop(name) {
  return withClient(async (client) => {
    const procs = await findProcesses(client, name);
    if (!procs.length) throw httpError(404, `进程 ${name} 不存在`);
    await runOnProcesses(client, 'stop', name, procs);
    return { dumpError: await saveDumpSafely(client) };
  }, SLOW_OP_TIMEOUT_MS);
}

async function reload(name) {
  return withClient(async (client) => {
    const procs = await findProcesses(client, name);
    if (!procs.length) throw httpError(404, `进程 ${name} 不存在`);
    if (!procs.every(p => p.pm2_env && p.pm2_env.exec_mode === 'cluster_mode')) {
      throw httpError(400, '只有 cluster 模式进程支持零停机重载；fork 模式请使用重启');
    }
    await runOnProcesses(client, 'reload', name, procs);
    return { dumpError: await saveDumpSafely(client) };
  }, SLOW_OP_TIMEOUT_MS);
}

// “启动”按钮：进程存在则重启；不存在时严格按统一配置记录重建，不会假成功
async function start(name) {
  return withClient(async (client) => {
    const procs = await findProcesses(client, name);
    if (procs.length) {
      await runOnProcesses(client, 'restart', name, procs);
      return { action: 'restarted', dumpError: await saveDumpSafely(client) };
    }

    const record = registry.getApp(name);
    if (!record) throw httpError(404, `进程 ${name} 不存在，且没有面板部署记录，无法启动`);
    registry.validateRecord(record);
    if (record.name !== name) throw httpError(409, `配置记录中的应用名与进程名不一致: ${record.name}`);

    await client.start(registry.buildStartOptions(record));
    const after = await client.list();
    if (!(Array.isArray(after) ? after : []).some(p => procName(p) === name)) {
      throw httpError(500, `PM2 未创建进程 ${name}`);
    }
    return { action: 'started', dumpError: await saveDumpSafely(client) };
  }, SLOW_OP_TIMEOUT_MS);
}

// 新部署：按记录启动并写入统一配置；任何一步失败都清理刚启动的进程
async function startRecord(record) {
  registry.validateRecord(record);
  return withClient(async (client) => {
    const rawList = await client.list();
    const listRaw = Array.isArray(rawList) ? rawList : [];
    if (listRaw.some(p => procName(p) === record.name)) {
      throw httpError(409, `PM2 中已存在同名进程: ${record.name}`);
    }
    if (registry.getApp(record.name)) throw httpError(409, `统一配置中已存在同名应用: ${record.name}`);

    await client.start(registry.buildStartOptions(record));
    const after = await client.list();
    if (!(Array.isArray(after) ? after : []).some(p => procName(p) === record.name)) {
      throw httpError(500, `PM2 未创建进程 ${record.name}`);
    }

    try {
      registry.upsertApp(record);
    } catch (err) {
      // 启动成功但配置写入失败：把刚创建的进程删掉，避免出现面板不可管理的幽灵进程
      try {
        const now = await client.list();
        const created = (Array.isArray(now) ? now : []).filter(p => procName(p) === record.name);
        const ids = [...new Set(created.map(procId).filter(id => id !== undefined && id !== null))];
        for (const id of ids) {
          try { await client.delete(id); } catch {}
        }
      } catch {}
      throw httpError(500, `保存统一配置失败: ${err.message}`);
    }
    return { record, dumpError: await saveDumpSafely(client) };
  }, SLOW_OP_TIMEOUT_MS);
}

// Git 更新后：进程存在则重启；缺失则按记录重建
async function restartOrStartRecord(record) {
  registry.validateRecord(record);
  return withClient(async (client) => {
    const procs = await findProcesses(client, record.name);
    if (procs.length) {
      await runOnProcesses(client, 'restart', record.name, procs);
      return { action: 'restarted', dumpError: await saveDumpSafely(client) };
    }
    await client.start(registry.buildStartOptions(record));
    const after = await client.list();
    if (!(Array.isArray(after) ? after : []).some(p => procName(p) === record.name)) {
      throw httpError(500, `PM2 未创建进程 ${record.name}`);
    }
    return { action: 'started', dumpError: await saveDumpSafely(client) };
  }, SLOW_OP_TIMEOUT_MS);
}

// 只删除 PM2 进程，不动统一配置（供 GitWorker 删除项目在清理代码目录前调用）
async function deleteByName(name) {
  return withClient(async (client) => {
    const procs = await findProcesses(client, name);
    if (procs.length) await runOnProcesses(client, 'delete', name, procs);
    return { found: procs.length > 0, dumpError: await saveDumpSafely(client) };
  }, SLOW_OP_TIMEOUT_MS);
}

// 删除面板托管的自定义进程：先删 PM2 进程，再删统一配置记录
async function removeProcess(name) {
  const record = registry.getApp(name);
  if (record && record.type !== 'custom') {
    throw httpError(400, 'Git 部署项目请在“Git 部署项目”区域删除');
  }
  return withClient(async (client) => {
    const procs = await findProcesses(client, name);
    if (!procs.length && !record) throw httpError(404, `进程 ${name} 不存在`);
    if (procs.length) await runOnProcesses(client, 'delete', name, procs);
    if (record) registry.removeApp(name);
    return {
      removedProcess: procs.length > 0,
      removedRecord: !!record,
      dumpError: await saveDumpSafely(client)
    };
  }, SLOW_OP_TIMEOUT_MS);
}

async function saveDump() {
  return withClient(async client => ({ dumpError: await saveDumpSafely(client) }), OP_TIMEOUT_MS);
}

// ── 编辑进程：统一配置 + 安全替换 + 失败回滚 ──

function applyNameUpdate(record, updates) {
  if (updates.name === undefined) return;
  const nextName = String(updates.name === null ? '' : updates.name).trim();
  if (!nextName) throw httpError(400, '进程名不能为空');
  record.name = nextName;
}

function applyPortUpdate(record, updates) {
  if (updates.port === undefined) return;
  const port = normalizePort(updates.port, { allowEmpty: true });
  if (!record.env) record.env = {};
  if (port === null) delete record.env.PORT;
  else record.env.PORT = String(port);
}

function applyCustomUpdates(record, updates) {
  applyNameUpdate(record, updates);
  if (updates.script !== undefined) record.script = String(updates.script === null ? '' : updates.script).trim();
  if (updates.args !== undefined) record.args = parseArgs(updates.args);
  if (updates.cwd !== undefined) record.cwd = String(updates.cwd === null ? '' : updates.cwd).trim();
  if (updates.interpreter !== undefined) record.interpreter = String(updates.interpreter === null ? '' : updates.interpreter).trim();
  applyPortUpdate(record, updates);
  return record;
}

function applyGitUpdates(record, updates) {
  for (const field of ['script', 'args', 'cwd', 'interpreter']) {
    if (updates[field] !== undefined) {
      throw httpError(400, `${record.type === 'worker' ? 'Worker' : '常规'}项目不支持通过“编辑进程”修改 ${field}，请修改项目定义字段并重新保存`);
    }
  }
  applyNameUpdate(record, updates);
  if (record.type === 'worker') {
    if (updates.command !== undefined) throw httpError(400, 'Worker 项目不支持修改启动命令');
    if (updates.entry !== undefined) {
      validateEntry(updates.entry);
      record.entry = String(updates.entry || '').trim() || 'index.js';
    }
    if (updates.port !== undefined) record.port = normalizePort(updates.port, { allowEmpty: false });
  } else {
    if (updates.entry !== undefined) throw httpError(400, '常规项目不支持修改入口文件');
    if (updates.command !== undefined) {
      const command = String(updates.command || '').trim();
      if (!command) throw httpError(400, '启动命令不能为空');
      validateCommand(command);
      record.command = command;
    }
    if (updates.port !== undefined) record.port = normalizePort(updates.port, { allowEmpty: true });
  }
  return record;
}

async function updateProcess(currentName, updates = {}) {
  return withClient(async (client) => {
    const listRaw = await client.list();
    const rawList = Array.isArray(listRaw) ? listRaw : [];
    const procs = rawList.filter(p => procName(p) === currentName);
    if (!procs.length) throw httpError(404, `进程 ${currentName} 不存在`);

    const existing = registry.getApp(currentName);
    let nextRecord;
    if (existing) {
      nextRecord = JSON.parse(JSON.stringify(existing));
      if (existing.type === 'custom') applyCustomUpdates(nextRecord, updates);
      else applyGitUpdates(nextRecord, updates);
    } else {
      // 首次编辑外部进程：把当前完整运行配置接管进统一数据源，再应用改动
      nextRecord = registry.recordFromProcess(procs[0]);
      applyCustomUpdates(nextRecord, updates);
    }

    registry.validateRecord(nextRecord);

    if (nextRecord.name !== currentName) {
      if (registry.getApp(nextRecord.name)) throw httpError(409, `统一配置中已存在同名应用: ${nextRecord.name}`);
      if (rawList.some(p => procName(p) === nextRecord.name && procName(p) !== currentName)) {
        throw httpError(409, `PM2 中已存在同名进程: ${nextRecord.name}`);
      }
    }

    // 回滚用的“旧启动配置”从当前实际运行态快照，而不是信任可能过期的记录
    const oldOptions = registry.buildStartOptions(registry.recordFromProcess(procs[0]));
    const newOptions = registry.buildStartOptions(nextRecord);

    let deleted = false;
    try {
      await runOnProcesses(client, 'delete', currentName, procs);
      deleted = true;

      await client.start(newOptions);
      const afterRaw = await client.list();
      const after = Array.isArray(afterRaw) ? afterRaw : [];
      if (!after.some(p => procName(p) === nextRecord.name)) {
        throw new Error(`PM2 未创建进程 ${nextRecord.name}`);
      }

      // 先确认新进程起来，再落统一配置；此时若写文件失败会进入下面的回滚分支
      // 首次接管外部进程时统一配置里还没有旧记录，不做“替换旧名”处理
      registry.upsertApp(nextRecord, existing ? currentName : undefined);

      const dumpError = await saveDumpSafely(client);
      return { name: nextRecord.name, previousName: currentName, dumpError };
    } catch (err) {
      let rollbackError = null;
      if (deleted) {
        try {
          const nowRaw = await client.list();
          const now = Array.isArray(nowRaw) ? nowRaw : [];
          const partial = now.filter(p => procName(p) === nextRecord.name || procName(p) === currentName);
          const ids = [...new Set(partial.map(procId).filter(id => id !== undefined && id !== null))];
          for (const id of ids) {
            try { await client.delete(id); } catch {}
          }
          await client.start(oldOptions);
          const restoredRaw = await client.list();
          const restored = Array.isArray(restoredRaw) ? restoredRaw : [];
          if (!restored.some(p => procName(p) === currentName)) rollbackError = '回滚启动后未找到原进程';
          else await saveDumpSafely(client);
        } catch (rollbackErr) {
          rollbackError = rollbackErr.message || String(rollbackErr);
        }
      }
      let message = `更新进程失败: ${err.message}`;
      if (deleted) {
        message += rollbackError
          ? `；回滚失败: ${rollbackError}，请检查 PM2 状态`
          : '；已回滚到原配置';
      }
      throw httpError(err.status && err.status < 500 ? err.status : 500, message);
    }
  }, SLOW_OP_TIMEOUT_MS);
}

// ── 日志：路径以 PM2 记录的实际 out_file/error_file 为准 ──

function readTailFile(filePath, lines, maxBytes = MAX_LOG_BYTES) {
  if (!filePath || !fs.existsSync(filePath)) return { missing: true, content: '' };
  const stat = fs.statSync(filePath);
  const start = Math.max(0, stat.size - maxBytes);
  const length = stat.size - start;
  if (length <= 0) return { missing: false, content: '' };
  const buf = Buffer.alloc(length);
  const fd = fs.openSync(filePath, 'r');
  try {
    fs.readSync(fd, buf, 0, length, start);
  } finally {
    fs.closeSync(fd);
  }
  let content = buf.toString('utf8');
  if (start > 0) {
    const idx = content.indexOf('\n');
    if (idx !== -1) content = content.slice(idx + 1);
  }
  const all = content.split('\n').filter(Boolean);
  return { missing: false, content: all.slice(-lines).join('\n') };
}

async function getLogs(name, lines = 200) {
  const count = Math.min(2000, Math.max(1, parseInt(lines, 10) || 200));
  const proc = await describe(name);
  const env = proc.pm2_env || {};
  const outFile = env.pm_out_log_path || '';
  const errFile = env.pm_err_log_path || '';
  if (!outFile && !errFile) throw httpError(404, '该进程没有配置日志文件');

  const parts = [];
  let anyFile = false;
  for (const [label, file] of [['标准输出 (stdout)', outFile], ['错误输出 (stderr)', errFile]]) {
    if (!file) continue;
    let result;
    try {
      result = readTailFile(file, count);
    } catch (err) {
      throw httpError(500, `读取${label}日志失败: ${err.message}`);
    }
    if (result.missing) continue;
    anyFile = true;
    if (result.content) parts.push(`----- ${label} · ${file} -----\n${result.content}`);
  }
  if (!anyFile) throw httpError(404, '日志文件不存在');
  return { logs: parts.join('\n\n'), outFile: outFile || null, errorFile: errFile || null };
}

async function clearLogs(name) {
  const proc = await describe(name);
  const env = proc.pm2_env || {};
  const files = [env.pm_out_log_path, env.pm_err_log_path].filter(Boolean);
  if (!files.length) throw httpError(404, '该进程没有配置日志文件');

  const errors = [];
  let cleared = false;
  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    try {
      fs.truncateSync(file, 0);
      cleared = true;
    } catch (err) {
      errors.push(`${file}: ${err.message}`);
    }
  }
  if (errors.length) throw httpError(500, `清空日志失败: ${errors.join('; ')}`);
  return { cleared, files };
}

// 只读预览：由统一数据源生成 PM2 启动配置，不再单独维护 ecosystem.config.js
function getConfigPreview() {
  const apps = registry.listApps();
  const options = apps.map((app) => {
    try {
      return registry.buildStartOptions(app);
    } catch (err) {
      return { name: app.name, error: err.message || String(err) };
    }
  });
  const lines = [
    '// 只读预览：以下启动配置由统一数据源 data/pm2-apps.json 生成，不是可编辑文件',
    '// 修改配置请使用进程列表中的“编辑”，或删除/更新对应的 Git 部署项目',
    `// 数据源: ${registry.getAppsFile()}`,
    `// 生成时间: ${new Date().toISOString()}`,
    '',
    `module.exports = ${JSON.stringify({ apps: options }, null, 2)};`,
    ''
  ];
  return { content: lines.join('\n'), source: registry.getAppsFile(), readOnly: true };
}

const _test = {
  setClientFactory(fn) { createClient = fn; },
  resetState() {
    queue = Promise.resolve();
    abandonedWork = Promise.resolve();
  },
  normalizeError,
  bindClient,
  runOnProcesses,
  isDirectSelectorSafe,
  readTailFile
};

module.exports = {
  list,
  restart,
  stop,
  reload,
  start,
  startRecord,
  restartOrStartRecord,
  describe,
  updateProcess,
  removeProcess,
  deleteByName,
  saveDump,
  withClient,
  OP_TIMEOUT_MS,
  SLOW_OP_TIMEOUT_MS,
  getLogs,
  clearLogs,
  getConfigPreview,
  _test
};
