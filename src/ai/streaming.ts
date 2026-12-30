import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import { AIError, buildAiRequest, chat, httpErrorHint } from './client'
import { startKeepAlive, stopKeepAlive } from '@/utils/keepalive'
import { useSettingsStore } from '@/stores/settings'
import type { APIConfig, ChatMessage } from '@/types'

// ===== Android 原生 SSE 通道 =====
// CapacitorHttp 会等整个响应到齐才返回，无法逐字显示；原生插件按行读 text/event-stream。
interface SseEvent {
  id: number
  data?: string
  status?: number
  message?: string
}

interface SseStreamPlugin {
  open(options: {
    url: string
    headers: Record<string, string>
    body: string
    connectTimeout: number
    readTimeout: number
  }): Promise<{ id: number }>
  cancel(options: { id: number }): Promise<unknown>
  addListener(eventName: string, listenerFunc: (event: SseEvent) => void): Promise<PluginListenerHandle>
}

const SseStream = registerPlugin<SseStreamPlugin>('SseStream')

interface SseHandlers {
  onData: (data: string) => void
  onDone: () => void
  onError: (e: AIError) => void
}

// 用原生插件跑一次 SSE 请求，resolve 表示流正常结束
async function nativeSse(spec: Awaited<ReturnType<typeof buildAiRequest>>, handlers: SseHandlers): Promise<void> {
  const handles: PluginListenerHandle[] = []
  const buffered: SseEvent[] = []
  const bufferedDone: number[] = []
  let activeId = -1
  let settled = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let resolvePromise: (() => void) | null = null
  let rejectPromise: ((e: AIError) => void) | null = null
  const cleanup = async () => {
    for (const h of handles) {
      try { await h.remove() } catch { /* ignore */ }
    }
  }
  const finish = (err?: AIError) => {
    if (settled) return
    settled = true
    if (timer) clearTimeout(timer)
    // 主动取消原生侧连接：超时/错误/结束时让后台线程立即断开，避免继续烧 token
    if (activeId >= 0) void SseStream.cancel({ id: activeId }).catch(() => {})
    void cleanup()
    if (err) rejectPromise?.(err)
    else resolvePromise?.()
  }
  const dispatch = (e: SseEvent) => {
    if (activeId < 0) {
      buffered.push(e)
      return
    }
    if (e.id !== activeId) return
    if (e.data !== undefined) handlers.onData(e.data)
    else if (e.status !== undefined) finish(new AIError(httpErrorHint(e.status), `HTTP ${e.status}：${e.message ?? ''}`, false, e.status))
    else finish(new AIError('流式连接失败，请检查网络或改用非流式生成', e.message))
  }
  return new Promise<void>((resolve, reject) => {
    resolvePromise = resolve
    rejectPromise = reject
    void (async () => {
      try {
        handles.push(await SseStream.addListener('chunk', dispatch))
        handles.push(await SseStream.addListener('done', (e) => {
          if (activeId < 0) bufferedDone.push(e.id)
          else if (e.id === activeId) finish()
        }))
        handles.push(await SseStream.addListener('error', dispatch))
        timer = setTimeout(() => finish(new AIError('流式响应超时，请稍后重试或关闭「流式生成」')), spec.readTimeout + 5000)
        const opened = await SseStream.open({
          url: spec.url,
          headers: spec.headers,
          body: JSON.stringify(spec.payload),
          connectTimeout: spec.connectTimeout,
          readTimeout: spec.readTimeout,
        })
        activeId = opened.id
        buffered.splice(0).forEach(dispatch)
        if (bufferedDone.includes(activeId)) finish()
      } catch (e) {
        finish(new AIError('无法启动流式请求，请关闭「流式生成」后重试', e instanceof Error ? e.message : String(e)))
      }
    })()
  })
}

// ===== Web / PWA SSE 通道 =====
async function webSse(spec: Awaited<ReturnType<typeof buildAiRequest>>, handlers: SseHandlers): Promise<void> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), spec.readTimeout)
  try {
    const res = await fetch(spec.url, {
      method: 'POST',
      headers: { ...spec.headers, Accept: 'text/event-stream' },
      body: JSON.stringify(spec.payload),
      signal: controller.signal,
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new AIError(httpErrorHint(res.status), `HTTP ${res.status}：${text.slice(0, 500)}`, false, res.status)
    }
    if (!res.body) throw new AIError('当前环境不支持流式读取，请关闭「流式生成」后重试')
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    const handleLine = (raw: string) => {
      const line = raw.replace(/\r$/, '')
      if (!line || line.startsWith(':')) return
      if (!line.startsWith('data:')) return
      handlers.onData(line.slice(5).trim())
    }
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let idx = buffer.indexOf('\n')
      while (idx >= 0) {
        handleLine(buffer.slice(0, idx))
        buffer = buffer.slice(idx + 1)
        idx = buffer.indexOf('\n')
      }
    }
    if (buffer.trim()) handleLine(buffer)
    handlers.onDone()
  } catch (e) {
    if (e instanceof AIError) throw e
    const msg = e instanceof Error ? e.message : String(e)
    throw new AIError('流式连接失败，请检查网络或关闭「流式生成」后重试', msg)
  } finally {
    clearTimeout(timer)
  }
}

// 解析一条 SSE data：只取 delta.content，reasoning_content / 思考过程一律忽略
function parseSseData(data: string): { content: string; finishReason?: string } {
  if (!data || data === '[DONE]') return { content: '' }
  if (!data.trimStart().startsWith('{')) return { content: '' }
  let obj: any
  try {
    obj = JSON.parse(data)
  } catch {
    return { content: '' }
  }
  if (obj?.error) {
    const msg = typeof obj.error.message === 'string' ? obj.error.message : JSON.stringify(obj.error)
    throw new AIError('AI 服务返回错误，请检查配置或稍后重试', String(msg).slice(0, 500))
  }
  const choice = Array.isArray(obj?.choices) ? obj.choices[0] : undefined
  const delta = choice?.delta?.content ?? choice?.message?.content ?? ''
  return {
    content: typeof delta === 'string' ? delta : '',
    finishReason: typeof choice?.finish_reason === 'string' ? choice.finish_reason : undefined,
  }
}

// 流式调用：onChunk 收到的是"到目前为止拼接出的完整文本"，'' 表示重新开始（需要清空界面）
export async function chatStream(
  messages: ChatMessage[],
  config: APIConfig,
  opts: { search?: boolean } = {},
  onChunk: (fullText: string) => void,
): Promise<string> {
  const spec = await buildAiRequest(messages, config, { ...opts, stream: true })
  const startedAt = Date.now()
  console.log(`[ai] chatStream开始: model=${config.model} url=${spec.url}`)
  await startKeepAlive()
  let wentBackground = false
  const onVisibility = () => {
    if (document.hidden) wentBackground = true
  }
  document.addEventListener('visibilitychange', onVisibility)
  try {
    let lastError: unknown
    for (let attempt = 0; attempt < 2; attempt++) {
      let full = ''
      let finishReason: string | undefined
      onChunk('')
      try {
        const consume = (data: string) => {
          const parsed = parseSseData(data)
          // finish_reason 常与空 delta 同包到达，必须先记录再判内容，否则截断检测失效
          if (parsed.finishReason) finishReason = parsed.finishReason
          if (!parsed.content) return
          full += parsed.content
          onChunk(full)
        }
        const handlers: SseHandlers = {
          onData: consume,
          onDone: () => {},
          onError: () => {},
        }
        if (Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('SseStream')) {
          await nativeSse(spec, handlers)
        } else {
          await webSse(spec, handlers)
        }
        if (finishReason === 'length') {
          throw new AIError(
            'AI 的输出超出了模型自身上限而被截断，即将自动重试',
            'finish_reason=length',
            true,
          )
        }
        if (!full.trim()) {
          throw new AIError(
            'AI 没有返回内容，可能是被内容安全策略拦截或模型异常，请稍后重试或更换模型',
            'stream content 为空',
          )
        }
        console.log(`[ai] chatStream完成: elapsed=${Math.round((Date.now() - startedAt) / 1000)}s len=${full.length}`)
        return full
      } catch (e) {
        lastError = e
        const raw = e instanceof Error ? e.message : String(e)
        const abortLike = /abort|cancel|timeout|timed\s*out|network|连接|网络|interrupted/i.test(raw)
        if (attempt === 0 && wentBackground && !document.hidden && abortLike) {
          console.log('[ai] 流式请求被后台中断，回到前台后自动重试一次')
          continue
        }
        throw e
      }
    }
    throw lastError
  } finally {
    document.removeEventListener('visibilitychange', onVisibility)
    await stopKeepAlive()
  }
}

// 增量提取 JSON 中某个字符串字段的已生成部分。
// 只拼接目标字段的值（如 narration / speech），绝不把 JSON 的键、其它字段或思考过程吐给界面。
export function createJsonFieldReader(field: string): (fullText: string) => string {
  const key = `"${field}"`
  let phase: 'search' | 'afterKey' | 'beforeValue' | 'value' | 'done' = 'search'
  let pos = 0
  // 查找阶段维护引号状态：只在 JSON 字符串之外匹配目标键，避免正文里出现 `"field"` 字样时被误读
  let scanPos = 0
  let scanInString = false
  let scanEscape = false
  const backToSearch = (from: number) => {
    phase = 'search'
    pos = from
    scanPos = from
    scanInString = false
    scanEscape = false
  }
  let out = ''
  let escape = false
  let unicode: { digits: string; need: number } | null = null
  return (fullText: string) => {
    if (phase === 'done') return out
    if (phase === 'search') {
      let found = -1
      for (let i = scanPos; i < fullText.length; i++) {
        const ch = fullText[i]
        if (scanInString) {
          if (scanEscape) scanEscape = false
          else if (ch === '\\') scanEscape = true
          else if (ch === '"') scanInString = false
        } else if (fullText.startsWith(key, i)) {
          found = i
          break
        } else if (ch === '"') {
          scanInString = true
        }
      }
      if (found < 0) {
        scanPos = fullText.length
        return out
      }
      pos = found + key.length
      scanPos = pos
      scanInString = false
      scanEscape = false
      phase = 'afterKey'
    }
    if (phase === 'afterKey') {
      // 键与冒号/引号可能跨分块到达：字符还没到齐时保留 pos，下一块继续判断
      while (pos < fullText.length && /\s/.test(fullText[pos])) pos++
      if (pos >= fullText.length) return out
      if (fullText[pos] !== ':') {
        backToSearch(pos + 1)
        return out
      }
      pos++
      phase = 'beforeValue'
    }
    if (phase === 'beforeValue') {
      while (pos < fullText.length && /\s/.test(fullText[pos])) pos++
      if (pos >= fullText.length) return out
      if (fullText[pos] !== '"') {
        backToSearch(pos + 1)
        return out
      }
      pos++
      phase = 'value'
    }
    while (pos < fullText.length && phase === 'value') {
      const ch = fullText[pos++]
      if (unicode) {
        unicode.digits += ch
        if (unicode.digits.length >= unicode.need) {
          const code = parseInt(unicode.digits.slice(0, unicode.need), 16)
          out += Number.isFinite(code) ? String.fromCharCode(code) : ''
          unicode = null
          escape = false
        }
        continue
      }
      if (escape) {
        escape = false
        switch (ch) {
          case 'n': out += '\n'; break
          case 'r': out += '\r'; break
          case 't': out += '\t'; break
          case 'b': out += '\b'; break
          case 'f': out += '\f'; break
          case 'u': unicode = { digits: '', need: 4 }; break
          default: out += ch
        }
        continue
      }
      if (ch === '\\') {
        escape = true
      } else if (ch === '"') {
        phase = 'done'
      } else {
        out += ch
      }
    }
    return out
  }
}

// 一次"应当显示在冒险页"的 JSON 请求：开启流式时逐段回调，否则静默。
// delta 为空串表示清空当前流式文本（重试/截断回退时由业务层处理）。
export async function requestJsonWithStream(
  messages: ChatMessage[],
  config: APIConfig,
  field: string,
  onDelta?: (delta: string) => void,
  opts: { search?: boolean } = {},
): Promise<string> {
  if (!onDelta || !useSettingsStore().streamGeneration) return chat(messages, config, opts)
  let reader = createJsonFieldReader(field)
  let emitted = ''
  const consume = (full: string) => {
    if (full === '') {
      reader = createJsonFieldReader(field)
      emitted = ''
      onDelta('')
      return
    }
    const value = reader(full)
    if (value.length > emitted.length) {
      const delta = value.slice(emitted.length)
      emitted = value
      onDelta(delta)
    }
  }
  try {
    return await chatStream(messages, config, opts, consume)
  } catch (e) {
    // 截断由业务层的 split 恢复流程接管，不能在这里重发请求
    if (e instanceof AIError && e.truncated) throw e
    // 4xx 是 Key/模型/参数配置错误，回退普通请求只会重复计费且结果相同，直接抛出
    if (e instanceof AIError && e.status !== undefined && e.status >= 400 && e.status < 500) throw e
    // 流式通道不可用（服务商不支持 SSE / 网络异常）时退回普通请求，保证剧情正常推进
    console.warn('[ai] 流式请求失败，退回普通请求', e)
    const text = await chat(messages, config, opts)
    const value = createJsonFieldReader(field)(text)
    if (value.length > emitted.length) onDelta(value.slice(emitted.length))
    return text
  }
}
