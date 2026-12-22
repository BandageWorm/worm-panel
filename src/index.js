const express = require('express');
const cors = require('cors');
const path = require('path');

const authMiddleware = require('./middleware/auth');
const logger = require('./utils/logger');
const { signScopedTicket } = require('./utils/crypto');

function createApp() {
  const app = express();
  // 反代模式下经 nginx 转发，按 X-Forwarded-For 取真实客户端 IP（登录限速依赖它）
  app.set('trust proxy', 'loopback');

  app.use(cors());
  // 在线编辑上限可配到 50MB，写入接口单独放宽 JSON 体积上限（需先通过鉴权）
  app.use('/api/files/write', authMiddleware, express.json({ limit: '120mb' }));
  app.use(express.json({ limit: '2mb' }));

  // Request logging
  app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
      const ms = Date.now() - start;
      if (res.statusCode >= 400) {
        logger.warn('HTTP', `${req.method} ${req.originalUrl} → ${res.statusCode} (${ms}ms)`);
      } else {
        logger.info('HTTP', `${req.method} ${req.originalUrl} → ${res.statusCode} (${ms}ms)`);
      }
    });
    next();
  });

  // Static files (Vue build output)
  const publicDir = path.join(__dirname, '..', 'public');
  // 构建产物文件名带 hash，可长期强缓存；index.html 必须每次回源校验，否则更新后拿不到新入口
  app.use('/assets', express.static(path.join(publicDir, 'assets'), {
    maxAge: '365d',
    immutable: true
  }));
  app.use(express.static(publicDir, {
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('.html')) {
        res.setHeader('Cache-Control', 'no-cache');
      }
    }
  }));

  // Public routes (no auth required)
  app.use('/api/auth', require('./routes/auth'));
  app.use('/api/setup', require('./routes/setup'));

  // 终端 WebSocket 一次性票据：长期 JWT 不再出现在 URL 中
  app.get('/api/terminal/ticket', authMiddleware, (req, res) => {
    res.json({ ticket: signScopedTicket('terminal', '30s') });
  });

  // Protected routes
  app.use('/api/dashboard', authMiddleware, require('./routes/dashboard'));
  app.use('/api/firewall', authMiddleware, require('./routes/firewall'));
  app.use('/api/nginx', authMiddleware, require('./routes/nginx'));
  app.use('/api/ssl', authMiddleware, require('./routes/ssl'));
  app.use('/api/cron', authMiddleware, require('./routes/cron'));
  app.use('/api/notes', authMiddleware, require('./routes/notes'));
  app.use('/api/pm2', authMiddleware, require('./routes/pm2'));
  app.use('/api/xui', authMiddleware, require('./routes/xui'));
  app.use('/api/settings', authMiddleware, require('./routes/settings'));
  app.use('/api/systemd', authMiddleware, require('./routes/systemd'));
  app.use('/api/files', authMiddleware, require('./routes/files'));
  app.use('/api/metrics', authMiddleware, require('./routes/metrics'));
  app.use('/api/traffic', authMiddleware, require('./routes/traffic'));
  app.use('/api/alerts', authMiddleware, require('./routes/alerts'));
  app.use('/api/ports', authMiddleware, require('./routes/ports'));
  app.use('/api/logs', authMiddleware, require('./routes/logs'));

  app.use('/api/sync', authMiddleware, require('./routes/sync'));
  app.use('/api/gitworker', authMiddleware, require('./routes/gitworker'));

  // Drive — 备份盘
  const driveRoute = require('./routes/drive');
  const sync = require('./services/sync');
  driveRoute.setSyncDrive(sync.syncDrive, sync.isDriveSyncing);
  app.use('/api/drive', authMiddleware, driveRoute.router);

  // 文件直链 — 管理接口走 JWT
  const directlinkRoute = require('./routes/directlink');
  app.use('/api/directlink', authMiddleware, directlinkRoute.router);

  // 文件中转 — 路由内部按端点区分 API Key 与登录 JWT 鉴权
  const transferRoute = require('./routes/transfer');
  app.use('/api/transfer', transferRoute.router);

  // 文件直链 — 公开下载端点，无需鉴权。必须注册在 SPA fallback 之前，否则会被前端路由拦截
  // :filename 段仅用于让 wget/curl 等下载器从 URL 推断文件名，实际按 :token 查文件
  app.get('/d/:token/:filename', directlinkRoute.publicDownload);
  app.get('/d/:token', directlinkRoute.publicDownload);

  // SPA fallback
  app.get('*', (req, res) => {
    if (req.path.startsWith('/api')) {
      return res.status(404).json({ error: '接口不存在' });
    }
    res.sendFile(path.join(publicDir, 'index.html'));
  });

  // 统一错误处理：JSON 解析失败/请求体过大也返回 JSON，避免前端解析 HTML 报错
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err && err.type === 'entity.too.large') {
      return res.status(413).json({ error: '请求体过大' });
    }
    if (err && (err.type === 'entity.parse.failed' || (err instanceof SyntaxError && err.status === 400))) {
      return res.status(400).json({ error: '请求数据格式错误' });
    }
    logger.error('API', '未处理的请求错误', err);
    res.status(500).json({ error: '服务器内部错误' });
  });

  return app;
}

module.exports = { createApp };
