const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const config = require('./config');
const { verifyToken } = require('../utils/crypto');

const MAX_COLS = 500;
const MAX_ROWS = 200;
const HEARTBEAT_INTERVAL = 25000;
const CLOSE_AUTH_FAILED = 4001;
const CLOSE_START_FAILED = 1011;

// 已使用的终端票据 jti -> 过期时间（毫秒）。
// 票据本身是 30 秒有效的 JWT，再配合这里的 jti 记录做到真正的一次性使用。
const usedTickets = new Map();

function pruneUsedTickets(now = Date.now()) {
  for (const [jti, expiresAt] of usedTickets) {
    if (expiresAt <= now) usedTickets.delete(jti);
  }
}

// 校验并消费终端票据：签名、用途、密码修改时间、jti 一次性都必须通过。
function consumeTerminalTicket(token) {
  let payload;
  try {
    payload = verifyToken(token);
  } catch {
    return null;
  }
  if (!payload || payload.scope !== 'terminal' || typeof payload.jti !== 'string' || !payload.jti) {
    return null;
  }

  // 与 HTTP 鉴权一致：修改密码后，此前签发的票据全部失效
  const validAfter = Number(config.load().tokensValidAfter) || 0;
  if (validAfter && (payload.iat || 0) * 1000 < validAfter) {
    return null;
  }

  const now = Date.now();
  pruneUsedTickets(now);
  if (usedTickets.has(payload.jti)) {
    return null;
  }
  usedTickets.set(payload.jti, (payload.exp || 0) * 1000);
  return payload;
}

function closeWithReason(ws, code, reason) {
  try {
    ws.close(code, reason);
  } catch {}
}

// 终端专用 bash rcfile：先加载用户原有 .bashrc，再在 PS1 末尾追加零宽 OSC 133;B
// （提示符结束）标记。浏览器端据此判断 shell 已回到提示符、可以安全地做本地回显预测。
function createPromptRcFile() {
  const rcFile = path.join(
    os.tmpdir(),
    `worm-panel-terminal-${process.pid}-${crypto.randomBytes(8).toString('hex')}.bashrc`
  );
  const lines = [
    '# Worm Panel 终端会话临时 rcfile（会话结束后自动删除）',
    'if [ -f "$HOME/.bashrc" ]; then . "$HOME/.bashrc"; fi',
    'if [ -z "${PS1+x}" ]; then PS1="\\s-\\v\\$ "; fi',
    'PS1="${PS1}\\[\\033]133;B\\a\\]"',
    ''
  ];
  fs.writeFileSync(rcFile, lines.join('\n'), { mode: 0o600, flag: 'wx' });
  return rcFile;
}

function createTerminal(ws, req) {
  // 票据放在 query string 里：浏览器 WebSocket API 无法设置 Authorization 头
  const url = new URL(req.url, 'http://localhost');
  const token = url.searchParams.get('token');

  if (!token) {
    closeWithReason(ws, CLOSE_AUTH_FAILED, '未提供认证 token');
    return;
  }

  if (!consumeTerminalTicket(token)) {
    closeWithReason(ws, CLOSE_AUTH_FAILED, 'token 无效、已过期或已使用');
    return;
  }

  let ptyProcess = null;
  let heartbeatTimer = null;
  let rcFile = null;

  const removeRcFile = () => {
    if (rcFile) {
      try { fs.unlinkSync(rcFile); } catch {}
      rcFile = null;
    }
  };

  const cleanup = () => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (ptyProcess) {
      const proc = ptyProcess;
      ptyProcess = null;
      try { proc.kill(); } catch {}
    }
    removeRcFile();
  };

  try {
    const shell = os.platform() === 'win32' ? 'powershell.exe' : '/bin/bash';
    const pty = require('node-pty');
    let spawnArgs = [];
    if (os.platform() !== 'win32') {
      rcFile = createPromptRcFile();
      spawnArgs = ['--rcfile', rcFile, '-i'];
    }

    const term = pty.spawn(shell, spawnArgs, {
      name: 'xterm-256color',
      cols: 80,
      rows: 24,
      cwd: os.homedir() || '/',
      env: {
        ...process.env,
        TERM: 'xterm-256color',
        LANG: 'C.UTF-8',
        LC_ALL: 'C.UTF-8'
      }
    });
    ptyProcess = term;

    // 心跳：既用于清理半开连接留下的僵尸 shell，也让经过 Nginx 的连接不会因
    // 默认 60 秒 proxy_read_timeout 在空闲时被断开。
    let alive = true;
    ws.on('pong', () => { alive = true; });
    heartbeatTimer = setInterval(() => {
      if (!alive) {
        try { ws.terminate(); } catch {}
        return;
      }
      alive = false;
      try { ws.ping(); } catch {}
    }, HEARTBEAT_INTERVAL);
    if (heartbeatTimer.unref) heartbeatTimer.unref();

    const resizePty = (cols, rows) => {
      try { term.resize(cols, rows); } catch {}
    };

    term.onData((data) => {
      try {
        if (ws.readyState === 1) { // OPEN
          ws.send(JSON.stringify({ type: 'output', data }));
        }
      } catch {}
    });

    term.onExit(({ exitCode, signal } = {}) => {
      ptyProcess = null;
      removeRcFile();
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      try {
        if (ws.readyState === 1) {
          ws.send(JSON.stringify({ type: 'exit', exitCode, signal }));
          ws.close();
        }
      } catch {}
    });

    ws.on('message', (raw) => {
      const text = raw.toString();
      let msg;
      try {
        msg = JSON.parse(text);
      } catch {
        // 非 JSON 输入按原始字符写入终端
        if (ptyProcess) {
          try { ptyProcess.write(text); } catch {}
        }
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      try {
        if (msg.type === 'input' && typeof msg.data === 'string') {
          if (ptyProcess) ptyProcess.write(msg.data);
        } else if (msg.type === 'resize') {
          const cols = Number(msg.cols);
          const rows = Number(msg.rows);
          if (Number.isFinite(cols) && Number.isFinite(rows) && cols >= 2 && rows >= 1) {
            resizePty(Math.min(Math.floor(cols), MAX_COLS), Math.min(Math.floor(rows), MAX_ROWS));
          }
        }
      } catch {}
    });
  } catch (err) {
    cleanup();
    try {
      if (ws.readyState === 1) {
        ws.send(JSON.stringify({ type: 'output', data: `\r\n\x1b[31m终端启动失败: ${err.message}\x1b[0m\r\n` }));
      }
      ws.close(CLOSE_START_FAILED, '终端启动失败');
    } catch {}
    return;
  }

  // Handle close and error
  ws.on('close', cleanup);
  ws.on('error', cleanup);
}

module.exports = { createTerminal, consumeTerminalTicket, createPromptRcFile };
