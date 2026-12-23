const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const JWT_EXPIRES_IN = '48h';

function getJwtSecret() {
  // Priority: env var > config file > generate and persist
  if (process.env.JWT_SECRET) {
    return process.env.JWT_SECRET;
  }

  const configPath = path.join(__dirname, '..', '..', 'data', 'config.json');
  try {
    const raw = fs.readFileSync(configPath, 'utf8');
    const cfg = JSON.parse(raw);
    if (cfg.jwtSecret) {
      return cfg.jwtSecret;
    }
  } catch {}

  // Generate a random secret and persist it
  const secret = crypto.randomBytes(32).toString('hex');
  try {
    let cfg = {};
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    if (fs.existsSync(configPath)) {
      cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    }
    cfg.jwtSecret = secret;
    fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2), 'utf8');
  } catch {}

  return secret;
}

const JWT_SECRET = getJwtSecret();

async function hashPassword(password) {
  return bcrypt.hash(password, 10);
}

async function comparePassword(password, hash) {
  return bcrypt.compare(password, hash);
}

function signToken() {
  return jwt.sign({ sub: 'admin' }, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });
}

function verifyToken(token) {
  return jwt.verify(token, JWT_SECRET);
}

// 下载票据：浏览器原生下载无法携带 Authorization 头，
// 因此签发短时效、绑定文件路径的票据放进 URL，
// 避免把 48 小时有效的登录 token 暴露在地址栏/日志里。
function signDownloadTicket(filePath, endpoint = 'files', expiresIn = '5m') {
  return jwt.sign({ sub: 'admin', scope: 'download', p: filePath, e: endpoint }, JWT_SECRET, { expiresIn });
}

// 通用短时效票据（如终端 WebSocket），避免把长期 JWT 放进 URL
function signScopedTicket(scope, expiresIn = '30s') {
  // jti 用于服务端做一次性消费，防止 URL 中的票据在有效期内被重放
  return jwt.sign({ sub: 'admin', scope, jti: crypto.randomUUID() }, JWT_SECRET, { expiresIn });
}

module.exports = { hashPassword, comparePassword, signToken, verifyToken, signDownloadTicket, signScopedTicket, JWT_SECRET };
