import { describe, it, expect } from 'vitest'
import { EchoPredictor, PROMPT_READY_MARKER } from '../client/src/utils/echoPredictor.js'

function readyPredictor() {
  const predictor = new EchoPredictor()
  const { text } = predictor.consumeOutput('root@host:~# ' + PROMPT_READY_MARKER)
  expect(text).toBe('root@host:~# ')
  return predictor
}

describe('终端本地预测回显', () => {
  it('提示符标记出现后才允许预测，并过滤服务端的重复回显', () => {
    let predictor = new EchoPredictor()
    expect(predictor.predictInput('l', true)).toBe(false)

    predictor = readyPredictor()
    expect(predictor.predictInput('l', true)).toBe(true)
    expect(predictor.predictInput('s', true)).toBe(true)
    expect(predictor.consumeOutput('ls').text).toBe('')
    expect(predictor.pending).toBe('')
  })

  it('提示符标记被拆在多个输出块里也能识别，且不会被写入终端', () => {
    const predictor = new EchoPredictor()
    const head = PROMPT_READY_MARKER.slice(0, 5)
    expect(predictor.consumeOutput('prompt' + head).text).toBe('prompt')
    const rest = predictor.consumeOutput(PROMPT_READY_MARKER.slice(5) + 'after')
    expect(rest.text).toBe('after')
    expect(rest.promptReady).toBe(true)
    expect(predictor.atPrompt).toBe(true)
  })

  it('回车不做本地预测，但会继续过滤尚未到达的字符回显', () => {
    const predictor = readyPredictor()
    expect(predictor.predictInput('ls', true)).toBe(true)
    expect(predictor.predictInput('\r', true)).toBe(false)
    expect(predictor.atPrompt).toBe(false)
    // 服务端回显了先前预测的 ls，再输出 CRLF 和命令结果
    expect(predictor.consumeOutput('ls\r\nfile1').text).toBe('\r\nfile1')
    expect(predictor.predictInput('p', true)).toBe(false)
  })

  it('退格、方向键等编辑键之后停止预测，编辑操作仍会原样交给终端', () => {
    const predictor = readyPredictor()
    expect(predictor.predictInput('ab', true)).toBe(true)
    expect(predictor.predictInput('\x7f', true)).toBe(false)
    expect(predictor.predictInput('c', true)).toBe(false)
    expect(predictor.consumeOutput('ab\b\x1b[Kc').text).toBe('\b\x1b[Kc')
    expect(predictor.pending).toBe('')
  })

  it('字符回显被拆分到达时仍能逐字过滤', () => {
    const predictor = readyPredictor()
    expect(predictor.predictInput('abc', true)).toBe(true)
    expect(predictor.consumeOutput('a').text).toBe('')
    expect(predictor.consumeOutput('bc').text).toBe('')
    expect(predictor.consumeOutput('done').text).toBe('done')
  })

  it('控制字符不消耗待确认的预测字符', () => {
    const predictor = readyPredictor()
    expect(predictor.predictInput('ab', true)).toBe(true)
    expect(predictor.consumeOutput('\x07ab').text).toBe('\x07')
    expect(predictor.pending).toBe('')
  })

  it('服务端输出与预测不一致时放弃预测，后续完全以服务端显示为准', () => {
    const predictor = readyPredictor()
    expect(predictor.predictInput('ab', true)).toBe(true)
    expect(predictor.consumeOutput('xy').text).toBe('xy')
    expect(predictor.pending).toBe('')
    expect(predictor.predictInput('c', true)).toBe(false)
  })

  it('支持中文等多字节可打印输入', () => {
    const predictor = readyPredictor()
    expect(predictor.predictInput('你好', true)).toBe(true)
    expect(predictor.consumeOutput('你好').text).toBe('')
    expect(predictor.pending).toBe('')
  })

  it('粘贴内容里含换行等控制字符时不做预测，并等待下一个提示符', () => {
    const predictor = readyPredictor()
    expect(predictor.predictInput('ls\npwd', true)).toBe(false)
    expect(predictor.atPrompt).toBe(false)
    expect(predictor.predictInput('x', true)).toBe(false)
    // 下一个提示符标记到达后恢复
    predictor.consumeOutput('ls\npwd' + PROMPT_READY_MARKER)
    expect(predictor.atPrompt).toBe(true)
    expect(predictor.predictInput('x', true)).toBe(true)
  })

  it('关闭本地回显时不做预测，重新打开后在提示符处恢复', () => {
    const predictor = readyPredictor()
    expect(predictor.predictInput('ls', false)).toBe(false)
    expect(predictor.pending).toBe('')
    expect(predictor.predictInput('ls', true)).toBe(true)
  })
})
