const { Router } = require('express');
const fs = require('fs');
const multer = require('multer');
const directlink = require('../services/directlink');
const transfer = require('../services/transfer');
const config = require('../services/config');
const logger = require('../utils/logger');
const { sendFileWithRange } = require('../utils/download');

const router = Router();

// 上传上限来自「系统设置」，按当前上限缓存 multer 实例，改完设置即时生效
function maxUploadMb() {
  return Number(config.getSettings().uploadMaxSize) || 500;
}

// 每次上传临时生成一个 token，multer 直接以 token 作为物理文件名存入 files/
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    directlink.ensureDirs();
    cb(null, directlink.FILES_DIR);
  },
  filename: (req, file, cb) => {
    const token = directlink.generateToken();
    req._directlinkToken = token;
    cb(null, token);
  }
});

let uploadCache = { mb: -1, instance: null };
function getUpload() {
  const mb = maxUploadMb();
  if (uploadCache.mb !== mb) {
    uploadCache = { mb, instance: multer({ storage, limits: { fileSize: mb * 1024 * 1024 } }) };
  }
  return uploadCache.instance;
}

// 根据请求拼接完整直链 URL。
// 末尾带上编码后的原文件名，使 wget/curl 等不读 Content-Disposition 的下载器
// 也能从 URL 路径推断出正确的文件名。
function buildLinkUrl(req, token, originalName) {
  const proto = req.headers['x-forwarded-proto'] || req.protocol;
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  let url = `${proto}://${host}/d/${token}`;
  if (originalName) {
    url += `/${encodeURIComponent(originalName)}`;
  }
  return url;
}

// 解析原始文件名的编码问题（multer 默认按 latin1 解码）
function decodeOriginalName(name) {
  try {
    return Buffer.from(name, 'latin1').toString('utf8');
  } catch {
    return name;
  }
}

// ── POST /api/directlink/upload ──
router.post('/upload', (req, res) => {
  getUpload().single('file')(req, res, async (err) => {
    if (err) {
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ error: `文件大小超过 ${maxUploadMb()}MB 限制` });
      }
      return res.status(400).json({ error: err.message });
    }

    if (!req.file) {
      return res.status(400).json({ error: '请选择文件' });
    }

    try {
      const token = req._directlinkToken;
      const originalName = decodeOriginalName(req.file.originalname);

      // 解析可选过期时间
      let expiresAt = null;
      if (req.body.expiresAt) {
        const d = new Date(req.body.expiresAt);
        if (!isNaN(d.getTime())) expiresAt = d.toISOString();
      }

      // 计算文件内容 MD5
      const md5 = await directlink.computeMd5(req.file.path);

      const meta = directlink.add(token, {
        originalName,
        size: req.file.size,
        mime: req.file.mimetype,
        md5,
        createdAt: new Date().toISOString(),
        expiresAt
      });

      res.json({
        success: true,
        token,
        url: buildLinkUrl(req, token, originalName),
        ...meta
      });
    } catch (e) {
      // 保存记录失败时清理已落盘的临时文件
      if (req.file && req.file.path && fs.existsSync(req.file.path)) {
        try { fs.unlinkSync(req.file.path); } catch {}
      }
      logger.error('DirectLink', '上传失败', e);
      res.status(500).json({ error: e.message });
    }
  });
});

// ── GET /api/directlink ── 列表
router.get('/', (req, res) => {
  try {
    const items = directlink.list()
      .map(item => ({ ...item, url: buildLinkUrl(req, item.token, item.originalName) }))
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    res.json(items);
  } catch (e) {
    logger.error('DirectLink', '列出直链失败', e);
    res.status(500).json({ error: e.message });
  }
});

// ── DELETE /api/directlink/:token ──
router.delete('/:token', (req, res) => {
  try {
    const ok = directlink.remove(req.params.token);
    if (!ok) return res.status(404).json({ error: '直链不存在' });
    res.json({ success: true });
  } catch (e) {
    logger.error('DirectLink', '删除直链失败', e);
    res.status(500).json({ error: e.message });
  }
});

// ── 公开下载处理函数（无需鉴权），由 index.js 挂到 GET /d/:token ──
function publicDownload(req, res) {
  const token = req.params.token;

  // 先查文件中转：过期或文件缺失时删除记录并返回 404
  const tmeta = transfer.get(token);
  if (tmeta) {
    if (transfer.isExpired(tmeta)) {
      transfer.remove(token);
      return res.status(404).send('Not Found');
    }
    const tfp = transfer.filePath(token);
    if (!fs.existsSync(tfp)) {
      transfer.remove(token);
      return res.status(404).send('Not Found');
    }
    return sendFileWithRange(req, res, tmeta, tfp);
  }

  const meta = directlink.get(token);

  // token 不存在或已过期 → 404（直链保持原有语义：不删除文件与记录）
  if (!meta || directlink.isExpired(meta)) {
    return res.status(404).send('Not Found');
  }

  const fp = directlink.filePath(token);
  if (!fs.existsSync(fp)) {
    return res.status(404).send('Not Found');
  }

  return sendFileWithRange(req, res, meta, fp);
}

module.exports = { router, publicDownload };
