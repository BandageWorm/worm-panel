const { Router } = require('express');
const { hashPassword } = require('../utils/crypto');
const config = require('../services/config');
const { validateSetupToken } = require('../services/setup');
const logger = require('../utils/logger');
const nginx = require('../services/nginx');

const router = Router();

router.get('/status', (req, res) => {
  const cfg = config.load();
  res.json({
    initialized: cfg.initialized,
    mode: cfg.mode,
    port: cfg.port,
    domain: cfg.domain
  });
});

router.post('/setup', async (req, res) => {
  try {
    const { password, token, port, domain } = req.body;

    if (!password || password.length < 6) {
      return res.status(400).json({ error: '密码至少6位' });
    }

    const cfg = config.load();
    if (cfg.initialized) {
      return res.status(403).json({ error: '面板已完成初始化' });
    }

    if (!validateSetupToken(token)) {
      return res.status(403).json({ error: '设置 Token 无效' });
    }

    // 域名会写进 nginx 配置，先校验
    if (domain) {
      try { nginx.validateDomain(domain); } catch (e) { return res.status(400).json({ error: e.message }); }
    }
    if (port !== undefined && port !== '' && port !== null) {
      const p = parseInt(port, 10);
      if (isNaN(p) || p < 1024 || p > 65535) {
        return res.status(400).json({ error: '端口必须在 1024-65535 之间' });
      }
    }

    const passwordHash = await hashPassword(password);
    // 异步哈希期间配置可能被其他请求更新，重新读取后再写入
    const latest = config.load();
    latest.passwordHash = passwordHash;
    latest.initialized = true;
    latest.setupToken = null;

    if (domain) {
      latest.domain = domain;
      latest.mode = 'proxy';
    }
    if (port) {
      latest.port = parseInt(port, 10);
    }

    config.save(latest);

    if (latest.mode === 'proxy' && latest.domain) {
      try {
        nginx.writeSelfConfig();
        await nginx.reloadIfValid();
      } catch (e) {
        logger.warn('Setup', `写入 nginx 配置失败: ${e.message}`);
      }
    }

    const needRestart = latest.mode !== cfg.mode || latest.port !== cfg.port;
    res.json({
      success: true,
      mode: latest.mode,
      port: latest.port,
      domain: latest.domain,
      needsRestart: needRestart,
      message: domain
        ? `面板已配置完成，请通过 https://${domain} 访问${needRestart ? '（配置变更将在重启面板后生效）' : ''}`
        : `面板已配置完成，请通过 https://${latest.mode === 'proxy' ? '127.0.0.1' : '服务器IP'}:${latest.port} 访问${needRestart ? '（配置变更将在重启面板后生效）' : ''}`
    });
  } catch (err) {
    logger.error('Setup', '初始化设置失败', err);
    res.status(500).json({ error: '设置失败' });
  }
});

module.exports = router;
