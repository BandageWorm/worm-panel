// 高延迟/丢包网络下的终端输入预测（思路参考 Mosh 的本地回显）。
//
// 只有 bash 在提示符处（服务端在 PS1 末尾注入 OSC 133;B 标记）且用户只输入普通
// 可打印字符时才进行本地回显；服务端随后回显的相同字符会被过滤掉，避免重复显示。
// 一旦出现退格、方向键、Tab、Ctrl 组合等会改变行状态的输入，就停止预测，等下一次
// 提示符标记出现后再恢复。这样即使预测出错，也只影响当前这行，下一行自动恢复。

export const PROMPT_READY_MARKER = '\x1b]133;B\x07'

const MAX_PENDING_PREDICTION = 4096

// 可打印输入：不含 C0 控制字符和 DEL；中文等非 ASCII 字符也算可打印
export function isPrintableInput(data) {
  return typeof data === 'string' && data.length > 0 && !/[\x00-\x1f\x7f]/.test(data)
}

export class EchoPredictor {
  constructor() {
    this.reset()
  }

  reset() {
    this.atPrompt = false
    this.lineClean = false
    this.pending = ''
    this.carry = ''
  }

  // 由服务端输出中的 OSC 133;B 标记触发
  onPromptReady() {
    this.atPrompt = true
    this.lineClean = true
  }

  // 处理用户输入。返回 true 表示调用方需要把 data 立即写到本地终端做预测回显。
  // 无论返回值如何，调用方仍必须把 data 发送给服务端。
  predictInput(data, enabled) {
    if (!data) return false
    if (!isPrintableInput(data)) {
      this.lineClean = false
      if (data.includes('\r') || data.includes('\n')) this.atPrompt = false
      return false
    }
    if (enabled && this.atPrompt && this.lineClean) {
      if (this.pending.length + data.length > MAX_PENDING_PREDICTION) {
        // 内容过大（例如大段粘贴）时不预测，并停止本行的预测，避免后续输入乱序
        this.lineClean = false
        return false
      }
      this.pending += data
      return true
    }
    return false
  }

  // 处理服务端原始输出，返回 { text, promptReady }：
  // text 是过滤掉预测字符与提示符标记之后应写入 xterm 的内容。
  consumeOutput(chunk) {
    if (!chunk) return { text: '', promptReady: false }
    let text = this.carry + chunk
    this.carry = ''
    let output = ''
    let promptReady = false

    while (text) {
      const idx = text.indexOf(PROMPT_READY_MARKER)
      if (idx === -1) {
        // 标记可能被拆在多个 WebSocket 帧里，尾部若恰好是标记前缀就先留到下一帧
        let keep = 0
        const max = Math.min(PROMPT_READY_MARKER.length - 1, text.length)
        for (let k = max; k > 0; k--) {
          if (text.endsWith(PROMPT_READY_MARKER.slice(0, k))) {
            keep = k
            break
          }
        }
        if (keep) {
          this.carry = text.slice(-keep)
          text = text.slice(0, -keep)
        }
        output += this._filterEcho(text)
        break
      }

      output += this._filterEcho(text.slice(0, idx))
      text = text.slice(idx + PROMPT_READY_MARKER.length)
      this.onPromptReady()
      promptReady = true
    }

    return { text: output, promptReady }
  }

  _filterEcho(text) {
    if (!text) return ''
    if (!this.pending) return text

    let output = ''
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]
      const code = text.charCodeAt(i)
      // 控制字符（含 ESC 序列、回车换行、退格等）原样交给终端；它们通常是对已预测字符
      // 的编辑操作，执行后本地显示会与服务端状态对齐
      if (code < 0x20 || code === 0x7f) {
        output += ch
        continue
      }
      if (this.pending && ch === this.pending[0]) {
        this.pending = this.pending.slice(1)
        continue
      }
      // 服务端输出与预测不一致：放弃剩余预测，后续完全以服务端输出为准
      this.pending = ''
      this.lineClean = false
      output += text.slice(i)
      break
    }
    return output
  }
}
