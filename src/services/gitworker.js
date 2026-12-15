const fs = require('fs');
const path = require('path');
const { execFile, execFileSync } = require('child_process');
const { promisify } = require('util');
const pm2svc = require('./pm2');
const logger = require('../utils/logger');

const execFileAsync = promisify(execFile);

const DATA_DIR = path.join(__dirname, '..', '..', 'data');
const WORKERS_FILE = path.join(DATA_DIR, 'workers.json');
const WORKERS_CODE_DIR = path.join(DATA_DIR, 'workers');
const DEPLOY_TIMEOUT = 120000;

// 输入校验：只允许安全的 git repo URL
function validateRepo(repo) {
  if (!repo || typeof repo !== 'string') {
    throw new Error('repo 地址不能为空');
  }
  // 允许 https://、git://、git@host:path 格式
  const safePattern = /^(https?:\/\/[^\s;|&`$]+|git:\/\/[^\s;|&`$]+|git@[^\s;|&`$]+:[^\s;|&`$]+)$/;
  if (!safePattern.test(repo)) {
    throw new Error('repo 地址格式不合法');
  }
}

// 输入校验：分支名只允许合法字符
function validateBranch(branch) {
  if (!branch) return;
  // git 分支名：字母、数字、-、_、/、.
  const safePattern = /^[a-zA-Z0-9._\-\/]+$/;
  if (!safePattern.test(branch)) {
    throw new Error('分支名包含非法字符');
  }
}

// 输入校验：项目名只允许安全字符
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
    throw new Error('入口文件路径不合法');
  }
}

function validatePortValue(port) {
  if (port === undefined || port === null || port === '') return;
  const n = Number(port);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error('端口必须是 1-65535 之间的整数');
  }
}

// 只允许已知安全的启动命令前缀，且必须在 clone 之前校验
const ALLOWED_COMMANDS = ['npm', 'npx', 'node', 'pnpm', 'yarn', 'bun'];
function validateCommand(command) {
  const bin = String(command || 'npm start').trim().split(/\s+/)[0];
  if (!ALLOWED_COMMANDS.includes(bin)) {
    throw new Error(`不允许的启动命令: ${bin}，仅支持: ${ALLOWED_COMMANDS.join(', ')}`);
  }
}

// 浅克隆默认分支时，记录真实分支名而不是用户填的
function detectBranch(projectPath, fallback) {
  try {
    const out = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: projectPath, encoding: 'utf8' }).trim();
    return out && out !== 'HEAD' ? out : fallback;
  } catch {
    return fallback;
  }
}

function validateName(name) {
  if (!name || typeof name !== 'string') {
    throw new Error('项目名不能为空');
  }
  if (name === '.' || name === '..' || name.includes('..')) {
    throw new Error('项目名不合法');
  }
  const safePattern = /^[a-zA-Z0-9._\-]+$/;
  if (!safePattern.test(name)) {
    throw new Error('项目名只允许字母、数字、-、_、.');
  }
}

// 已登记项目的代码目录必须位于 data/workers 内
function resolveProjectPath(name) {
  const root = path.resolve(WORKERS_CODE_DIR);
  const target = path.resolve(WORKERS_CODE_DIR, name);
  if (target === root || !target.startsWith(root + path.sep)) {
    throw new Error('项目路径不合法');
  }
  return target;
}

function buildPath() {
  const paths = process.env.PATH ? process.env.PATH.split(path.delimiter) : [];
  const nvmDir = process.env.NVM_DIR || path.join(process.env.HOME || '/root', '.nvm');
  // Add nvm current node bin if resolvable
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

function getProjects() {
  if (!fs.existsSync(WORKERS_FILE)) return [];
  try {
    return JSON.parse(fs.readFileSync(WORKERS_FILE, 'utf8'));
  } catch {
    return [];
  }
}

function saveProjects(projects) {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(WORKERS_CODE_DIR)) fs.mkdirSync(WORKERS_CODE_DIR, { recursive: true });
  fs.writeFileSync(WORKERS_FILE, JSON.stringify(projects, null, 2), 'utf8');
}

// 解析 npx 完整路径
function resolveNpxBin() {
  try {
    return execFileSync('which', ['npx'], {
      encoding: 'utf8',
      env: { ...process.env, PATH: buildPath() }
    }).trim().split('\n')[0];
  } catch {
    return 'npx';
  }
}

// 经 PM2 队列启动进程；失败时清理已克隆的目录并给出可读错误。
// 应用首次启动可能要跑构建/预热，用慢操作预算，避免被默认 30s 超时误杀
async function startPm2App(options, projectPath) {
  try {
    await pm2svc.withClient(client => client.start(options), pm2svc.SLOW_OP_TIMEOUT_MS);
  } catch (startErr) {
    try { fs.rmSync(projectPath, { recursive: true, force: true }); } catch {}
    const msg = Array.isArray(startErr)
      ? startErr.map(e => e && e.message ? e.message : String(e)).join('; ')
      : (startErr && startErr.message ? startErr.message : JSON.stringify(startErr));
    throw new Error('PM2 启动失败: ' + msg);
  }
}

const deploying = new Set();

async function execDeploySteps(repo, branch, projectPath, startApp) {
  try {
    // 1. git clone — 使用 execFileAsync 避免命令注入
    logger.info('GitWorker', `Cloning ${repo} branch ${branch || 'main'}...`);
    const cloneArgs = ['clone', '--depth', '1'];
    if (branch && !['main', 'master'].includes(branch)) {
      cloneArgs.push('--branch', branch);
    }
    cloneArgs.push(repo, projectPath);

    await execFileAsync('git', cloneArgs, {
      timeout: DEPLOY_TIMEOUT,
      env: { ...process.env, PATH: buildPath() }
    });

    // 2. npm install — 使用 execFileAsync
    logger.info('GitWorker', 'Running npm install...');
    try {
      await execFileAsync('npm', ['install'], {
        cwd: projectPath,
        timeout: DEPLOY_TIMEOUT,
        env: { ...process.env, PATH: buildPath() }
      });
    } catch (e) {
      logger.warn('GitWorker', `npm install failed (non-fatal): ${e.message}`);
    }

    return await startApp();
  } catch (err) {
    // 失败时清理半成品目录，避免残留无法管理的目录
    if (!err || !String(err.message || '').startsWith('PM2 启动失败')) {
      try { fs.rmSync(projectPath, { recursive: true, force: true }); } catch {}
    }
    throw err;
  }
}

async function deploy({ repo, name, entry, branch, port }) {
  // 输入校验
  validateRepo(repo);
  validateName(name);
  validateBranch(branch);
  validateEntry(entry);
  validatePortValue(port);

  const projects = getProjects();
  if (projects.find(p => p.name === name)) {
    throw new Error(`项目 "${name}" 已存在`);
  }
  if (deploying.has(name)) {
    throw new Error(`项目 "${name}" 正在部署中`);
  }
  deploying.add(name);

  const projectPath = resolveProjectPath(name);
  try {
    if (!fs.existsSync(WORKERS_CODE_DIR)) fs.mkdirSync(WORKERS_CODE_DIR, { recursive: true });
    if (fs.existsSync(projectPath)) fs.rmSync(projectPath, { recursive: true, force: true });

    const record = await execDeploySteps(repo, branch, projectPath, async () => {
      // 3. pm2 start wrangler dev (local miniflare)
      logger.info('GitWorker', `Starting pm2 with wrangler dev on port ${port || 8787}...`);
      const npxBin = resolveNpxBin();

      await startPm2App({
        script: npxBin,
        args: ['wrangler', 'dev', entry || 'index.js', '--port', String(port || 8787), '--ip', '0.0.0.0', '--compatibility-date', '2026-05-03'],
        cwd: projectPath,
        name,
        env: { PATH: buildPath() },
        error_file: path.join(DATA_DIR, 'logs', `${name}-error.log`),
        out_file: path.join(DATA_DIR, 'logs', `${name}-out.log`),
        merge_logs: true,
        log_date_format: 'MM-DD HH:mm:ss',
        max_restarts: 5,
        min_uptime: 10000
      }, projectPath);

      // 4. Save record
      const rec = {
        name,
        repo,
        entry: entry || 'index.js',
        branch: detectBranch(projectPath, branch || 'main'),
        port: port || 8787,
        path: projectPath,
        createdAt: new Date().toISOString()
      };
      const latestProjects = getProjects();
      latestProjects.push(rec);
      saveProjects(latestProjects);
      return rec;
    });

    logger.info('GitWorker', `Deployed ${name} successfully`);
    return record;
  } finally {
    deploying.delete(name);
  }
}

// 项目列表与 PM2 运行状态合并：PM2 不可用时降级为 unknown，不影响列表返回
async function listProjectsWithStatus() {
  const projects = getProjects();
  let byName = null;

  try {
    const pm2List = await require('./pm2').list();
    byName = new Map((pm2List || []).map(p => [p.name, p]));
  } catch (err) {
    logger.warn('GitWorker', '查询 PM2 状态失败: ' + (err.message || err));
  }

  return projects.map(project => {
    if (!byName) {
      return { ...project, runtime: { status: 'unknown' } };
    }
    const proc = byName.get(project.name);
    if (!proc) {
      return { ...project, runtime: { status: 'missing' } };
    }
    return {
      ...project,
      runtime: {
        status: proc.status || 'unknown',
        pid: proc.pid,
        restarts: proc.restarts,
        cpu: proc.cpu,
        memory: proc.memory,
        uptime: proc.uptime
      }
    };
  });
}

function renameProject(oldName, newName) {
  validateName(newName);
  const projects = getProjects();
  const project = projects.find(p => p.name === oldName);
  if (!project) return false;
  project.name = newName;
  saveProjects(projects);
  return true;
}

async function removeProject(name) {
  validateName(name);

  const projects = getProjects();
  const idx = projects.findIndex(p => p.name === name);
  let projectPath = resolveProjectPath(name);
  if (idx !== -1 && projects[idx].path) {
    const root = path.resolve(WORKERS_CODE_DIR);
    const recPath = path.resolve(projects[idx].path);
    if (recPath !== root && recPath.startsWith(root + path.sep)) {
      projectPath = recPath;
    }
  }

  // Stop & delete pm2 process (tolerate if not found)
  await pm2svc.withClient(client => client.delete(name)).catch(() => {});

  // Delete local files
  try { fs.rmSync(projectPath, { recursive: true, force: true }); } catch {}

  // Remove record if exists
  if (idx !== -1) {
    projects.splice(idx, 1);
    saveProjects(projects);
  }

  logger.info('GitWorker', `Removed ${name} successfully`);
}

async function deployGeneric({ repo, name, branch, command, port }) {
  // 输入校验
  validateRepo(repo);
  validateName(name);
  validateBranch(branch);
  validateCommand(command);
  validatePortValue(port);

  const projects = getProjects();
  if (projects.find(p => p.name === name)) {
    throw new Error(`项目 "${name}" 已存在`);
  }
  if (deploying.has(name)) {
    throw new Error(`项目 "${name}" 正在部署中`);
  }
  deploying.add(name);

  const projectPath = resolveProjectPath(name);
  try {
    if (!fs.existsSync(WORKERS_CODE_DIR)) fs.mkdirSync(WORKERS_CODE_DIR, { recursive: true });
    if (fs.existsSync(projectPath)) fs.rmSync(projectPath, { recursive: true, force: true });

    const record = await execDeploySteps(repo, branch, projectPath, async () => {
      // 3. 解析命令为 script + args（白名单方式）
      const cmd = command || 'npm start';
      const parts = cmd.trim().split(/\s+/);
      let scriptBin = parts[0];
      const scriptArgs = parts.slice(1);

      // 解析完整路径
      try {
        const resolved = execFileSync('which', [scriptBin], {
          encoding: 'utf8',
          env: { ...process.env, PATH: buildPath() }
        }).trim().split('\n')[0];
        if (resolved) scriptBin = resolved;
      } catch {}

      logger.info('GitWorker', `Starting pm2 with: ${scriptBin} ${scriptArgs.join(' ')}`);

      const env = { PATH: buildPath() };
      if (port) env.PORT = String(port);

      await startPm2App({
        script: scriptBin,
        args: scriptArgs,
        cwd: projectPath,
        name,
        env,
        error_file: path.join(DATA_DIR, 'logs', `${name}-error.log`),
        out_file: path.join(DATA_DIR, 'logs', `${name}-out.log`),
        merge_logs: true,
        log_date_format: 'MM-DD HH:mm:ss',
        max_restarts: 5,
        min_uptime: 10000
      }, projectPath);

      // 4. Save record
      const rec = { name, repo, command: cmd, branch: detectBranch(projectPath, branch || 'main'), port: port || null, type: 'generic', path: projectPath, createdAt: new Date().toISOString() };
      const latestProjects = getProjects();
      latestProjects.push(rec);
      saveProjects(latestProjects);
      return rec;
    });

    logger.info('GitWorker', `Deployed generic project ${name} successfully`);
    return record;
  } finally {
    deploying.delete(name);
  }
}

module.exports = {
  listProjectsWithStatus, getProjects, saveProjects, deploy, deployGeneric, removeProject, renameProject };
