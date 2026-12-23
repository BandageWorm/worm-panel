<template>
  <div class="terminal-wrapper" :class="{ collapsed: isCollapsed }">
    <div class="terminal-header" @click="toggleCollapse">
      <span class="terminal-title">
        <el-icon><Monitor /></el-icon>
        终端
      </span>
      <div class="terminal-controls">
        <el-tag v-if="status === 'connected'" size="small" type="success">已连接</el-tag>
        <el-tag v-else-if="status === 'connecting'" size="small" type="warning">连接中</el-tag>
        <el-tag v-else-if="status === 'reconnecting'" size="small" type="warning">重连中</el-tag>
        <el-tag v-else size="small" type="danger">未连接</el-tag>
        <el-button
          v-if="status === 'ended' || status === 'reconnecting'"
          text
          size="small"
          @click.stop="reconnect"
        >重连</el-button>
        <el-button
          text
          size="small"
          :aria-label="isCollapsed ? '展开终端' : '折叠终端'"
          :title="isCollapsed ? '展开终端' : '折叠终端'"
          @click.stop="toggleCollapse"
        >
          <el-icon v-if="isCollapsed"><ArrowDown /></el-icon>
          <el-icon v-else><ArrowUp /></el-icon>
        </el-button>
      </div>
    </div>
    <div v-show="!isCollapsed" class="terminal-content">
      <div class="terminal-toolbar" role="toolbar" aria-label="终端快捷键">
        <el-button
          text
          size="small"
          class="echo-toggle"
          :class="{ 'echo-on': localEchoEnabled }"
          :aria-pressed="localEchoEnabled"
          :title="localEchoEnabled
            ? '本地回显已开启：网络慢时输入也会立即显示，最终以服务器回显为准（点击关闭）'
            : '本地回显已关闭：输入需等待服务器回显（点击开启）'"
          @click="toggleLocalEcho"
        >本地回显</el-button>
        <el-button
          v-for="key in quickKeys"
          :key="key.label"
          text
          size="small"
          :disabled="status !== 'connected'"
          :title="key.title"
          @click="sendKey(key.seq)"
        >{{ key.label }}</el-button>
      </div>
      <div class="terminal-body" ref="terminalRef"></div>
    </div>
  </div>
</template>

<script setup>
import { ref, onMounted, onUnmounted, nextTick } from 'vue'
import { Terminal } from 'xterm'
import { FitAddon } from 'xterm-addon-fit'
import { Monitor, ArrowDown, ArrowUp } from '@element-plus/icons-vue'

import { get } from '../api'
import { EchoPredictor } from '../utils/echoPredictor'
import 'xterm/css/xterm.css'

// 触屏设备没有实体 Ctrl / Esc / 方向键，提供快捷按键（桌面端同样可用）
const quickKeys = [
  { label: 'Esc', title: 'Esc', seq: '\x1b' },
  { label: 'Tab', title: 'Tab', seq: '\t' },
  { label: 'Ctrl+C', title: '中断当前命令', seq: '\x03' },
  { label: 'Ctrl+D', title: '结束输入 / 退出 shell', seq: '\x04' },
  { label: '↑', title: '上一条历史命令', seq: '\x1b[A' },
  { label: '↓', title: '下一条历史命令', seq: '\x1b[B' },
  { label: '←', title: '光标左移', seq: '\x1b[D' },
  { label: '→', title: '光标右移', seq: '\x1b[C' },
  { label: '清屏', title: '清屏 (Ctrl+L)', seq: '\x0c' }
]

const terminalRef = ref(null)
const isCollapsed = ref(false)
// connecting | connected | reconnecting | ended
const status = ref('connecting')
let storedLocalEcho = '1'
try { storedLocalEcho = localStorage.getItem('terminal-local-echo') ?? '1' } catch {}
// 高延迟网络下先本地显示输入、再以服务器回显为准，避免每敲一个字符都等一个 RTT
const localEchoEnabled = ref(storedLocalEcho !== '0')
const predictor = new EchoPredictor()

let term = null
let fitAddon = null
let ws = null
let reconnectTimer = null
let resizeTimer = null
let resizeObserver = null
let connecting = false
let disposed = false
let hasConnectedOnce = false
let reconnectNoticeShown = false

async function getWsUrl() {
  const { ticket } = await get('/terminal/ticket')
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${protocol}//${window.location.host}/api/terminal?token=${encodeURIComponent(ticket)}`
}

function handleUserInput(data) {
  const sock = ws
  if (!data || !sock || sock.readyState !== WebSocket.OPEN) return
  // 仅在 shell 提示符处、纯可打印输入时做预测回显
  const predicted = predictor.predictInput(data, localEchoEnabled.value)
  if (predicted && term) {
    term.write(data)
  }
  try {
    sock.send(JSON.stringify({ type: 'input', data }))
  } catch {
    predictor.reset()
  }
}

function toggleLocalEcho() {
  localEchoEnabled.value = !localEchoEnabled.value
  try { localStorage.setItem('terminal-local-echo', localEchoEnabled.value ? '1' : '0') } catch {}
  if (term) term.focus()
}

function writeNotice(text, color = '33') {
  if (!term) return
  term.write(`\r\n\x1b[${color}m[${text}]\x1b[0m\r\n`)
}

function sendKey(seq) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return
  handleUserInput(seq)
  if (term) term.focus()
}

function sendResize() {
  if (!fitAddon) return
  try {
    if (!isCollapsed.value) fitAddon.fit()
    const dims = fitAddon.proposeDimensions()
    if (dims && dims.cols > 5 && dims.rows > 5 && ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'resize', cols: dims.cols, rows: dims.rows }))
    }
  } catch {}
}

function toggleCollapse() {
  isCollapsed.value = !isCollapsed.value
  if (!isCollapsed.value) {
    nextTick(() => sendResize())
  }
}

function onWindowResize() {
  if (resizeTimer) clearTimeout(resizeTimer)
  resizeTimer = setTimeout(() => sendResize(), 150)
}

function clearReconnectTimer() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }
}

function scheduleReconnect() {
  if (disposed || reconnectTimer) return
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    if (!disposed && status.value !== 'connected') connect()
  }, 3000)
}

// 主动结束会话（例如用户在 shell 中输入 exit），不自动重连，等用户手动点击“重连”
function endSession(socket) {
  if (ws === socket) ws = null
  predictor.reset()
  if (socket) {
    socket.onopen = null
    socket.onmessage = null
    socket.onclose = null
    socket.onerror = null
    try { socket.close() } catch {}
  }
  status.value = 'ended'
  writeNotice('终端会话已结束，点击顶部“重连”可新建会话。')
}

function reconnect() {
  if (disposed) return
  clearReconnectTimer()
  if (ws) {
    const old = ws
    ws = null
    old.onopen = null
    old.onmessage = null
    old.onclose = null
    old.onerror = null
    try { old.close() } catch {}
  }
  status.value = 'connecting'
  reconnectNoticeShown = false
  if (!connecting) connect()
}

async function connect() {
  if (disposed || connecting || (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING))) return
  connecting = true
  status.value = 'connecting'
  try {
    const url = await getWsUrl()
    // 取票据期间页面可能已卸载，此时不能再建立连接
    if (disposed) return
    const socket = new WebSocket(url)
    ws = socket
    socket.onopen = () => {
      if (ws !== socket) return
      predictor.reset()
      status.value = 'connected'
      if (hasConnectedOnce) {
        writeNotice('已重新连接并新建 shell 会话；原会话中的进程已随断开结束。')
      }
      hasConnectedOnce = true
      reconnectNoticeShown = false
      sendResize()
      if (term) term.focus()
    }
    socket.onmessage = (event) => {
      if (ws !== socket) return
      let msg
      try {
        msg = JSON.parse(event.data)
      } catch {
        if (term) term.write(event.data)
        return
      }
      if (msg && msg.type === 'output' && term) {
        // 过滤掉服务端对本地已预测字符的回显，以及提示符结束标记
        const { text } = predictor.consumeOutput(msg.data)
        if (text) term.write(text)
      } else if (msg && msg.type === 'exit') {
        endSession(socket)
      }
    }
    socket.onclose = (event) => {
      if (ws === socket) ws = null
      if (disposed) return
      predictor.reset()
      // 4001: 认证失败，1011: 服务端启动 pty 失败——重试也不会成功，改为手动重连
      if (event.code === 4001 || event.code === 1011) {
        status.value = 'ended'
        const reason = event.reason || (event.code === 4001 ? '认证失败' : '终端启动失败')
        writeNotice(`无法连接终端：${reason}`, '31')
        return
      }
      status.value = 'reconnecting'
      if (!reconnectNoticeShown) {
        reconnectNoticeShown = true
        writeNotice('连接已断开，3 秒后自动重连…')
      }
      scheduleReconnect()
    }
    socket.onerror = () => {
      // 浏览器在 error 之后一定会触发 close，统一在 onclose 中处理重连
    }
  } catch {
    if (disposed) return
    // 登录过期时 api 层会清掉 token 并跳转到登录页，此时不要再重连
    if (!localStorage.getItem('token')) {
      status.value = 'ended'
      writeNotice('登录已过期，请重新登录后再打开终端。', '31')
      return
    }
    status.value = 'reconnecting'
    if (!reconnectNoticeShown) {
      reconnectNoticeShown = true
      writeNotice('终端连接失败，3 秒后自动重试…')
    }
    scheduleReconnect()
  } finally {
    connecting = false
  }
}

function initTerminal() {
  if (!terminalRef.value || term) return

  term = new Terminal({
    cursorBlink: true,
    cursorStyle: 'bar',
    fontFamily: 'Consolas, Menlo, Monaco, "DejaVu Sans Mono", monospace',
    letterSpacing: 0,
    lineHeight: 1,
    fontSize: window.innerWidth < 768 ? 12 : 14,
    scrollback: 5000,
    theme: {
      background: '#1a1a2e',
      foreground: '#e0e0e0',
      cursor: '#409eff'
    }
  })

  fitAddon = new FitAddon()
  term.loadAddon(fitAddon)

  term.onData((data) => handleUserInput(data))

  // 关键：等字体加载完再打开终端，否则字符宽度会算错
  term.open(terminalRef.value)
  sendResize()
  connect()

  // 侧边栏折叠、移动端旋转等场景不一定触发 window.resize，直接观察容器尺寸
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(onWindowResize)
    resizeObserver.observe(terminalRef.value)
  }
}

onMounted(() => {
  window.addEventListener('resize', onWindowResize)
  // 等待所有字体加载完成后再初始化终端
  document.fonts.ready.then(() => {
    if (!disposed) initTerminal()
  })
})

onUnmounted(() => {
  disposed = true
  window.removeEventListener('resize', onWindowResize)
  if (resizeTimer) clearTimeout(resizeTimer)
  clearReconnectTimer()
  if (resizeObserver) {
    resizeObserver.disconnect()
    resizeObserver = null
  }
  if (ws) {
    ws.onopen = null
    ws.onmessage = null
    ws.onclose = null
    ws.onerror = null
    try { ws.close() } catch {}
    ws = null
  }
  predictor.reset()
  if (term) {
    term.dispose()
    term = null
  }
})
</script>

<style>
/* 防止外部 CSS 污染终端内部的字符间距 */
.terminal-body * {
  letter-spacing: normal !important;
  word-spacing: normal !important;
}
.xterm {
  padding: 0 !important;
}
.xterm-viewport {
  scrollbar-width: thin !important;
}
</style>

<style scoped>
.terminal-wrapper {
  border: 1px solid #e4e7ed;
  border-radius: 4px;
  overflow: hidden;
  background: #1a1a2e;
}
.terminal-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 8px 12px;
  background: #f5f7fa;
  border-bottom: 1px solid #e4e7ed;
  cursor: pointer;
  user-select: none;
}
.terminal-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 14px;
  font-weight: 600;
  color: #303133;
}
.terminal-controls {
  display: flex;
  align-items: center;
  gap: 8px;
}
.terminal-controls .el-button {
  margin-left: 0;
  padding: 4px 6px;
}
.terminal-content {
  display: flex;
  flex-direction: column;
}
.terminal-toolbar {
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 4px 8px;
  overflow-x: auto;
  background: #14142a;
  border-bottom: 1px solid #2b2b45;
  flex-shrink: 0;
}
.terminal-toolbar .el-button {
  margin-left: 0;
  padding: 4px 8px;
  color: #c0c4cc;
  font-family: Consolas, Menlo, Monaco, 'DejaVu Sans Mono', monospace;
  flex-shrink: 0;
}
.terminal-toolbar .el-button:hover:not(.is-disabled) {
  color: #409eff;
  background: rgba(64, 158, 255, 0.12);
}
.terminal-toolbar .el-button.is-disabled {
  color: #606266;
}
.terminal-toolbar .el-button.echo-on {
  color: #67c23a;
}
.terminal-body {
  height: 600px;
  position: relative;
  overflow: hidden;
}
@media (max-width: 768px) {
  .terminal-body {
    height: 400px;
  }
}
</style>
