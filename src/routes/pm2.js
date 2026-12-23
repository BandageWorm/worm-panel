'use strict';

const { Router } = require('express');
const pm2 = require('../services/pm2');
const registry = require('../services/pm2Registry');
const gitworker = require('../services/gitworker');
const logger = require('../utils/logger');

const router = Router();

function fail(res, e, label) {
  logger.error('PM2', label, e);
  const status = e && e.status >= 400 && e.status < 600 ? e.status : 500;
  res.status(status).json({ error: e && e.message ? e.message : String(e) });
}

function withWarning(payload, result) {
  if (result && result.dumpError) payload.warning = `操作已完成，但保存开机恢复配置失败: ${result.dumpError}`;
  return payload;
}

router.get('/processes', async (req, res) => {
  try {
    res.json(await pm2.list());
  } catch (e) {
    logger.error('PM2', '获取进程列表失败', e);
    res.status(500).json({ error: 'PM2 连接失败: ' + e.message });
  }
});

router.post('/restart/:name', async (req, res) => {
  try {
    const result = await pm2.restart(req.params.name);
    res.json(withWarning({ success: true }, result));
  } catch (e) {
    fail(res, e, `重启 ${req.params.name} 失败`);
  }
});

router.post('/start/:name', async (req, res) => {
  try {
    const result = await pm2.start(req.params.name);
    res.json(withWarning({ success: true, action: result.action }, result));
  } catch (e) {
    fail(res, e, `启动 ${req.params.name} 失败`);
  }
});

router.post('/stop/:name', async (req, res) => {
  try {
    const result = await pm2.stop(req.params.name);
    res.json(withWarning({ success: true }, result));
  } catch (e) {
    fail(res, e, `停止 ${req.params.name} 失败`);
  }
});

router.post('/reload/:name', async (req, res) => {
  try {
    const result = await pm2.reload(req.params.name);
    res.json(withWarning({ success: true }, result));
  } catch (e) {
    fail(res, e, `重载 ${req.params.name} 失败`);
  }
});

router.get('/logs/:name', async (req, res) => {
  try {
    const lines = Math.min(2000, Math.max(1, parseInt(req.query.lines, 10) || 200));
    const result = await pm2.getLogs(req.params.name, lines);
    res.json(result);
  } catch (e) {
    fail(res, e, `获取日志 ${req.params.name} 失败`);
  }
});

router.delete('/logs/:name', async (req, res) => {
  try {
    const result = await pm2.clearLogs(req.params.name);
    res.json({ success: true, ...result });
  } catch (e) {
    fail(res, e, `清空日志 ${req.params.name} 失败`);
  }
});

router.get('/processes/:name', async (req, res) => {
  try {
    const name = req.params.name;
    const proc = await pm2.describe(name);
    const env = proc.pm2_env || {};
    const record = registry.getApp(name);
    const data = {
      name,
      pm_id: proc.pm_id,
      pid: proc.pid,
      status: env.status || '',
      restarts: env.restart_time || 0,
      execMode: env.exec_mode || 'fork',
      instances: env.instances || 1,
      managed: !!record,
      type: record ? record.type : 'external',
      // PM2 运行态字段
      script: env.pm_exec_path || '',
      args: registry.formatArgs(env.args),
      cwd: env.pm_cwd || '',
      interpreter: env.exec_interpreter || '',
      port: (env.env && env.env.PORT) || ''
    };
    if (record) {
      if (record.type === 'custom') {
        data.script = record.script;
        data.args = registry.formatArgs(record.args);
        data.cwd = record.cwd;
        data.interpreter = record.interpreter || '';
        data.port = (record.env && record.env.PORT) || '';
      } else {
        data.port = record.port === null || record.port === undefined ? '' : record.port;
        data.repo = record.repo || '';
        data.branch = record.branch || '';
        if (record.type === 'worker') data.entry = record.entry || '';
        else data.command = record.command || '';
      }
    }
    res.json(data);
  } catch (e) {
    fail(res, e, `获取进程详情 ${req.params.name} 失败`);
  }
});

router.put('/processes/:name', async (req, res) => {
  try {
    const payload = req.body && typeof req.body === 'object' ? req.body : {};
    const result = await pm2.updateProcess(req.params.name, payload);
    res.json(withWarning({ success: true, name: result.name }, result));
  } catch (e) {
    fail(res, e, `更新进程 ${req.params.name} 失败`);
  }
});

router.delete('/processes/:name', async (req, res) => {
  try {
    const name = req.params.name;
    const record = registry.getApp(name);
    // Git 部署项目要联动删除代码目录与部署记录；自定义/外部进程只删进程及其托管记录
    if (record && record.type !== 'custom') {
      await gitworker.removeProject(name);
    } else {
      await pm2.removeProcess(name);
    }
    res.json({ success: true });
  } catch (e) {
    fail(res, e, `删除进程 ${req.params.name} 失败`);
  }
});

// 只读预览：由统一数据源生成的 PM2 启动配置，不再单独编辑 ecosystem.config.js
router.get('/config', (req, res) => {
  try {
    res.json(pm2.getConfigPreview());
  } catch (e) {
    fail(res, e, '生成配置预览失败');
  }
});

// 旧版直接写 ecosystem.config.js 的接口已移除，避免出现与统一数据源不一致的第二份配置
router.put('/config', (req, res) => {
  res.status(410).json({
    error: '配置编辑已迁移到统一数据源 data/pm2-apps.json；请通过进程列表中的“编辑”或 Git 部署项目的操作修改，本接口不再接受写入'
  });
});

module.exports = router;
