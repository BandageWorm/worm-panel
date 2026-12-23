const fs = require('fs');
const jwt = require('jsonwebtoken');
const { JWT_SECRET, signScopedTicket } = require('../src/utils/crypto');
const { createTerminal, consumeTerminalTicket, createPromptRcFile } = require('../src/services/terminal');

describe('终端一次性票据', () => {
  it('同一条终端票据只能消费一次', () => {
    const ticket = signScopedTicket('terminal', '30s');
    const payload = consumeTerminalTicket(ticket);
    expect(payload).toMatchObject({ sub: 'admin', scope: 'terminal' });
    expect(typeof payload.jti).toBe('string');
    // 重放同一张票据（例如从 URL/日志里拿到）必须失败
    expect(consumeTerminalTicket(ticket)).toBeNull();
  });

  it('每次签发的票据相互独立', () => {
    const first = signScopedTicket('terminal', '30s');
    const second = signScopedTicket('terminal', '30s');
    expect(first).not.toBe(second);
    expect(consumeTerminalTicket(first)).not.toBeNull();
    expect(consumeTerminalTicket(second)).not.toBeNull();
  });

  it('拒绝其他用途的票据', () => {
    expect(consumeTerminalTicket(signScopedTicket('download', '30s'))).toBeNull();
  });

  it('拒绝缺少 jti 的旧格式票据', () => {
    const legacy = jwt.sign({ sub: 'admin', scope: 'terminal' }, JWT_SECRET, { expiresIn: '30s' });
    expect(consumeTerminalTicket(legacy)).toBeNull();
  });

  it('拒绝已过期的票据', () => {
    const expired = jwt.sign(
      { sub: 'admin', scope: 'terminal', jti: 'expired-ticket', exp: Math.floor(Date.now() / 1000) - 10 },
      JWT_SECRET
    );
    expect(consumeTerminalTicket(expired)).toBeNull();
  });

  it('无法解析的字符串不抛异常', () => {
    expect(consumeTerminalTicket('not-a-jwt')).toBeNull();
    expect(consumeTerminalTicket('')).toBeNull();
  });
});

describe('终端 WebSocket 认证', () => {
  function fakeWs() {
    return { readyState: 1, close: vi.fn(), on: vi.fn() };
  }

  it('未携带 token 时以 4001 关闭，不启动 pty', () => {
    const ws = fakeWs();
    createTerminal(ws, { url: '/api/terminal' });
    expect(ws.close).toHaveBeenCalledWith(4001, expect.stringContaining('token'));
  });

  it('已消费过的票据再次握手被拒绝', () => {
    const ticket = signScopedTicket('terminal', '30s');
    expect(consumeTerminalTicket(ticket)).not.toBeNull();
    const ws = fakeWs();
    createTerminal(ws, { url: `/api/terminal?token=${encodeURIComponent(ticket)}` });
    expect(ws.close).toHaveBeenCalledWith(4001, expect.stringContaining('已使用'));
  });
});

describe('终端提示符标记', () => {
  it('rcfile 先加载用户原有 bashrc，再追加 OSC 133;B 零宽标记', () => {
    const rcFile = createPromptRcFile();
    try {
      const content = fs.readFileSync(rcFile, 'utf8');
      expect(content).toContain('if [ -f "$HOME/.bashrc" ]; then . "$HOME/.bashrc"; fi');
      expect(content).toContain('PS1="${PS1}\\[\\033]133;B\\a\\]"');
    } finally {
      fs.unlinkSync(rcFile);
    }
  });
});
