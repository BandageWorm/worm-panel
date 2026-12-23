'use strict';

const { Router } = require('express');
const gitworker = require('../services/gitworker');
const logger = require('../utils/logger');

const router = Router();

function fail(res, e, label) {
  logger.error('GitWorker', label, e);
  const status = e && e.status >= 400 && e.status < 600 ? e.status : 500;
  res.status(status).json({ error: e && e.message ? e.message : String(e) });
}

router.post('/deploy', async (req, res) => {
  try {
    const { repo, name, entry, branch, port } = req.body || {};
    if (!repo || !name) {
      return res.status(400).json({ error: '仓库地址和项目名称不能为空' });
    }
    const project = await gitworker.deploy({ repo, name, entry, branch, port });
    res.json({ success: true, project });
  } catch (e) {
    fail(res, e, '部署失败');
  }
});

router.post('/deploy-generic', async (req, res) => {
  try {
    const { repo, name, branch, command, port } = req.body || {};
    if (!repo || !name) {
      return res.status(400).json({ error: '仓库地址和项目名称不能为空' });
    }
    const project = await gitworker.deployGeneric({ repo, name, branch, command, port });
    res.json({ success: true, project });
  } catch (e) {
    fail(res, e, '部署常规项目失败');
  }
});

router.get('/projects', async (req, res) => {
  try {
    res.json(await gitworker.listProjectsWithStatus());
  } catch (e) {
    fail(res, e, '获取项目列表失败');
  }
});

router.post('/projects/:name/update', async (req, res) => {
  try {
    const result = await gitworker.updateProject(req.params.name);
    res.json({ success: true, ...result });
  } catch (e) {
    fail(res, e, `更新项目 ${req.params.name} 失败`);
  }
});

router.delete('/projects/:name', async (req, res) => {
  try {
    await gitworker.removeProject(req.params.name);
    res.json({ success: true });
  } catch (e) {
    fail(res, e, `删除项目 ${req.params.name} 失败`);
  }
});

module.exports = router;
