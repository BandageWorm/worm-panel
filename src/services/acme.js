const fs = require('fs');
const path = require('path');
const { execFile, exec } = require('child_process');
const { promisify } = require('util');
const nginx = require('./nginx');

const execFileAsync = promisify(execFile);
const execAsync = promisify(exec);

const HOME_DIR = process.env.HOME || '/root';
const ACME_HOME = path.join(HOME_DIR, '.acme.sh');
const ACME_BIN = path.join(ACME_HOME, 'acme.sh');

// 域名校验：防止命令注入
function validateDomain(domain) {
  if (!domain || typeof domain !== 'string') {
    throw new Error('域名不能为空');
  }
  // 合法域名字符：字母、数字、-、.、* (通配符)；禁止 .. 与前导连字符
  if (!/^(?=.{1,253}$)(\*\.)?[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)*$/.test(domain)) {
    throw new Error('域名格式不合法');
  }
}

async function acmeExec(args) {
  if (!fs.existsSync(ACME_BIN)) {
    throw new Error('acme.sh 未安装');
  }
  try {
    const { stdout } = await execFileAsync(ACME_BIN, args, {
      encoding: 'utf8',
      timeout: 120000
    });
    return stdout;
  } catch (e) {
    const output = e.stdout || e.stderr || e.message || '';
    throw new Error(output.trim());
  }
}

function checkInstalled() {
  return fs.existsSync(ACME_BIN);
}

async function getVersion() {
  if (!checkInstalled()) return null;
  try {
    const { stdout, stderr } = await execFileAsync(ACME_BIN, ['--version'], {
      encoding: 'utf8',
      timeout: 10000
    });
    const out = `${stdout || ''}\n${stderr || ''}`;
    const match = out.match(/v?\d+\.\d+\.\d+/);
    return match ? match[0] : (out.trim() || null);
  } catch (e) {
    return null;
  }
}

async function install() {
  if (checkInstalled()) {
    return { success: true, message: 'acme.sh 已安装' };
  }
  try {
    await execAsync('curl -fsSL https://get.acme.sh | sh', {
      encoding: 'utf8',
      timeout: 60000
    });
    return { success: true, message: 'acme.sh 安装成功' };
  } catch (e) {
    const output = e.stdout || e.stderr || e.message || '';
    throw new Error('安装 acme.sh 失败: ' + output.trim());
  }
}

function listCerts() {
  if (!checkInstalled()) {
    return [];
  }

  const certsDir = path.join(ACME_HOME);
  if (!fs.existsSync(certsDir)) return [];

  const items = fs.readdirSync(certsDir);
  const certs = [];

  for (const item of items) {
    const itemPath = path.join(certsDir, item);
    if (!fs.statSync(itemPath).isDirectory()) continue;
    if (item.startsWith('.')) continue;

    const keyName = item.endsWith('_ecc') ? item.slice(0, -4) : item;
    const fullchainPath = path.join(itemPath, 'fullchain.cer');
    const keyPath = path.join(itemPath, `${keyName}.key`);
    const metaFile = path.join(itemPath, `${keyName}.conf`);

    if (!fs.existsSync(fullchainPath)) continue;

    let expireDate = null;
    let issuedDate = null;
    let meta = '';

    if (fs.existsSync(metaFile)) {
      meta = fs.readFileSync(metaFile, 'utf8');
      const issuedMatch = meta.match(/Le_IssueDate\s*=\s*['"]?(.+?)['"]?\s*$/m);
      if (issuedMatch) issuedDate = issuedMatch[1].trim();
    }

    // 优先从证书本身读取真实到期时间（Le_NextRenewTimeStr 是下次续期时间，不是到期时间）
    try {
      const { stdout } = require('child_process').spawnSync('openssl', [
        'x509', '-enddate', '-noout', '-in', fullchainPath
      ], { encoding: 'utf8' });
      const match = (stdout || '').match(/notAfter=(.+)/);
      if (match) expireDate = match[1].trim();
    } catch {}
    if (!expireDate && meta) {
      const expireMatch = meta.match(/Le_NextRenewTimeStr\s*=\s*['"]?(.+?)['"]?\s*$/m);
      if (expireMatch) expireDate = expireMatch[1].trim();
    }

    certs.push({
      domain: keyName,
      expireDate,
      issuedDate,
      certPath: fullchainPath,
      keyPath
    });
  }

  return certs.sort((a, b) => a.domain.localeCompare(b.domain));
}

async function issueCert(domain) {
  validateDomain(domain);

  let useNginx = false;
  try {
    const sites = nginx.listSites();
    useNginx = sites.some(s => s.serverName === domain);
  } catch {}

  let args;
  if (useNginx) {
    args = ['--issue', '-d', domain, '--nginx', '--server', 'letsencrypt'];
  } else {
    args = [
      '--issue', '-d', domain, '--standalone', '--server', 'letsencrypt',
      '--pre-hook', 'systemctl stop nginx 2>/dev/null || service nginx stop 2>/dev/null || true',
      '--post-hook', 'systemctl start nginx 2>/dev/null || service nginx start 2>/dev/null || true'
    ];
  }

  let out;
  const preCert = getCertInfo(domain);
  const beforeMtime = preCert && fs.existsSync(preCert.certPath) ? fs.statSync(preCert.certPath).mtimeMs : null;
  try {
    out = await acmeExec(args);
  } catch (e) {
    // acme.sh 可能因各种警告退出非零码，但证书实际已签发
    const cert = getCertInfo(domain);
    const certUpdated = cert && (
      !preCert ||
      (fs.existsSync(cert.certPath) && fs.statSync(cert.certPath).mtimeMs !== beforeMtime)
    );
    if (certUpdated) {
      return { success: true, message: '证书已存在: ' + (e.message || '').trim() };
    }
    throw e;
  }
  return { success: true, message: out.trim() };
}

async function renewCert(domain) {
  validateDomain(domain);

  let useNginx = false;
  try {
    const sites = nginx.listSites();
    useNginx = sites.some(s => s.serverName === domain);
  } catch {}

  let args;
  if (useNginx) {
    args = ['--renew', '-d', domain, '--nginx', '--server', 'letsencrypt'];
  } else {
    args = [
      '--renew', '-d', domain, '--standalone', '--server', 'letsencrypt',
      '--pre-hook', 'systemctl stop nginx 2>/dev/null || service nginx stop 2>/dev/null || true',
      '--post-hook', 'systemctl start nginx 2>/dev/null || service nginx start 2>/dev/null || true'
    ];
  }

  let out;
  try {
    out = await acmeExec(args);
  } catch (e) {
    const msg = e.message || '';
    if (msg.includes('Skipping') || msg.includes('Next renewal time')) {
      return { success: true, message: '证书尚未到期，无需续期' };
    }
    throw e;
  }

  // Reload nginx after renewal
  const reloaded = await nginx.reload();
  return {
    success: true,
    message: reloaded.success ? '证书续期成功' : `证书已续期，但 Nginx 重载失败: ${reloaded.message}`
  };
}

async function renewAllCerts() {
  const out = await acmeExec(['--renew-all', '--server', 'letsencrypt']);
  const reloaded = await nginx.reload();
  return {
    success: true,
    message: reloaded.success ? out.trim() : `${out.trim()}\n（Nginx 重载失败: ${reloaded.message}）`
  };
}

async function deleteCert(domain) {
  validateDomain(domain);

  const certsDir = path.join(ACME_HOME);
  const items = fs.readdirSync(certsDir).filter(item => {
    if (item.startsWith('.')) return false;
    const stat = fs.statSync(path.join(certsDir, item));
    if (!stat.isDirectory()) return false;
    return item === domain || item === `${domain}_ecc`;
  });

  if (items.length === 0) {
    const err = new Error(`证书 ${domain} 未找到`);
    err.status = 404;
    throw err;
  }

  // 检查是否有 nginx 站点仍引用该证书，避免删除后 nginx -t / reload 永久失败
  const dirPaths = items.map(item => path.join(certsDir, item));
  let referenced = [];
  try {
    referenced = nginx.listSites().filter(site => {
      try {
        const content = nginx.getSite(site.name) || '';
        return dirPaths.some(p => content.includes(p));
      } catch {
        return false;
      }
    }).map(site => site.name);
  } catch {}
  if (referenced.length > 0) {
    const err = new Error(`证书正被 Nginx 站点配置引用（${referenced.join(', ')}），请先修改或删除对应站点配置`);
    err.status = 409;
    throw err;
  }

  // Remove via acme.sh first
  try {
    await acmeExec(['--remove', '-d', domain]);
  } catch (e) {
    // Continue even if acme.sh remove fails
  }

  // Clean up directories
  for (const item of items) {
    const itemPath = path.join(certsDir, item);
    fs.rmSync(itemPath, { recursive: true, force: true });
  }

  return { success: true, message: `证书 ${domain} 已删除` };
}

function getCertInfo(domain) {
  const certs = listCerts();
  return certs.find(c => c.domain === domain || c.domain === `${domain}_ecc`) || null;
}

async function applyToNginx(domain, targetPort) {
  validateDomain(domain);
  targetPort = nginx.validatePort(targetPort);

  // Verify cert exists
  const cert = getCertInfo(domain);
  if (!cert) {
    throw new Error(`域名 ${domain} 的证书不存在，请先申请`);
  }

  // Generate SSL nginx config
  // http2 + 压缩 + TLS 会话复用：否则 1MB 级的 JS 会以未压缩形式逐个串行下载，首屏极慢
  const uploadMaxSize = nginx.effectiveBodyLimitMb();
  const sslConfig = `server {
    listen 443 ssl http2;
    server_name ${domain};
    client_max_body_size ${uploadMaxSize}M;

    ssl_certificate     ${cert.certPath};
    ssl_certificate_key ${cert.keyPath};
    ssl_session_cache   shared:SSL:10m;
    ssl_session_timeout 10m;

    gzip on;
    gzip_comp_level 5;
    gzip_min_length 1024;
    gzip_proxied any;
    gzip_vary on;
    gzip_types text/plain text/css application/javascript application/json image/svg+xml;

    location / {
        proxy_pass http://127.0.0.1:${targetPort};
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        # WebSocket 默认会被 60s 的 proxy_read_timeout 掐断，放宽后由服务端心跳兜底
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}

server {
    listen 80;
    server_name ${domain};
    return 301 https://$host$request_uri;
}
`;

  const sitesPath = nginx.getSitesPath();
  if (!fs.existsSync(sitesPath)) {
    fs.mkdirSync(sitesPath, { recursive: true });
  }

  const fileName = `${domain}.conf`;
  const filePath = path.join(sitesPath, fileName);

  // 自动备份、校验失败回滚、重载失败报错
  await nginx.writeSiteConfig(filePath, sslConfig);
  return { fileName, message: `SSL 配置已应用到 ${domain}` };
}

module.exports = {
  checkInstalled, getVersion, install, listCerts, issueCert, renewCert, renewAllCerts, deleteCert, getCertInfo, applyToNginx
};
