const fs = require('fs');
const os = require('os');
const path = require('path');

// 必须在 require 服务之前设置，以隔离测试数据目录
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'worm-pm2-test-'));
process.env.WORM_DATA_DIR = tmpRoot;

const registry = require('../src/services/pm2Registry');
const pm2svc = require('../src/services/pm2');

const APPS_FILE = path.join(tmpRoot, 'pm2-apps.json');
const LEGACY_FILE = path.join(tmpRoot, 'workers.json');
const WORKERS_DIR = path.join(tmpRoot, 'workers');

function rmIfExists(file) {
  try { fs.rmSync(file, { recursive: true, force: true }); } catch {}
}

function makeDir(...parts) {
  const dir = path.join(...parts);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function makeRawProc(name, { env = {}, id = 0, pmOut = '', pmErr = '' } = {}) {
  return {
    name,
    pm_id: id,
    pid: 1200 + id,
    monit: { cpu: 0, memory: 1024 },
    pm2_env: {
      name,
      pm_exec_path: '/bin/sh',
      args: ['-c', 'sleep 60'],
      pm_cwd: tmpRoot,
      exec_interpreter: '/bin/sh',
      env: { PATH: '/usr/bin:/bin', PORT: '3000', ...env },
      exec_mode: 'fork_mode',
      instances: 1,
      autorestart: true,
      node_args: [],
      namespace: 'default',
      status: 'online',
      pm_uptime: Date.now(),
      restart_time: 0,
      pm_out_log_path: pmOut || path.join(tmpRoot, 'logs', `${name}-out.log`),
      pm_err_log_path: pmErr || path.join(tmpRoot, 'logs', `${name}-error.log`),
      merge_logs: true,
      log_date_format: 'MM-DD HH:mm:ss',
      max_restarts: 5,
      min_uptime: 10000
    }
  };
}

function createFakeState(initialProcs = []) {
  const procs = initialProcs.map((p, i) => ({ ...p, pm_id: p.pm_id === undefined ? i : p.pm_id }));
  return {
    procs,
    calls: [],
    nextId: procs.reduce((max, p) => Math.max(max, Number(p.pm_id) || 0), -1) + 1,
    failStart: null,
    failDelete: null,
    apiInstances: 0
  };
}

// 轻量的 PM2 API 替身：只实现本模块用到的回调式方法
function createFakeFactory(state) {
  return () => {
    state.apiInstances += 1;
    return {
      connect(cb) { cb(null); },
      disconnect(cb) { if (cb) cb(null); },
      list(cb) {
        state.calls.push(['list']);
        setImmediate(() => cb(null, JSON.parse(JSON.stringify(state.procs))));
      },
      dump(cb) {
        state.calls.push(['dump']);
        setImmediate(() => cb(null, { success: true }));
      },
      start(options, cb) {
        state.calls.push(['start', options && options.name]);
        if (state.failStart && state.failStart(options)) {
          setImmediate(() => cb(new Error('fake start failed')));
          return;
        }
        const id = state.nextId++;
        const name = options.name;
        const env = { ...process.env, ...(options.env || {}), PM2_HOME: '/tmp/fake-pm2', PM2_PROGRAMMATIC: 'true', unique_id: 'fake-uid', [name]: 'fake-uid' };
        const proc = {
          name,
          pm_id: id,
          pid: 2000 + id,
          pm2_env: {
            name,
            pm_exec_path: options.script,
            args: Array.isArray(options.args) ? options.args : (options.args ? String(options.args).split(/\s+/) : []),
            pm_cwd: options.cwd,
            exec_interpreter: options.interpreter || (options.script && /\.sh$/.test(options.script) ? '/bin/sh' : 'node'),
            env,
            exec_mode: options.exec_mode || 'fork_mode',
            instances: options.instances || 1,
            watch: options.watch !== undefined ? options.watch : false,
            autorestart: options.autorestart !== undefined ? options.autorestart : true,
            restart_delay: options.restart_delay,
            max_memory_restart: options.max_memory_restart,
            kill_timeout: options.kill_timeout,
            wait_ready: options.wait_ready,
            node_args: options.node_args || [],
            namespace: options.namespace || 'default',
            pm_out_log_path: options.out_file,
            pm_err_log_path: options.error_file,
            merge_logs: options.merge_logs,
            log_date_format: options.log_date_format,
            max_restarts: options.max_restarts,
            min_uptime: options.min_uptime,
            status: 'online',
            pm_uptime: Date.now(),
            restart_time: 0
          }
        };
        state.procs = state.procs.filter(p => p.name !== name);
        state.procs.push(proc);
        setImmediate(() => cb(null, [proc]));
      },
      delete(target, cb) {
        state.calls.push(['delete', target]);
        if (state.failDelete && state.failDelete(target)) {
          setImmediate(() => cb(new Error('fake delete failed')));
          return;
        }
        const s = String(target);
        state.procs = state.procs.filter(p => !(p.name === s || String(p.pm_id) === s));
        setImmediate(() => cb(null, []));
      },
      restart(target, cb) {
        state.calls.push(['restart', target]);
        const s = String(target);
        for (const p of state.procs) {
          if (p.name === s || String(p.pm_id) === s) {
            p.pm2_env.status = 'online';
            p.pm2_env.pm_uptime = Date.now();
            p.pm2_env.restart_time = (p.pm2_env.restart_time || 0) + 1;
          }
        }
        setImmediate(() => cb(null, state.procs));
      },
      stop(target, cb) {
        state.calls.push(['stop', target]);
        const s = String(target);
        for (const p of state.procs) {
          if (p.name === s || String(p.pm_id) === s) p.pm2_env.status = 'stopped';
        }
        setImmediate(() => cb(null, state.procs));
      },
      reload(target, cb) {
        state.calls.push(['reload', target]);
        setImmediate(() => cb(null, state.procs));
      }
    };
  };
}

function useFake(state) {
  pm2svc._test.setClientFactory(createFakeFactory(state));
}

beforeEach(() => {
  pm2svc._test.resetState();
  rmIfExists(APPS_FILE);
  rmIfExists(LEGACY_FILE);
  rmIfExists(`${APPS_FILE}.bak`);
  rmIfExists(WORKERS_DIR);
});

afterAll(() => {
  delete process.env.WORM_DATA_DIR;
  rmIfExists(tmpRoot);
});

describe('PM2 统一配置数据源', () => {
  it('旧的 workers.json 会自动迁移到 pm2-apps.json 并正确识别类型', () => {
    const workerDir = makeDir(WORKERS_DIR, 'legacy-worker');
    const genericDir = makeDir(WORKERS_DIR, 'legacy-generic');
    fs.writeFileSync(LEGACY_FILE, JSON.stringify([
      { name: 'legacy-worker', repo: 'https://github.com/example/w', entry: 'index.js', branch: 'main', port: 8787, path: workerDir, createdAt: '2026-01-01T00:00:00.000Z' },
      { name: 'legacy-generic', type: 'generic', repo: 'https://github.com/example/g', command: 'npm start', branch: 'main', port: 9001, path: genericDir, createdAt: '2026-01-01T00:00:00.000Z' }
    ]));
    const apps = registry.listApps();
    expect(apps.map(a => [a.name, a.type])).toEqual([['legacy-worker', 'worker'], ['legacy-generic', 'generic']]);
    expect(apps[1].port).toBe(9001);
    expect(fs.existsSync(APPS_FILE)).toBe(true);
    // 迁移后旧文件不再作为来源：改旧文件不会影响结果
    fs.writeFileSync(LEGACY_FILE, JSON.stringify([]));
    expect(registry.getApp('legacy-worker')).not.toBeNull();
    expect(registry.getApp('legacy-generic').path).toBe(genericDir);
  });

  it('upsertApp 支持重命名并保留 createdAt，removeApp 删除记录', () => {
    const rec = {
      name: 'first', type: 'custom', script: '/bin/sh', args: ['-c', 'sleep 60'],
      cwd: tmpRoot, interpreter: '/bin/sh', env: { PORT: '3000', FOO: 'bar' }, options: {}
    };
    const saved = registry.upsertApp(rec);
    expect(saved.createdAt).toBeTruthy();
    expect(registry.getApp('first').env.FOO).toBe('bar');
    registry.upsertApp({ ...rec, name: 'renamed' }, 'first');
    expect(registry.getApp('first')).toBeNull();
    expect(registry.getApp('renamed').createdAt).toBe(saved.createdAt);
    expect(registry.removeApp('renamed')).toBe(true);
    expect(registry.getApp('renamed')).toBeNull();
  });

  it('写入统一配置时使用安全文件名并保持字段结构', () => {
    registry.upsertApp({
      name: 'shape', type: 'custom', script: '/bin/sh', args: '--flag "a b"', cwd: tmpRoot,
      interpreter: '', env: { A: 1, B: null }, options: { watch: true, out_file: '/tmp/x.log', unknown: 'ignored' }
    });
    const rec = registry.getApp('shape');
    expect(rec.args).toEqual(['--flag', 'a b']);
    expect(rec.env).toEqual({ A: '1' });
    expect(rec.options).toEqual({ watch: true, out_file: '/tmp/x.log' });
    expect(fs.existsSync(APPS_FILE)).toBe(true);
  });
});

describe('进程名与配置校验', () => {
  const validateName = registry._test.validateAppName;

  it('接受普通进程名', () => {
    for (const name of ['my-app', 'worker_1.2', 'html-tools', 'A1', '_legacy', '.dot-app', '-dash-app']) {
      expect(validateName(name)).toBe(name);
    }
  });

  it('拒绝 PM2 保留名、纯数字、配置文件名片段和非法字符', () => {
    for (const name of ['', 'all', '123', '1e2', 'Infinity', 'foo.json', 'app.yml', 'x.config.js', 'a..b', 'a/b', 'a b', 'a:b', 'a'.repeat(65)]) {
      expect(() => validateName(name)).toThrow();
    }
  });

  it('校验自定义进程的目录、启动命令与解释器', () => {
    const base = { name: 'custom-check', type: 'custom', script: '/bin/sh', args: [], cwd: tmpRoot, interpreter: '', env: {}, options: {} };
    expect(() => registry.validateRecord({ ...base })).not.toThrow();
    expect(() => registry.validateRecord({ ...base, cwd: 'relative/path' })).toThrow(/绝对路径/);
    expect(() => registry.validateRecord({ ...base, cwd: path.join(tmpRoot, 'missing') })).toThrow(/工作目录不存在/);
    expect(() => registry.validateRecord({ ...base, script: '/bin/sh -c echo' })).toThrow(/只填可执行文件/);
    expect(() => registry.validateRecord({ ...base, script: '/no/such/script' })).toThrow(/启动命令不存在/);
    expect(() => registry.validateRecord({ ...base, interpreter: 'ruby' })).toThrow(/解释器不可用/);
    expect(() => registry.validateRecord({ ...base, options: { exec_mode: 'weird' } })).toThrow(/exec_mode/);
  });

  it('校验 Git 记录的项目目录、命令白名单与端口', () => {
    const dir = makeDir(WORKERS_DIR, 'check-proj');
    const rec = { name: 'check-proj', type: 'generic', repo: 'https://github.com/example/app', branch: 'main', command: 'npm start', port: 9001, path: dir };
    expect(() => registry.validateRecord({ ...rec })).not.toThrow();
    expect(() => registry.validateRecord({ ...rec, command: 'rm -rf /' })).toThrow(/不允许的启动命令/);
    expect(() => registry.validateRecord({ ...rec, port: 70000 })).toThrow(/端口/);
    expect(() => registry.validateRecord({ ...rec, path: '/etc' })).toThrow(/项目路径不合法/);
    expect(() => registry.validateRecord({ ...rec, repo: 'javascript:alert(1)' })).toThrow(/repo/);
    const worker = { name: 'check-proj', type: 'worker', repo: 'https://github.com/example/app', branch: 'main', entry: 'index.js', port: 8787, path: dir };
    expect(() => registry.validateRecord({ ...worker })).not.toThrow();
    expect(() => registry.validateRecord({ ...worker, port: '' })).toThrow(/端口不能为空/);
    expect(() => registry.validateRecord({ ...worker, entry: '../escape' })).toThrow(/入口文件/);
  });

  it('解析带引号的启动参数', () => {
    expect(registry.parseArgs('--flag "hello world" \'a b\'')).toEqual(['--flag', 'hello world', 'a b']);
    expect(registry.formatArgs(['--flag', 'hello world'])).toBe('--flag "hello world"');
  });
});

describe('运行态回填与启动配置生成（保留字段）', () => {
  it('recordFromProcess 保留集群、watch、重启参数与日志路径，并剔除 PM2 内部 env', () => {
    const outFile = path.join(tmpRoot, 'old-out.log');
    const errFile = path.join(tmpRoot, 'old-err.log');
    const proc = makeRawProc('keep-fields', {
      env: { SECRET: 'keep-me', PORT: '3456', PM2_PROGRAMMATIC: 'true', PM2_HOME: '/root/.pm2', unique_id: 'u1', 'keep-fields': 'u1', PWD: '/old' },
      pmOut: outFile,
      pmErr: errFile
    });
    Object.assign(proc.pm2_env, {
      exec_mode: 'cluster_mode', instances: 2, watch: ['src'], ignore_watch: ['logs'],
      autorestart: false, restart_delay: 250, max_memory_restart: '256M', kill_timeout: 4000,
      wait_ready: true, node_args: ['--max-old-space-size=256'], namespace: 'prod',
      cron_restart: '0 3 * * *', time: true
    });

    const rec = registry.recordFromProcess(proc);
    expect(rec.type).toBe('custom');
    expect(rec.name).toBe('keep-fields');
    expect(rec.script).toBe('/bin/sh');
    expect(rec.args).toEqual(['-c', 'sleep 60']);
    expect(rec.interpreter).toBe('/bin/sh');
    expect(rec.env).toMatchObject({ SECRET: 'keep-me', PORT: '3456' });
    expect(rec.env.PM2_PROGRAMMATIC).toBeUndefined();
    expect(rec.env.PM2_HOME).toBeUndefined();
    expect(rec.env.unique_id).toBeUndefined();
    expect(rec.env['keep-fields']).toBeUndefined();
    expect(rec.env.PWD).toBeUndefined();
    expect(rec.options).toMatchObject({
      exec_mode: 'cluster_mode', instances: 2, watch: ['src'], ignore_watch: ['logs'], autorestart: false,
      restart_delay: 250, max_memory_restart: '256M', kill_timeout: 4000, wait_ready: true,
      node_args: ['--max-old-space-size=256'], namespace: 'prod', cron_restart: '0 3 * * *', time: true,
      out_file: outFile, error_file: errFile, max_restarts: 5, min_uptime: 10000
    });

    expect(() => registry.validateRecord(JSON.parse(JSON.stringify(rec)))).not.toThrow();
    const opts = registry.buildStartOptions(rec);
    expect(opts).toMatchObject({
      name: 'keep-fields', script: '/bin/sh', args: ['-c', 'sleep 60'], cwd: tmpRoot,
      exec_mode: 'cluster_mode', instances: 2, watch: ['src'], autorestart: false,
      restart_delay: 250, max_memory_restart: '256M', kill_timeout: 4000, wait_ready: true,
      node_args: ['--max-old-space-size=256'], namespace: 'prod', out_file: outFile, error_file: errFile
    });
    expect(opts.env.SECRET).toBe('keep-me');
    expect(opts.env.PORT).toBe('3456');
    expect(opts.interpreter).toBe('/bin/sh');
  });

  it('Worker 与常规项目由统一记录生成各自的启动配置', () => {
    const workerDir = makeDir(WORKERS_DIR, 'gen-worker');
    const genericDir = makeDir(WORKERS_DIR, 'gen-generic');
    const worker = { name: 'gen-worker', type: 'worker', repo: 'https://github.com/example/w', branch: 'main', entry: 'src/index.js', port: 8888, path: workerDir };
    const generic = { name: 'gen-generic', type: 'generic', repo: 'https://github.com/example/g', branch: 'main', command: 'npm start', port: 9001, path: genericDir };
    registry.validateRecord(worker);
    registry.validateRecord(generic);

    const w = registry.buildStartOptions(worker);
    expect(w.cwd).toBe(workerDir);
    expect(w.args).toEqual(['wrangler', 'dev', 'src/index.js', '--port', '8888', '--ip', '0.0.0.0', '--compatibility-date', '2026-05-03']);
    expect(w.out_file).toBe(path.join(tmpRoot, 'logs', 'gen-worker-out.log'));
    expect(w.env.PATH).toBeTruthy();
    expect(w.name).toBe('gen-worker');

    const g = registry.buildStartOptions(generic);
    expect(g.cwd).toBe(genericDir);
    expect(g.args).toEqual(['start']);
    expect(g.script).toMatch(/npm$/);
    expect(g.env.PORT).toBe('9001');
    expect(g.env.PATH).toBeTruthy();
  });
});

describe('PM2 服务：编辑、回滚、启动与日志', () => {
  it('编辑外部进程时接管完整配置并只更新变化的字段', async () => {
    const workDir = makeDir(tmpRoot, 'adopt-cwd');
    const proc = makeRawProc('external-demo', { env: { SSH_KEY: 'secret', PATH: '/custom/bin:/usr/bin' } });
    proc.pm2_env.pm_cwd = workDir;
    Object.assign(proc.pm2_env, {
      exec_mode: 'cluster_mode', instances: 2, watch: ['src'], autorestart: false,
      restart_delay: 150, max_memory_restart: '256M', kill_timeout: 3200,
      wait_ready: true, node_args: ['--max-old-space-size=256'], namespace: 'prod',
      pm_out_log_path: path.join(tmpRoot, 'old-out.log'), pm_err_log_path: path.join(tmpRoot, 'old-err.log')
    });
    const state = createFakeState([proc]);
    useFake(state);

    const result = await pm2svc.updateProcess('external-demo', { name: 'adopted-demo', port: '4100' });
    expect(result.name).toBe('adopted-demo');

    const saved = registry.getApp('adopted-demo');
    expect(saved).toMatchObject({ name: 'adopted-demo', type: 'custom', script: '/bin/sh', interpreter: '/bin/sh', cwd: workDir });
    expect(saved.env).toMatchObject({ SSH_KEY: 'secret', PATH: '/custom/bin:/usr/bin', PORT: '4100' });
    expect(saved.env.PM2_PROGRAMMATIC).toBeUndefined();
    expect(saved.env.PM2_HOME).toBeUndefined();
    expect(saved.env.unique_id).toBeUndefined();
    expect(saved.options).toMatchObject({
      exec_mode: 'cluster_mode', instances: 2, watch: ['src'], autorestart: false,
      restart_delay: 150, max_memory_restart: '256M', kill_timeout: 3200, wait_ready: true,
      node_args: ['--max-old-space-size=256'], namespace: 'prod',
      out_file: path.join(tmpRoot, 'old-out.log'), error_file: path.join(tmpRoot, 'old-err.log')
    });

    expect(registry.getApp('external-demo')).toBeNull();
    expect(state.procs).toHaveLength(1);
    expect(state.procs[0].name).toBe('adopted-demo');
    expect(state.procs[0].pm2_env.exec_mode).toBe('cluster_mode');
    expect(state.procs[0].pm2_env.instances).toBe(2);
    expect(state.procs[0].pm2_env.restart_delay).toBe(150);
    expect(state.procs[0].pm2_env.env.PORT).toBe('4100');
    expect(state.procs[0].pm2_env.env.SSH_KEY).toBe('secret');
    expect(state.procs[0].pm2_env.args).toEqual(['-c', 'sleep 60']);
    expect(state.calls.some(c => c[0] === 'dump')).toBe(true);
  });

  it('新的启动失败时回滚到原进程与原配置，并报告回滚成功', async () => {
    const proc = makeRawProc('rollback-demo', { env: { SECRET: 'old', PORT: '3000' } });
    const state = createFakeState([proc]);
    state.failStart = options => options.name === 'broken-demo';
    useFake(state);

    await expect(pm2svc.updateProcess('rollback-demo', { name: 'broken-demo', port: '4999' }))
      .rejects.toThrow(/更新进程失败.*已回滚到原配置/);

    expect(registry.getApp('broken-demo')).toBeNull();
    expect(registry.getApp('rollback-demo')).toBeNull();
    expect(state.procs).toHaveLength(1);
    expect(state.procs[0].name).toBe('rollback-demo');
    expect(state.procs[0].pm2_env.env.PORT).toBe('3000');
    expect(state.procs[0].pm2_env.env.SECRET).toBe('old');
    // 第一次 start 失败的是新配置，第二次成功的是回滚后的旧配置
    expect(state.calls.filter(c => c[0] === 'start').map(c => c[1])).toEqual(['broken-demo', 'rollback-demo']);
  });

  it('删除前先做完整校验：非法新配置不会动原进程', async () => {
    const proc = makeRawProc('validate-first');
    const state = createFakeState([proc]);
    useFake(state);

    await expect(pm2svc.updateProcess('validate-first', { script: '/no/such/script' }))
      .rejects.toMatchObject({ status: 400 });
    expect(state.procs.map(p => p.name)).toEqual(['validate-first']);
    expect(state.calls.some(c => c[0] === 'delete' || c[0] === 'start')).toBe(false);
    expect(registry.getApp('validate-first')).toBeNull();
  });

  it('Git 项目编辑走统一配置：保留元数据并拒绝不支持改动的字段', async () => {
    const dir = makeDir(WORKERS_DIR, 'worker-demo');
    const rec = { name: 'worker-demo', type: 'worker', repo: 'https://github.com/example/w', branch: 'main', entry: 'index.js', port: 8787, path: dir };
    registry.validateRecord(JSON.parse(JSON.stringify(rec)));
    registry.upsertApp(rec);
    const proc = makeRawProc('worker-demo');
    const state = createFakeState([proc]);
    useFake(state);

    await pm2svc.updateProcess('worker-demo', { entry: 'src/worker.js', port: 8888 });
    const saved = registry.getApp('worker-demo');
    expect(saved).toMatchObject({ type: 'worker', repo: 'https://github.com/example/w', branch: 'main', entry: 'src/worker.js', port: 8888, path: dir });
    expect(saved.updatedAt).toBeTruthy();
    expect(state.procs[0].pm2_env.args).toContain('src/worker.js');
    expect(state.procs[0].pm2_env.args).toContain('8888');

    await expect(pm2svc.updateProcess('worker-demo', { script: '/bin/sh' })).rejects.toThrow(/不支持/);
    expect(state.procs[0].pm2_env.args).toContain('8888');
  });

  it('进程缺失时可从统一配置记录启动，没有记录的进程启动返回 404', async () => {
    const state = createFakeState([]);
    useFake(state);
    registry.upsertApp({ name: 'saved-missing', type: 'custom', script: '/bin/sh', args: ['-c', 'sleep 60'], cwd: tmpRoot, interpreter: '/bin/sh', env: { PORT: '4321' }, options: {} });

    const result = await pm2svc.start('saved-missing');
    expect(result.action).toBe('started');
    expect(state.procs).toHaveLength(1);
    expect(state.procs[0].name).toBe('saved-missing');
    expect(state.procs[0].pm2_env.env.PORT).toBe('4321');
    expect(state.calls.some(c => c[0] === 'dump')).toBe(true);

    await expect(pm2svc.start('unknown-app')).rejects.toMatchObject({ status: 404 });
    expect(state.procs).toHaveLength(1);
  });

  it('已托管的自定义记录更新后保留 env/options，并按新名字替换', async () => {
    registry.upsertApp({
      name: 'custom-a', type: 'custom', script: '/bin/sh', args: ['-c', 'sleep 60'], cwd: tmpRoot,
      interpreter: '/bin/sh', env: { PORT: '4100', TOKEN: 'x' }, options: { watch: false, autorestart: true }
    });
    const state = createFakeState([]);
    useFake(state);
    await pm2svc.start('custom-a');

    await pm2svc.updateProcess('custom-a', { port: '4200', args: '-c "sleep 30"', name: 'custom-b' });
    const saved = registry.getApp('custom-b');
    expect(saved.env).toMatchObject({ PORT: '4200', TOKEN: 'x' });
    expect(saved.args).toEqual(['-c', 'sleep 30']);
    expect(saved.options).toMatchObject({ watch: false, autorestart: true });
    expect(state.procs).toHaveLength(1);
    expect(state.procs[0].name).toBe('custom-b');
    expect(state.procs[0].pm2_env.env.PORT).toBe('4200');
  });

  it('removeProcess 拒绝直接删除 Git 项目，自定义记录会连同进程一起删除', async () => {
    const dir = makeDir(WORKERS_DIR, 'del-worker');
    registry.upsertApp({
      name: 'del-worker', type: 'worker', repo: 'https://github.com/example/w', branch: 'main',
      entry: 'index.js', port: 8787, path: dir
    });
    await expect(pm2svc.removeProcess('del-worker')).rejects.toThrow(/Git 部署项目/);

    registry.upsertApp({
      name: 'del-custom', type: 'custom', script: '/bin/sh', args: [], cwd: tmpRoot,
      interpreter: '/bin/sh', env: {}, options: {}
    });
    const state = createFakeState([makeRawProc('del-custom')]);
    useFake(state);
    const result = await pm2svc.removeProcess('del-custom');
    expect(result.removedProcess).toBe(true);
    expect(result.removedRecord).toBe(true);
    expect(registry.getApp('del-custom')).toBeNull();
    expect(state.procs).toHaveLength(0);
    expect(state.calls.some(c => c[0] === 'dump')).toBe(true);
  });

  it('日志按 PM2 记录的真实 stdout/stderr 路径读取，清空同时处理两个文件', async () => {
    const outFile = path.join(tmpRoot, 'log-demo-out.log');
    const errFile = path.join(tmpRoot, 'log-demo-error.log');
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, 'hello stdout\nsecond line\n');
    fs.writeFileSync(errFile, 'boom stderr\n');
    const proc = makeRawProc('log-demo', { pmOut: outFile, pmErr: errFile });
    const state = createFakeState([proc]);
    useFake(state);

    const res = await pm2svc.getLogs('log-demo');
    expect(res.outFile).toBe(outFile);
    expect(res.errorFile).toBe(errFile);
    expect(res.logs).toContain('hello stdout');
    expect(res.logs).toContain('second line');
    expect(res.logs).toContain('错误输出 (stderr)');
    expect(res.logs).toContain('boom stderr');

    const cleared = await pm2svc.clearLogs('log-demo');
    expect(cleared.cleared).toBe(true);
    expect(fs.statSync(outFile).size).toBe(0);
    expect(fs.statSync(errFile).size).toBe(0);

    const after = await pm2svc.getLogs('log-demo');
    expect(after.logs).toBe('');

    await expect(pm2svc.getLogs('no-such-proc')).rejects.toMatchObject({ status: 404 });
  });

  it('readTailFile 只读取最后 N 行，并对缺失文件做区分', () => {
    const file = path.join(tmpRoot, 'tail.log');
    fs.writeFileSync(file, 'a\nb\nc\nd\n');
    expect(pm2svc._test.readTailFile(file, 2)).toEqual({ missing: false, content: 'c\nd' });
    expect(pm2svc._test.readTailFile(path.join(tmpRoot, 'nope.log'), 2)).toEqual({ missing: true, content: '' });
  });
});

describe('PM2 超时与连接隔离', () => {
  it('只读操作超时会返回 PM2_TIMEOUT，但不会污染下一个操作', async () => {
    pm2svc._test.resetState();
    const state = createFakeState([]);
    useFake(state);
    let slowFinished = false;

    await expect(pm2svc.withClient(async () => {
      await new Promise(resolve => setTimeout(resolve, 80));
      slowFinished = true;
    }, 15)).rejects.toMatchObject({ code: 'PM2_TIMEOUT' });

    const list = await pm2svc.withClient(async client => client.list(), 1000, { mutating: false });
    expect(Array.isArray(list)).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 120));
    expect(slowFinished).toBe(true);
    expect(state.apiInstances).toBeGreaterThanOrEqual(2);
  });

  it('被超时放弃的写操作结束后，下一个写操作才开始', async () => {
    pm2svc._test.resetState();
    const state = createFakeState([]);
    useFake(state);
    let slowFinished = false;

    await expect(pm2svc.withClient(async () => {
      await new Promise(resolve => setTimeout(resolve, 60));
      slowFinished = true;
    }, 10)).rejects.toMatchObject({ code: 'PM2_TIMEOUT' });

    const second = await pm2svc.withClient(async () => slowFinished, 1000);
    expect(second).toBe(true);
  });
});
