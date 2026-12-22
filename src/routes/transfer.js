const { Router } = require('express');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const transfer = require('../services/transfer');
const authMiddleware = require('../middleware/auth');
const logger = require('../utils/logger');

const router = Router();

const MAX_UPLOAD_BYTES = transfer.MAX_UPLOAD_MB * 1024 * 1024;
const GUIDE_PATH = path.join(__dirname, '..', '..', 'docs', 'transfer-api.md');

// 中转上传以 token 作为物理文件名存入 data/transfer/files
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    transfer.ensureDirs();
    cb(null, transfer.filesDir());
  },
  filename: (req, file, cb) => {
    const token = transfer.generateToken();
    req._transferToken = token;
    cb(null, token);
  }
});

const upload = multer({ storage, limits: { fileSize: MAX_UPLOAD_BYTES } });

function buildLinkUrl(req, token, originalName) {
  const proto = req.headers['x-forwarded-proto'] || req.protocol;
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  let url = `${proto}://${host}/d/${token}`;
  if (originalName) {
    url += `/${encodeURIComponent(originalName)}`;
  }
  return url;
}

function decodeOriginalName(name) {
  try {
    return Buffer.from(name, 'latin1').toString('utf8');
  } catch {
    return name;
  }
}

function apiKeyCandidates(req) {
  const candidates = [];
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    const key = auth.slice(7).trim();
    if (key) candidates.push(key);
  }
  const xKey = req.headers['x-api-key'];
  if (typeof xKey === 'string' && xKey.trim()) candidates.push(xKey.trim());
  return candidates;
}

function hasValidApiKey(req) {
  return apiKeyCandidates(req).some(key => transfer.verifyApiKey(key));
}

// 中转接口（上传）只接受 API Key
function requireTransferKey(req, res, next) {
  if (hasValidApiKey(req)) return next();
  return res.status(401).json({ error: '无效或缺失的中转 API Key' });
}

// 删除接口接受 API Key 或面板登录 JWT
function requireKeyOrJwt(req, res, next) {
  if (hasValidApiKey(req)) return next();
  return authMiddleware(req, res, next);
}

function parseExpireDays(req) {
  const raw = req.body && req.body.expiresInDays !== undefined
    ? req.body.expiresInDays
    : req.query.expiresInDays;
  if (raw === undefined || raw === null || raw === '') {
    return { days: transfer.DEFAULT_EXPIRE_DAYS };
  }
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) return { error: `expiresInDays 必须是 ${transfer.MIN_EXPIRE_DAYS}-${transfer.MAX_EXPIRE_DAYS} 的整数` };
  const days = Number(text);
  if (days < transfer.MIN_EXPIRE_DAYS || days > transfer.MAX_EXPIRE_DAYS) {
    return { error: `expiresInDays 必须是 ${transfer.MIN_EXPIRE_DAYS}-${transfer.MAX_EXPIRE_DAYS} 的整数` };
  }
  return { days };
}

function removeTempFile(file) {
  if (file && file.path && fs.existsSync(file.path)) {
    try { fs.unlinkSync(file.path); } catch { /* 忽略清理失败 */ }
  }
}

// multer 在超限等错误时可能只生成了落盘文件但未填充 req.file，
// 这里按已生成的 token 再兜底清理一次，确保失败上传不留下文件
function cleanupUpload(req) {
  removeTempFile(req.file);
  if (req._transferToken) {
    const fp = transfer.filePath(req._transferToken);
    if (fs.existsSync(fp)) {
      try { fs.unlinkSync(fp); } catch { /* 忽略清理失败 */ }
    }
  }
}

// ── POST /api/transfer/upload ── 外部系统上传（API Key）
router.post('/upload', requireTransferKey, (req, res) => {
  upload.single('file')(req, res, async (err) => {
    if (err) {
      cleanupUpload(req);
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ error: `文件大小超过 ${transfer.MAX_UPLOAD_MB}MB 限制` });
      }
      return res.status(400).json({ error: err.message });
    }

    if (!req.file) {
      return res.status(400).json({ error: '请选择文件' });
    }

    const parsed = parseExpireDays(req);
    if (parsed.error) {
      cleanupUpload(req);
      return res.status(400).json({ error: parsed.error });
    }

    try {
      const token = req._transferToken;
      const originalName = decodeOriginalName(req.file.originalname);
      const createdAt = new Date();
      const expiresAt = new Date(createdAt.getTime() + parsed.days * 24 * 60 * 60 * 1000).toISOString();

      const md5 = await transfer.computeMd5(req.file.path);

      const meta = transfer.add(token, {
        originalName,
        size: req.file.size,
        mime: req.file.mimetype,
        md5,
        createdAt: createdAt.toISOString(),
        expiresAt
      });

      res.json({
        success: true,
        token,
        url: buildLinkUrl(req, token, originalName),
        ...meta
      });
    } catch (e) {
      cleanupUpload(req);
      logger.error('Transfer', '中转上传失败', e);
      res.status(500).json({ error: e.message });
    }
  });
});

// ── GET /api/transfer/guide ── 接口指南原文（登录 JWT）
router.get('/guide', authMiddleware, (req, res) => {
  try {
    if (!fs.existsSync(GUIDE_PATH)) {
      return res.status(404).json({ error: '接口指南不存在' });
    }
    res.json({ content: fs.readFileSync(GUIDE_PATH, 'utf8') });
  } catch (e) {
    logger.error('Transfer', '读取接口指南失败', e);
    res.status(500).json({ error: e.message });
  }
});

// ── GET /api/transfer/key ── 查看当前 API Key（登录 JWT）
router.get('/key', authMiddleware, (req, res) => {
  try {
    const key = transfer.getApiKey();
    res.json({ key: key || null });
  } catch (e) {
    logger.error('Transfer', '读取中转 API Key 失败', e);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /api/transfer/key ── 生成或重置 API Key（登录 JWT）
router.post('/key', authMiddleware, (req, res) => {
  try {
    const key = transfer.resetApiKey();
    res.json({ success: true, key });
  } catch (e) {
    logger.error('Transfer', '重置中转 API Key 失败', e);
    res.status(500).json({ error: e.message });
  }
});

// ── GET /api/transfer ── 中转文件列表（登录 JWT）
router.get('/', authMiddleware, (req, res) => {
  try {
    transfer.cleanup();
    const items = transfer.list()
      .filter(item => !transfer.isExpired(item))
      .map(item => ({ ...item, url: buildLinkUrl(req, item.token, item.originalName) }))
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    res.json(items);
  } catch (e) {
    logger.error('Transfer', '列出中转文件失败', e);
    res.status(500).json({ error: e.message });
  }
});

// ── DELETE /api/transfer/:token ── 调用方提前删除（API Key 或登录 JWT）
router.delete('/:token', requireKeyOrJwt, (req, res) => {
  try {
    const ok = transfer.remove(req.params.token);
    if (!ok) return res.status(404).json({ error: '中转文件不存在或已过期' });
    res.json({ success: true });
  } catch (e) {
    logger.error('Transfer', '删除中转文件失败', e);
    res.status(500).json({ error: e.message });
  }
});

module.exports = { router };
