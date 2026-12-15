const { verifyToken } = require('../utils/crypto');

function createTerminal(ws, req) {
  // Verify JWT from query parameter
  const url = new URL(req.url, 'http://localhost');
  const token = url.searchParams.get('token');

  if (!token) {
    ws.close(4001, '未提供认证 token');
    return;
  }

  let payload;
  try {
    payload = verifyToken(token);
  } catch {
    ws.close(4001, 'token 无效或已过期');
    return;
  }

  if (!payload || payload.scope !== 'terminal') {
    ws.close(4001, '认证失败');
    return;
  }

  let ptyProcess = null;

  try {
    const os = require('os');
    const shell = os.platform() === 'win32' ? 'powershell.exe' : '/bin/bash';
    const pty = require('node-pty');

    const term = pty.spawn(shell, [], {
      name: 'xterm-256color',
      cols: 80,
      rows: 24,
      cwd: process.env.HOME || '/root',
      env: {
        ...process.env,
        TERM: 'xterm-256color',
        LANG: 'en_US.UTF-8',
        LC_ALL: 'en_US.UTF-8',
        PS1: '$ '
      }
    });

    // Handle window size message before setting up data handler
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

    term.onExit(() => {
      try {
        if (ws.readyState === 1) {
          ws.send(JSON.stringify({ type: 'exit' }));
          ws.close();
        }
      } catch {}
      ptyProcess = null;
    });

    ptyProcess = term;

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
          term.write(msg.data);
        } else if (msg.type === 'resize') {
          const cols = parseInt(msg.cols, 10);
          const rows = parseInt(msg.rows, 10);
          if (cols > 0 && rows > 0) resizePty(cols, rows);
        }
      } catch {}
    });

  } catch (err) {
    // node-pty not available or failed to spawn
    try {
      if (ws.readyState === 1) {
        ws.send(JSON.stringify({ type: 'output', data: `\r\n\x1b[31m终端启动失败: ${err.message}\x1b[0m\r\n` }));
      }
    } catch {}
    try { ws.close(); } catch {}
    return;
  }

  // Handle close and error
  const cleanup = () => {
    if (ptyProcess) {
      try { ptyProcess.kill(); } catch {}
      ptyProcess = null;
    }
  };

  ws.on('close', cleanup);
  ws.on('error', cleanup);
}

module.exports = { createTerminal };
