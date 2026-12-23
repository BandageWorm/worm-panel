'use strict';

const fs = require('fs');
const path = require('path');
const { execFile, execFileSync } = require('child_process');
const { promisify } = require('util');
const pm2svc = require('./pm2');
const registry = require('./pm2Registry');
const logger = require('../utils/logger');

const execFileAsync = promisify(execFile);

const { buildPath, httpError } = registry;
const WORKERS_CODE_DIR = registry.getWorkersCodeDir();
const DEPLOY_TIMEOUT = 120000;

// 解析 nvm 默认 Node（git/npm 子进程用；PM2 daemon 的 PATH 也要带上）
function gitEnv() {
  return { ...process.env, PATH: buildPath() };
}

// 浅克隆默认分支时，记录真实分支名而不是用户填的
function detectBranch(projectPath, fallback) {
  try {
    const out = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: projectPath,
      encoding: 'utf8',
      env: gitEnv(),
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
    return out && out !== 'HEAD' ? out : fallback;
  } catch {
    return fallback;
  }
}

function getGitRecord(name) {
  const record = registry.getApp(name);
  if (!record) throw httpError(404, `项目 "${name}" 不存在`);
  if (record.type === 'custom') throw httpError(400, `项目 "${name}" 不是通过 GitHub 部署的项目`);
  return record;
}

// 新的部署名称不得与统一配置或现有 PM2 进程冲突
async function assertNameFree(name) {
  if (registry.getApp(name)) throw httpError(409, `项目 "${name}" 已存在`);
  let existing;
  try {
    existing = await pm2svc.list();
  } catch (err) {
    // PM2 查询失败不阻止部署？为避免覆盖已有进程，这里必须停下来
    throw httpError(503, `无法确认 PM2 中是否已有同名进程: ${err.message}`);
  }
  if (existing.some(p => p.name === name)) throw httpError(409, `PM2 中已存在同名进程 "${name}"`);
}

const deploying = new Set();
const updating = new Set();

async function execDeploySteps(repo, branch, projectPath, startApp) {
  try {
    // 1. git clone — 使用 execFileAsync 避免命令注入
    logger.info('GitWorker', `Cloning ${repo} branch ${branch || 'main'}...`);
    const cloneArgs = ['clone', '--depth', '1'];
    if (branch && !['main', 'master'].includes(branch)) cloneArgs.push('--branch', branch);
    cloneArgs.push(repo, projectPath);

    await execFileAsync('git', cloneArgs, { timeout: DEPLOY_TIMEOUT, env: gitEnv() });

    // 2. npm install — 某些 Worker 项目没有依赖或没有 package.json，安装失败不算致命
    logger.info('GitWorker', 'Running npm install...');
    try {
      await execFileAsync('npm', ['install', '--no-audit', '--no-fund'], {
        cwd: projectPath,
        timeout: DEPLOY_TIMEOUT,
        env: gitEnv()
      });
    } catch (e) {
      logger.warn('GitWorker', `npm install failed (non-fatal): ${e.message}`);
    }

    return await startApp();
  } catch (err) {
    // 超时后 PM2 侧操作仍可能在后台完成（并可能写入统一配置），此时不能删代码目录
    if (!(err && err.code === 'PM2_TIMEOUT')) {
      try { fs.rmSync(projectPath, { recursive: true, force: true }); } catch {}
    }
    throw err;
  }
}

function normalizeDeployPort(port) {
  return registry.normalizePort(port, { allowEmpty: true });
}

async function deploy({ repo, name, entry, branch, port }) {
  // 输入校验（全部在 clone 之前完成）
  registry.validateRepo(repo);
  registry.validateAppName(name);
  registry.validateBranch(branch);
  registry.validateEntry(entry);
  const normalizedPort = normalizeDeployPort(port);
  if (normalizedPort === null) throw httpError(400, '端口不能为空');

  if (deploying.has(name) || updating.has(name)) throw httpError(409, `项目 "${name}" 正在部署或更新中`);
  deploying.add(name);

  const projectPath = registry.resolveProjectPath(name);
  try {
    await assertNameFree(name);
    if (!fs.existsSync(WORKERS_CODE_DIR)) fs.mkdirSync(WORKERS_CODE_DIR, { recursive: true });
    if (fs.existsSync(projectPath)) fs.rmSync(projectPath, { recursive: true, force: true });

    const record = await execDeploySteps(repo, branch, projectPath, async () => {
      const rec = {
        name,
        type: 'worker',
        repo,
        entry: entry || 'index.js',
        branch: detectBranch(projectPath, branch || 'main'),
        port: normalizedPort,
        path: projectPath,
        createdAt: new Date().toISOString()
      };
      await pm2svc.startRecord(rec);
      return registry.getApp(name);
    });

    logger.info('GitWorker', `Deployed ${name} successfully`);
    return record;
  } finally {
    deploying.delete(name);
  }
}

async function deployGeneric({ repo, name, branch, command, port }) {
  registry.validateRepo(repo);
  registry.validateAppName(name);
  registry.validateBranch(branch);
  const cmd = String(command || 'npm start').trim();
  if (!cmd) throw httpError(400, '启动命令不能为空');
  registry.validateCommand(cmd);
  const normalizedPort = normalizeDeployPort(port);

  if (deploying.has(name) || updating.has(name)) throw httpError(409, `项目 "${name}" 正在部署或更新中`);
  deploying.add(name);

  const projectPath = registry.resolveProjectPath(name);
  try {
    await assertNameFree(name);
    if (!fs.existsSync(WORKERS_CODE_DIR)) fs.mkdirSync(WORKERS_CODE_DIR, { recursive: true });
    if (fs.existsSync(projectPath)) fs.rmSync(projectPath, { recursive: true, force: true });

    const record = await execDeploySteps(repo, branch, projectPath, async () => {
      const rec = {
        name,
        type: 'generic',
        repo,
        command: cmd,
        branch: detectBranch(projectPath, branch || 'main'),
        port: normalizedPort,
        path: projectPath,
        createdAt: new Date().toISOString()
      };
      await pm2svc.startRecord(rec);
      return registry.getApp(name);
    });

    logger.info('GitWorker', `Deployed generic project ${name} successfully`);
    return record;
  } finally {
    deploying.delete(name);
  }
}

function getProjects() {
  // gitworker 只关心 Git 部署项目（Worker / 常规项目），自定义托管进程不在其中
  return registry.listApps().filter(p => p.type !== 'custom');
}

// 项目列表与 PM2 运行状态合并：PM2 不可用时降级为 unknown，不影响列表返回
async function listProjectsWithStatus() {
  const projects = getProjects();
  let byName = null;

  try {
    const pm2List = await pm2svc.list();
    byName = new Map((pm2List || []).map(p => [p.name, p]));
  } catch (err) {
    logger.warn('GitWorker', `查询 PM2 状态失败: ${err.message || err}`);
  }

  return projects.map(project => {
    if (!byName) return { ...project, runtime: { status: 'unknown' } };
    const proc = byName.get(project.name);
    if (!proc) return { ...project, runtime: { status: 'missing' } };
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

function getHeadCommit(projectPath) {
  try {
    if (!fs.existsSync(path.join(projectPath, '.git'))) return '';
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: projectPath,
      encoding: 'utf8',
      env: gitEnv(),
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
  } catch {
    return '';
  }
}

function formatGitError(err) {
  const stderr = err && err.stderr ? String(err.stderr).trim() : '';
  if (stderr) return stderr.split('\n').filter(Boolean).pop() || err.message;
  return err && err.message ? err.message : String(err);
}

async function syncProjectCode(project, projectPath, branch) {
  if (!fs.existsSync(path.join(projectPath, '.git'))) {
    if (fs.existsSync(projectPath)) fs.rmSync(projectPath, { recursive: true, force: true });
    if (!fs.existsSync(WORKERS_CODE_DIR)) fs.mkdirSync(WORKERS_CODE_DIR, { recursive: true });

    logger.info('GitWorker', `Re-cloning ${project.repo} branch ${branch}...`);
    const cloneArgs = ['clone', '--depth', '1'];
    if (branch && !['main', 'master'].includes(branch)) cloneArgs.push('--branch', branch);
    cloneArgs.push(project.repo, projectPath);
    try {
      await execFileAsync('git', cloneArgs, { timeout: DEPLOY_TIMEOUT, env: gitEnv() });
    } catch (err) {
      try { fs.rmSync(projectPath, { recursive: true, force: true }); } catch {}
      throw new Error('重新克隆仓库失败: ' + formatGitError(err));
    }
    return;
  }

  logger.info('GitWorker', `Fetching latest code for ${project.name} (${branch})...`);
  try {
    await execFileAsync('git', ['fetch', '--depth', '1', 'origin', branch], {
      cwd: projectPath,
      timeout: DEPLOY_TIMEOUT,
      env: gitEnv()
    });
    await execFileAsync('git', ['reset', '--hard', 'FETCH_HEAD'], {
      cwd: projectPath,
      timeout: DEPLOY_TIMEOUT,
      env: gitEnv()
    });
  } catch (err) {
    throw new Error('拉取最新代码失败: ' + formatGitError(err));
  }
}

async function updateProject(name) {
  registry.validateAppName(name);
  if (deploying.has(name) || updating.has(name)) throw httpError(409, `项目 "${name}" 正在部署或更新中`);

  const project = getGitRecord(name);
  registry.validateRepo(project.repo);
  registry.validateBranch(project.branch);

  const projectPath = registry.resolveRecordPath(project);
  const branch = project.branch || 'main';
  const previousCommit = getHeadCommit(projectPath);
  updating.add(name);
  try {
    await syncProjectCode(project, projectPath, branch);

    logger.info('GitWorker', `Running npm install for ${name}...`);
    try {
      await execFileAsync('npm', ['install', '--no-audit', '--no-fund'], {
        cwd: projectPath,
        timeout: DEPLOY_TIMEOUT,
        env: gitEnv()
      });
    } catch (e) {
      logger.warn('GitWorker', `更新 ${name} 时 npm install 失败（继续重启）: ${e.message}`);
    }

    // 启动配置始终由统一数据源生成；进程存在就重启，不存在就按记录重建
    const latest = registry.getApp(name);
    if (!latest) throw httpError(404, `项目 "${name}" 的记录已不存在`);
    await pm2svc.restartOrStartRecord(latest);

    const commit = getHeadCommit(projectPath);
    const result = {
      name,
      repo: project.repo,
      branch,
      previousCommit: previousCommit ? previousCommit.slice(0, 7) : '',
      commit: commit ? commit.slice(0, 7) : '',
      updated: previousCommit !== commit,
      restarted: true
    };
    logger.info('GitWorker', `Updated ${name}: ${result.previousCommit || '-'} -> ${result.commit || '-'}`);
    return result;
  } finally {
    updating.delete(name);
  }
}

async function removeProject(name) {
  registry.validateAppName(name);
  const project = getGitRecord(name);
  const projectPath = registry.resolveRecordPath(project);

  // 先删 PM2 进程；删除失败（非进程不存在）时直接抛出，绝不继续删代码目录
  await pm2svc.deleteByName(name);

  try {
    if (fs.existsSync(projectPath)) fs.rmSync(projectPath, { recursive: true, force: true });
  } catch (err) {
    throw httpError(500, `删除代码目录失败: ${err.message}`);
  }
  registry.removeApp(name);
  logger.info('GitWorker', `Removed ${name} successfully`);
}

module.exports = {
  getProjects,
  listProjectsWithStatus,
  deploy,
  deployGeneric,
  updateProject,
  removeProject
};
