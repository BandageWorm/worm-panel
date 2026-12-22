process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const transfer = require('../src/services/transfer');
const directlink = require('../src/services/directlink');
const config = require('../src/services/config');
const authMiddleware = require('../src/middleware/auth');
const { signToken } = require('../src/utils/crypto');
const { router: transferRouter } = require('../src/routes/transfer');
const { router: directlinkRouter, publicDownload } = require('../src/routes/directlink');

const DAY = 24 * 60 * 60 * 1000;

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use('/api/directlink', authMiddleware, directlinkRouter);
app.use('/api/transfer', transferRouter);
app.get('/d/:token/:filename', publicDownload);
app.get('/d/:token', publicDownload);

let server;
let baseUrl;
let tmpRoot;
let apiKey;
let originalLoad;
let defaultGetSettings;

function jwtAuth() {
  return { Authorization: `Bearer ${signToken()}` };
}

async function uploadTransfer(content, options = {}) {
  const {
    filename = 'test.txt',
    type = 'text/plain',
    key = apiKey,
    headerName = 'Authorization',
    fields = {},
    query = ''
  } = options;
  const form = new FormData();
  form.append('file', new Blob([content], { type }), filename);
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  const headers = {};
  if (key) {
    headers[headerName] = headerName.toLowerCase() === 'x-api-key' ? key : `Bearer ${key}`;
  }
  return fetch(`${baseUrl}/api/transfer/upload${query}`, { method: 'POST', headers, body: form });
}

function seedTransfer(token, { expired = false } = {}) {
  transfer.ensureDirs();
  const fp = transfer.filePath(token);
  fs.writeFileSync(fp, `seed-${token}`);
  const now = Date.now();
  transfer.add(token, {
    originalName: `${token}.txt`,
    size: 12,
    mime: 'text/plain',
    md5: 'seed-md5',
    createdAt: new Date(now - 2 * DAY).toISOString(),
    expiresAt: new Date(expired ? now - 1000 : now + DAY).toISOString()
  });
  return fp;
}

beforeAll(async () => {
  server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  await new Promise(resolve => server.close(resolve));
});

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'worm-transfer-route-'));
  transfer._test.setPaths({
    transferDir: path.join(tmpRoot, 'transfer'),
    directlinkIndexPath: path.join(tmpRoot, 'directlink-index.json')
  });
  apiKey = transfer.generateApiKey();
  transfer._test.setApiKey(apiKey);
  originalLoad = config.load;
  defaultGetSettings = () => ({ ...config.DEFAULT_SETTINGS });
  config.load = () => ({ ...config.DEFAULT_CONFIG, initialized: true, tokensValidAfter: 0 });
  config.getSettings = defaultGetSettings;
});

afterEach(() => {
  config.load = originalLoad;
  config.getSettings = defaultGetSettings;
  transfer._test.clearApiKey();
  transfer._test.resetPaths();
  transfer.stop();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('中转接口鉴权', () => {
  it('上传接口缺少、错误 API Key 或使用登录 JWT 均返回 401', async () => {
    const noKey = await uploadTransfer('data', { key: null });
    expect(noKey.status).toBe(401);

    const wrongKey = await uploadTransfer('data', { key: 'wp_wrong_key' });
    expect(wrongKey.status).toBe(401);

    const withJwt = await fetch(`${baseUrl}/api/transfer/upload`, {
      method: 'POST',
      headers: jwtAuth(),
      body: (() => {
        const form = new FormData();
        form.append('file', new Blob(['data']), 'a.txt');
        return form;
      })()
    });
    expect(withJwt.status).toBe(401);
    expect(transfer.list()).toEqual([]);
  });

  it('管理接口未携带登录 JWT 时返回 401', async () => {
    const checks = [
      fetch(`${baseUrl}/api/transfer`),
      fetch(`${baseUrl}/api/transfer/key`),
      fetch(`${baseUrl}/api/transfer/key`, { method: 'POST' }),
      fetch(`${baseUrl}/api/transfer/guide`),
      fetch(`${baseUrl}/api/transfer/SomeToken1`, { method: 'DELETE' })
    ];
    for (const res of await Promise.all(checks)) {
      expect(res.status).toBe(401);
    }
  });
});

describe('API Key 与接口指南管理', () => {
  it('登录用户可查看当前 Key，重置后旧 Key 立即失效', async () => {
    const before = await fetch(`${baseUrl}/api/transfer/key`, { headers: jwtAuth() });
    expect(before.status).toBe(200);
    expect(await before.json()).toEqual({ key: apiKey });

    const reset = await fetch(`${baseUrl}/api/transfer/key`, { method: 'POST', headers: jwtAuth() });
    expect(reset.status).toBe(200);
    const body = await reset.json();
    expect(body.success).toBe(true);
    expect(body.key).toMatch(/^wp_[0-9a-f]{48}$/);
    expect(body.key).not.toBe(apiKey);
    expect(transfer.verifyApiKey(apiKey)).toBe(false);
    expect(transfer.verifyApiKey(body.key)).toBe(true);

    const uploadWithNewKey = await uploadTransfer('ok', { key: body.key });
    expect(uploadWithNewKey.status).toBe(200);
  });

  it('登录用户可获取接口指南原文', async () => {
    const res = await fetch(`${baseUrl}/api/transfer/guide`, { headers: jwtAuth() });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.content).toContain('文件中转接口使用指南');
    expect(body.content).toContain('/api/transfer/upload');
  });
});

describe('上传接口', () => {
  it('默认 10 天过期并返回完整字段，中文文件名正确还原', async () => {
    const content = 'hello 中转';
    const filename = '测试 文件.txt';
    const res = await uploadTransfer(content, { filename });
    expect(res.status).toBe(200);
    const data = await res.json();

    expect(data.success).toBe(true);
    expect(data.token).toMatch(/^[A-Za-z0-9]{10}$/);
    expect(data.originalName).toBe(filename);
    expect(data.size).toBe(Buffer.byteLength(content));
    expect(data.mime).toBe('text/plain');
    expect(data.md5).toBe(crypto.createHash('md5').update(content).digest('hex'));
    expect(data.url).toBe(`${baseUrl}/d/${data.token}/${encodeURIComponent(filename)}`);
    expect(new Date(data.expiresAt).getTime() - new Date(data.createdAt).getTime()).toBe(10 * DAY);

    const stored = transfer.filePath(data.token);
    expect(fs.readFileSync(stored, 'utf8')).toBe(content);
    expect(transfer.get(data.token).originalName).toBe(filename);
  });

  it('支持 expiresInDays 表单字段与查询参数覆盖默认有效期', async () => {
    const byField = await uploadTransfer('a', { fields: { expiresInDays: '3' } });
    const data1 = await byField.json();
    expect(new Date(data1.expiresAt).getTime() - new Date(data1.createdAt).getTime()).toBe(3 * DAY);

    const byQuery = await uploadTransfer('b', { query: '?expiresInDays=5' });
    const data2 = await byQuery.json();
    expect(new Date(data2.expiresAt).getTime() - new Date(data2.createdAt).getTime()).toBe(5 * DAY);
  });

  it('支持 X-API-Key 请求头', async () => {
    const res = await uploadTransfer('x', { headerName: 'x-api-key' });
    expect(res.status).toBe(200);
  });

  it('非法 expiresInDays 返回 400 且不留下文件与记录', async () => {
    for (const bad of ['0', '31', '1.5', 'abc']) {
      const res = await uploadTransfer('x', { fields: { expiresInDays: bad } });
      expect(res.status).toBe(400);
    }
    expect(transfer.list()).toEqual([]);
    expect(fs.readdirSync(transfer.filesDir())).toEqual([]);
  });

  it('未提供文件时返回 400', async () => {
    const form = new FormData();
    const res = await fetch(`${baseUrl}/api/transfer/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBeTruthy();
  });

  it('超过 100MB 返回 413 且不留下文件与记录', async () => {
    const big = Buffer.alloc(transfer.MAX_UPLOAD_MB * 1024 * 1024 + 1, 0);
    const res = await uploadTransfer(big, { filename: 'big.bin', type: 'application/octet-stream' });
    expect(res.status).toBe(413);
    expect(transfer.list()).toEqual([]);
    expect(fs.readdirSync(transfer.filesDir())).toEqual([]);
  }, 120000);
});

describe('公开下载与删除', () => {
  it('中转 token 可免鉴权下载，支持 Range 与非法区间 416', async () => {
    const uploadRes = await uploadTransfer('0123456789', { filename: '数字.txt' });
    const data = await uploadRes.json();

    const full = await fetch(`${baseUrl}/d/${data.token}`);
    expect(full.status).toBe(200);
    expect(full.headers.get('accept-ranges')).toBe('bytes');
    expect(full.headers.get('content-disposition')).toContain(encodeURIComponent('数字.txt'));
    expect(await full.text()).toBe('0123456789');

    const range = await fetch(`${baseUrl}/d/${data.token}`, { headers: { Range: 'bytes=0-4' } });
    expect(range.status).toBe(206);
    expect(range.headers.get('content-range')).toBe('bytes 0-4/10');
    expect(await range.text()).toBe('01234');

    const invalid = await fetch(`${baseUrl}/d/${data.token}`, { headers: { Range: 'bytes=20-' } });
    expect(invalid.status).toBe(416);
  });

  it('不存在的中转 token 返回 404', async () => {
    const res = await fetch(`${baseUrl}/d/NoSuch0001`);
    expect(res.status).toBe(404);
  });

  it('已过期但未清理的中转文件下载时返回 404 并完成懒清理', async () => {
    const fp = seedTransfer('ExpiredT01', { expired: true });
    const res = await fetch(`${baseUrl}/d/ExpiredT01`);
    expect(res.status).toBe(404);
    expect(fs.existsSync(fp)).toBe(false);
    expect(transfer.get('ExpiredT01')).toBeNull();
  });

  it('直链下载行为保持不变：有效可下载，过期仅 404 不删除物理文件', async () => {
    const dlFp = path.join(tmpRoot, 'directlink-file');
    fs.writeFileSync(dlFp, 'directlink-body');
    const origGet = directlink.get;
    const origFilePath = directlink.filePath;
    const origIsExpired = directlink.isExpired;
    try {
      directlink.filePath = () => dlFp;
      directlink.get = (token) => {
        if (token === 'DlValid001') return { originalName: '直链.txt', mime: 'text/plain' };
        if (token === 'DlExpire01') return { originalName: 'old.txt', expiresAt: new Date(Date.now() - 1000).toISOString() };
        return null;
      };
      directlink.isExpired = origIsExpired;

      const ok = await fetch(`${baseUrl}/d/DlValid001`);
      expect(ok.status).toBe(200);
      expect(ok.headers.get('content-disposition')).toContain(encodeURIComponent('直链.txt'));
      expect(await ok.text()).toBe('directlink-body');

      const expired = await fetch(`${baseUrl}/d/DlExpire01`);
      expect(expired.status).toBe(404);
      expect(fs.existsSync(dlFp)).toBe(true);
    } finally {
      directlink.get = origGet;
      directlink.filePath = origFilePath;
      directlink.isExpired = origIsExpired;
    }
  });

  it('调用方可凭 API Key 或登录 JWT 提前删除，删除后链接立即 404', async () => {
    const up = await uploadTransfer('to-delete');
    const { token } = await up.json();
    expect(fs.existsSync(transfer.filePath(token))).toBe(true);

    const del = await fetch(`${baseUrl}/api/transfer/${token}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${apiKey}` }
    });
    expect(del.status).toBe(200);
    expect(await del.json()).toEqual({ success: true });
    expect(transfer.get(token)).toBeNull();
    expect(fs.existsSync(transfer.filePath(token))).toBe(false);
    expect((await fetch(`${baseUrl}/d/${token}`)).status).toBe(404);

    const up2 = await uploadTransfer('to-delete-jwt');
    const { token: token2 } = await up2.json();
    const delJwt = await fetch(`${baseUrl}/api/transfer/${token2}`, { method: 'DELETE', headers: jwtAuth() });
    expect(delJwt.status).toBe(200);
  });

  it('删除不存在的 token 返回 404，未授权删除返回 401', async () => {
    const notFound = await fetch(`${baseUrl}/api/transfer/NotExist01`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${apiKey}` }
    });
    expect(notFound.status).toBe(404);

    const unauthorized = await fetch(`${baseUrl}/api/transfer/NotExist01`, { method: 'DELETE' });
    expect(unauthorized.status).toBe(401);
  });
});

describe('中转文件列表', () => {
  it('登录用户仅能看到未过期文件，列表懒清理过期记录', async () => {
    const a = await (await uploadTransfer('aaa', { filename: 'a.txt' })).json();
    const b = await (await uploadTransfer('bbb', { filename: 'b.txt' })).json();
    const expiredFp = seedTransfer('ExpiredL01', { expired: true });

    const res = await fetch(`${baseUrl}/api/transfer`, { headers: jwtAuth() });
    expect(res.status).toBe(200);
    const items = await res.json();

    expect(items).toHaveLength(2);
    const tokens = items.map(item => item.token).sort();
    expect(tokens).toEqual([a.token, b.token].sort());
    const first = items.find(item => item.token === a.token);
    expect(first.url).toBe(`${baseUrl}/d/${a.token}/a.txt`);
    expect(first.originalName).toBe('a.txt');
    expect(first.size).toBe(3);
    expect(first.md5).toBe(crypto.createHash('md5').update('aaa').digest('hex'));
    expect(first.expiresAt).toBeTruthy();

    expect(fs.existsSync(expiredFp)).toBe(false);
    expect(transfer.get('ExpiredL01')).toBeNull();
  });
});

describe('直链上传上限不受反代体积适配影响', () => {
  it('uploadMaxSize 为 1 时直链上传 2MB 仍返回 413', async () => {
    const dlTempDir = path.join(tmpRoot, 'dl-files');
    fs.mkdirSync(dlTempDir, { recursive: true });
    const origEnsureDirs = directlink.ensureDirs;
    const origFilesDir = directlink.FILES_DIR;
    const origGenerateToken = directlink.generateToken;
    config.getSettings = () => ({ ...config.DEFAULT_SETTINGS, uploadMaxSize: 1 });
    try {
      directlink.ensureDirs = () => {};
      directlink.FILES_DIR = dlTempDir;
      let seq = 0;
      directlink.generateToken = () => `DlTestTok${++seq}`;

      const form = new FormData();
      form.append('file', new Blob([Buffer.alloc(2 * 1024 * 1024)]), 'big.bin');
      const res = await fetch(`${baseUrl}/api/directlink/upload`, {
        method: 'POST',
        headers: jwtAuth(),
        body: form
      });
      expect(res.status).toBe(413);
      expect(fs.readdirSync(dlTempDir)).toEqual([]);
    } finally {
      directlink.ensureDirs = origEnsureDirs;
      directlink.FILES_DIR = origFilesDir;
      directlink.generateToken = origGenerateToken;
    }
  });
});
