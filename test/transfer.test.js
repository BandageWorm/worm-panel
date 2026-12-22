const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const transfer = require('../src/services/transfer');
const config = require('../src/services/config');
const nginx = require('../src/services/nginx');

const DAY = 24 * 60 * 60 * 1000;

function seedFile(token, options = {}) {
  const { expired = false, createFile = true, mtime } = options;
  transfer.ensureDirs();
  const fp = transfer.filePath(token);
  if (createFile) fs.writeFileSync(fp, `content-${token}`);
  const now = Date.now();
  transfer.add(token, {
    originalName: `${token}.txt`,
    size: 10,
    mime: 'text/plain',
    md5: null,
    createdAt: new Date(now - 2 * DAY).toISOString(),
    expiresAt: new Date(expired ? now - 1000 : now + DAY).toISOString()
  });
  if (mtime) fs.utimesSync(fp, new Date(mtime), new Date(mtime));
  return fp;
}

describe('文件中转服务', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'worm-transfer-'));
    transfer._test.setPaths({
      transferDir: path.join(tmpRoot, 'transfer'),
      directlinkIndexPath: path.join(tmpRoot, 'directlink-index.json')
    });
  });

  afterEach(() => {
    transfer.stop();
    transfer._test.resetPaths();
    transfer._test.clearApiKey();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  describe('API Key', () => {
    it('DEFAULT_CONFIG 包含 transferApiKey 默认值，旧配置缺少字段时按 null 处理', () => {
      expect(config.DEFAULT_CONFIG.transferApiKey).toBeNull();
      // 旧配置对象没有 transferApiKey，合并默认值后得到 null
      const merged = { ...config.DEFAULT_CONFIG, ...{ initialized: true } };
      expect(merged.transferApiKey).toBeNull();
    });

    it('生成的 API Key 形如 wp_ + 48 位小写十六进制', () => {
      const key = transfer.generateApiKey();
      expect(key).toMatch(/^wp_[0-9a-f]{48}$/);
    });

    it('verifyApiKey 仅接受完全一致的 Key，且拒绝空值与长度不一致的输入', () => {
      const key = transfer.generateApiKey();
      expect(transfer.verifyApiKey(key, key)).toBe(true);
      expect(transfer.verifyApiKey('wp_wrong', key)).toBe(false);
      expect(transfer.verifyApiKey('', key)).toBe(false);
      expect(transfer.verifyApiKey(null, key)).toBe(false);
      expect(transfer.verifyApiKey(key, null)).toBe(false);
      expect(transfer.verifyApiKey(`${key}x`, key)).toBe(false);
    });

    it('重置 API Key 后旧 Key 立即失效', () => {
      transfer._test.setApiKey(null);
      expect(transfer.getApiKey()).toBeNull();

      const first = transfer.resetApiKey();
      expect(transfer.getApiKey()).toBe(first);
      expect(transfer.verifyApiKey(first)).toBe(true);

      const second = transfer.resetApiKey();
      expect(second).not.toBe(first);
      expect(transfer.verifyApiKey(first)).toBe(false);
      expect(transfer.verifyApiKey(second)).toBe(true);
    });
  });

  describe('token 生成', () => {
    it('生成 10 位字母数字 token', () => {
      const token = transfer.generateToken();
      expect(token).toMatch(/^[A-Za-z0-9]{10}$/);
    });

    it('查重同时覆盖中转索引与直链索引', () => {
      fs.writeFileSync(
        path.join(tmpRoot, 'directlink-index.json'),
        JSON.stringify({ Direct001: { originalName: 'a.txt' } }),
        'utf8'
      );
      seedFile('Transfer01');
      expect(transfer._test.isTokenTaken('Direct001')).toBe(true);
      expect(transfer._test.isTokenTaken('Transfer01')).toBe(true);
      expect(transfer._test.isTokenTaken('FreeToken1')).toBe(false);
    });
  });

  describe('记录与清理', () => {
    it('add / get / list / remove 正常工作，remove 同时删除物理文件', () => {
      const fp = seedFile('RecToken01');
      expect(transfer.get('RecToken01').originalName).toBe('RecToken01.txt');
      expect(transfer.list().map(item => item.token)).toContain('RecToken01');

      expect(transfer.remove('RecToken01')).toBe(true);
      expect(fs.existsSync(fp)).toBe(false);
      expect(transfer.get('RecToken01')).toBeNull();
      expect(transfer.remove('RecToken01')).toBe(false);
    });

    it('computeMd5 与 crypto 计算的 MD5 一致', async () => {
      const fp = path.join(tmpRoot, 'md5.txt');
      fs.writeFileSync(fp, 'hello 中转 md5');
      const expected = crypto.createHash('md5').update('hello 中转 md5').digest('hex');
      await expect(transfer.computeMd5(fp)).resolves.toBe(expected);
    });

    it('cleanup 删除过期记录与物理文件，保留未过期记录', () => {
      const expiredFp = seedFile('Expired001', { expired: true });
      const validFp = seedFile('Valid00001');

      const result = transfer.cleanup();

      expect(result.removed).toBe(1);
      expect(fs.existsSync(expiredFp)).toBe(false);
      expect(transfer.get('Expired001')).toBeNull();
      expect(fs.existsSync(validFp)).toBe(true);
      expect(transfer.get('Valid00001')).not.toBeNull();
    });

    it('cleanup 清理物理文件缺失的脏记录', () => {
      seedFile('Missing001', { createFile: false });
      const result = transfer.cleanup();
      expect(result.removed).toBe(1);
      expect(transfer.get('Missing001')).toBeNull();
    });

    it('cleanup 仅删除超过 10 分钟宽限期的孤儿文件', () => {
      transfer.ensureDirs();
      const now = Date.now();
      const young = path.join(transfer.filesDir(), 'YoungOrphan');
      const old = path.join(transfer.filesDir(), 'OldOrphan1');
      fs.writeFileSync(young, 'young');
      fs.writeFileSync(old, 'old');
      const oldTime = new Date(now - 20 * 60 * 1000);
      fs.utimesSync(old, oldTime, oldTime);

      const result = transfer.cleanup({ now });

      expect(result.orphans).toBe(1);
      expect(fs.existsSync(young)).toBe(true);
      expect(fs.existsSync(old)).toBe(false);
    });

    it('start 启动时立即清理一次并创建 unref 的定时器', () => {
      const expiredFp = seedFile('StartExp01', { expired: true });
      const timer = transfer.start();

      expect(fs.existsSync(expiredFp)).toBe(false);
      expect(transfer.get('StartExp01')).toBeNull();
      expect(timer).toBeTruthy();
      expect(typeof timer.hasRef).toBe('function');
      expect(timer.hasRef()).toBe(false);
      expect(transfer.CLEANUP_INTERVAL_MS).toBeLessThanOrEqual(5 * 60 * 1000);
      transfer.stop();
    });
  });
});

describe('面板反代上传体积上限', () => {
  let originalGetSettings;

  beforeEach(() => {
    originalGetSettings = config.getSettings;
  });

  afterEach(() => {
    config.getSettings = originalGetSettings;
  });

  it('uploadMaxSize 小于 100 时取 100', () => {
    config.getSettings = () => ({ uploadMaxSize: 50 });
    expect(nginx.effectiveBodyLimitMb()).toBe(100);
    expect(nginx.generateSelfConfig('example.com', 4567)).toContain('client_max_body_size 100M;');
  });

  it('uploadMaxSize 大于 100 时使用配置值', () => {
    config.getSettings = () => ({ uploadMaxSize: 500 });
    expect(nginx.effectiveBodyLimitMb()).toBe(500);
    expect(nginx.generateSelfConfig('example.com', 4567)).toContain('client_max_body_size 500M;');
  });
});
