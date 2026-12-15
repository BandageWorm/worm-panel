const { verifyToken } = require('../utils/crypto');
const config = require('../services/config');

// 仅这两个下载端点允许用 ?ticket= 鉴权：
// 浏览器原生下载（a[href]）无法设置请求头，用短时效票据替代 Bearer token。
// 票据绑定签发端点，防止跨端点重放。
const TICKET_ENDPOINTS = {
  '/api/drive/download': 'drive',
  '/api/files/download': 'files'
};

function readTicket(req) {
  if (!TICKET_ENDPOINTS[req.originalUrl.split('?')[0]]) return null;
  const ticket = req.query.ticket;
  return typeof ticket === 'string' && ticket ? ticket : null;
}

module.exports = function authMiddleware(req, res, next) {
  const header = req.headers.authorization;
  const bearer = header && header.startsWith('Bearer ') ? header.slice(7) : null;
  const ticket = bearer ? null : readTicket(req);

  if (!bearer && !ticket) {
    return res.status(401).json({ error: '未登录' });
  }

  try {
    const payload = verifyToken(bearer || ticket);
    // 票据必须是一次下载用途，且只能下载签发时指定的端点与路径
    if (ticket) {
      const endpoint = TICKET_ENDPOINTS[req.originalUrl.split('?')[0]];
      if (payload.scope !== 'download' || payload.e !== endpoint || payload.p !== req.query.path) {
        return res.status(401).json({ error: '下载票据无效' });
      }
    }
    // 带 scope 的票据（下载/终端）只能用于其专属用途，不能当登录 token 调用其他接口
    if (bearer && payload.scope) {
      return res.status(401).json({ error: '令牌用途不匹配' });
    }
    // 修改密码后，此前签发的 token 全部失效
    const validAfter = Number(config.load().tokensValidAfter) || 0;
    if (validAfter && (payload.iat || 0) * 1000 < validAfter) {
      return res.status(401).json({ error: '登录已失效，请重新登录' });
    }
    req.user = payload;
    next();
  } catch {
    return res.status(401).json({ error: '登录已过期' });
  }
};
