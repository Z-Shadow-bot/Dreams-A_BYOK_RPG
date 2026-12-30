import { CapacitorHttp } from '@capacitor/core'
import { getApiKey } from './secure'
import { startKeepAlive, stopKeepAlive } from '@/utils/keepalive'
import type { APIConfig, ChatMessage } from '@/types'

// 归一化 OpenAI 兼容接口地址
export function normalizeBaseUrl(baseUrl: string): string {
  let url = baseUrl.trim().replace(/\/+$/, '')
  if (/\/chat\/completions$/i.test(url)) return url
  if (/\/v\d+$/i.test(url)) return `${url}/chat/completions`
  return `${url}/v1/chat/completions`
}

// AI 调用错误：message 为面向用户的中文提示，detail 为开发者诊断信息（开发者模式才展示）
export class AIError extends Error {
  detail?: string
  truncated?: boolean // 是否为输出被截断（可触发自动降级重试）
  status?: number // HTTP 状态码（用于区分 4xx 配置错误，避免流式回退重复计费）
  constructor(message: string, detail?: string, truncated?: boolean, status?: number) {
    super(message)
    this.name = 'AIError'
    this.detail = detail
    this.truncated = truncated
    this.status = status
  }
}

// 把常见 HTTP 状态码翻译成小白可懂的中文
export function httpErrorHint(status: number): string {
  switch (status) {
    case 400:
      return '请求参数有误，请检查「我的」页面填写的模型名称与 API 地址'
    case 401:
      return 'API Key 无效或已过期，请前往「我的」页面重新填写并保存'
    case 402:
      return '账户余额不足，请充值后重试'
    case 403:
      return '没有访问权限，请检查 API Key 与 API 地址是否正确'
    case 404:
      return 'API 地址或模型名称有误，请前往「我的」页面核对配置'
    case 408:
      return '服务响应超时，请稍后重试或延长「最大等待时间」'
    case 429:
      return '请求过于频繁或额度受限，请稍等片刻再试'
    default:
      if (status >= 500) return 'AI 服务暂时繁忙或出错，请稍后重试'
      return '请求未成功，请检查配置后重试'
  }
}

// 将任意异常转为展示文案；showDetail 为真（开发者模式）时附加技术详情
export function errorMessage(e: unknown, showDetail = false): string {
  const err = e instanceof Error ? e : new Error(String(e))
  if (showDetail && e instanceof AIError && e.detail) {
    return `${err.message}\n\n【技术详情】${e.detail}`
  }
  return err.message
}

// 只转义 JSON 字符串值内部的裸控制字符，保留字符串外部的合法空白（换行/制表符等）
function fixBareControlInStrings(json: string): string {
  let result = ''
  let inString = false
  let escape = false
  for (let i = 0; i < json.length; i++) {
    const ch = json[i]
    if (inString) {
      if (escape) {
        escape = false
        result += ch
      } else if (ch === '\\') {
        escape = true
        result += ch
      } else if (ch === '"') {
        inString = false
        result += ch
      } else if (ch >= '\x00' && ch <= '\x1f') {
        switch (ch) {
          case '\n': result += '\\n'; break
          case '\r': result += '\\r'; break
          case '\t': result += '\\t'; break
          default: result += '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0')
        }
      } else {
        result += ch
      }
    } else {
      if (ch === '"') inString = true
      result += ch
    }
  }
  return result
}

// 去除 JSON 中字符串外的注释（// 与 /* */）并修复尾逗号；按引号状态扫描，不误伤字符串内的内容
function repairJsonText(json: string): string {
  let s = json.replace(/,(\s*[}\]])/g, '$1')
  let out = ''
  let inString = false
  let escape = false
  const n = s.length
  for (let i = 0; i < n; i++) {
    const ch = s[i]
    if (inString) {
      out += ch
      if (escape) escape = false
      else if (ch === '\\') escape = true
      else if (ch === '"') inString = false
    } else if (ch === '"') {
      inString = true
      out += ch
    } else if (ch === '/' && s[i + 1] === '/') {
      while (i < n && s[i] !== '\n' && s[i] !== '\r') i++
      out += '\n'
    } else if (ch === '/' && s[i + 1] === '*') {
      const end = s.indexOf('*/', i + 2)
      i = end === -1 ? n : end + 1
      out += ' '
    } else {
      out += ch
    }
  }
  return out
}

// 从 AI 返回文本中提取 JSON 对象（容错处理 ```json 代码块 / 前后杂文 / 裸控制字符 / 注释 / 尾逗号）
export function extractJson(text: string): unknown {
  const trimmed = text.trim()
  // 去掉 markdown 代码块包裹
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const body = fenced ? fenced[1] : trimmed
  // 直接尝试解析
  try {
    return JSON.parse(body)
  } catch {
    // 用平衡括号匹配提取第一个完整 JSON 对象
    const start = body.indexOf('{')
    if (start === -1) {
      throw new AIError(
        'AI 返回的内容不是有效的结果，请重试一次；若反复出现，请尝试更换模型',
        `内容前 200 字符：${body.slice(0, 200)}`,
      )
    }
    let depth = 0
    let inString = false
    let escape = false
    for (let i = start; i < body.length; i++) {
      const ch = body[i]
      if (inString) {
        if (escape) escape = false
        else if (ch === '\\') escape = true
        else if (ch === '"') inString = false
      } else {
        if (ch === '"') inString = true
        else if (ch === '{') depth++
        else if (ch === '}') {
          depth--
          if (depth === 0) {
            const slice = body.slice(start, i + 1)
            try {
              return JSON.parse(slice)
            } catch {
              // 尝试修复 JSON 字符串值里的裸控制字符（换行/制表符等未转义情况）
              // 只转义字符串内部的裸控制字符，保留字符串外部的合法空白
              const fixed = fixBareControlInStrings(slice)
              try {
                return JSON.parse(fixed)
              } catch {
                // 再尝试去除注释、修复尾逗号
                const repaired = repairJsonText(fixed)
                try {
                  return JSON.parse(repaired)
                } catch (e2) {
                  throw new AIError(
                    'AI 返回的 JSON 格式有误，请重试一次；若反复出现，请尝试更换模型',
                    `解析错误：${e2 instanceof Error ? e2.message : String(e2)}\n内容前 200 字符：${fixed.slice(0, 200)}`,
                  )
                }
              }
            }
          }
        }
      }
    }
    throw new AIError(
      'AI 的输出被截断了，请重试，或更换上下文更长的模型',
      `内容前 200 字符：${body.slice(0, 200)}`,
      true,
    )
  }
}

// 根据「深度思考」开关与模型名称，为请求追加各服务商的思考/推理参数。
// 关闭时：对默认开启思考的服务商显式关闭，避免 content 为空或响应变慢；
// OpenAI o/GPT-5 系列跨版本没有统一的关闭参数，保持服务端默认（不追加 reasoning_effort）。
// 开启时：按模型关键词匹配，追加对应服务商的思考模式参数。
function applyThinking(payload: Record<string, unknown>, model: string, deepThink: boolean): void {
  const m = model.toLowerCase()
  if (!deepThink) {
    if (/deepseek|glm/i.test(m)) payload.thinking = { type: 'disabled' }
    else if (/qwen/i.test(m)) payload.enable_thinking = false
    else if (/gemini/i.test(m)) payload.reasoning_effort = 'none'
    return
  }
  let applied = false
  if (/deepseek/i.test(m)) {
    // DeepSeek：reasoner / 支持思考的模型
    payload.thinking = { type: 'enabled' }
    applied = true
  } else if (/qwen/i.test(m)) {
    // 通义千问 Qwen3 系列：enable_thinking
    payload.enable_thinking = true
    applied = true
  } else if (/glm/i.test(m)) {
    // 智谱 GLM-4.5+：thinking
    payload.thinking = { type: 'enabled' }
    applied = true
  } else if (/gemini/i.test(m)) {
    // Google Gemini（OpenAI 兼容层）：reasoning_effort 控制思考深度
    payload.reasoning_effort = 'high'
    applied = true
  } else if (/gpt|openai|o1|o3|o4|o5/i.test(m)) {
    // OpenAI 推理模型（o 系列 / GPT-5）：reasoning_effort
    payload.reasoning_effort = 'medium'
    applied = true
  }
  if (!applied) return
  // 思考模型多数不支持强制结构化输出：去掉 response_format，避免 400（由 extractJson 容错解析）
  delete payload.response_format
  // OpenAI 推理模型 / GLM / Gemini 的思考模式通常不接受 temperature：一并去掉
  if (/gpt|openai|o1|o3|o4|o5|glm|gemini/i.test(m)) {
    delete payload.temperature
  }
}

// 组装一次 AI 请求的 url / headers / payload；普通请求与流式请求共用，
// 保证两者在 Key、思考参数、联网引导上行为一致。
export interface AiRequestSpec {
  url: string
  headers: Record<string, string>
  payload: Record<string, unknown>
  connectTimeout: number
  readTimeout: number
  waitSeconds: number
}

export async function buildAiRequest(
  messages: ChatMessage[],
  config: APIConfig,
  opts: { search?: boolean; stream?: boolean } = {},
): Promise<AiRequestSpec> {
  const key = await getApiKey()
  if (!key) throw new AIError('尚未配置 API Key，请前往「我的」页面填写并保存')

  const url = normalizeBaseUrl(config.baseUrl)
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${key}`,
    ...config.extraHeaders,
  }

  const payload: Record<string, unknown> = {
    model: config.model,
    messages,
    temperature: config.temperature,
    stream: opts.stream === true,
    response_format: { type: 'json_object' },
  }
  // 流式输出时去掉结构化输出约束：部分服务商不允许 stream 与 response_format 同时使用，
  // 提示词本身已要求纯 JSON，extractJson 也有容错解析。
  if (opts.stream) delete payload.response_format
  applyThinking(payload, config.model, !!config.deepThink)

  // 联网搜索引导：仅由「一次性创作」类请求（生成世界 / 完善设定 / 写世界书 / 设计事件）传入，
  // 在首条消息前插入联网检索指引，让支持服务端联网的模型先检索补充再创作。日常推进不启用。
  if (opts.search) {
    const guide: ChatMessage = {
      role: 'system',
      content:
        '【联网检索】请在创作前先回顾并尽量检索与主题相关的现实资料（历史、文化、地理、物种、名物、风格等），' +
        '以丰富设定细节、增强可信度；若你运行在支持服务端联网检索的环境，请先执行检索。仍未拿到结果或环境不支持联网时，' +
        '依据你已知的知识尽力补充，并确保内容自洽。',
    }
    payload.messages = [guide, ...messages]
    console.log('[ai] 已启用联网搜索引导（一次性创作请求）')
  }

  // 最大等待时间由用户在「我的」页面设置，默认 180 秒
  const waitSeconds = config.maxWaitTime && config.maxWaitTime > 0 ? config.maxWaitTime : 180
  return {
    url,
    headers,
    payload,
    connectTimeout: 30_000,
    readTimeout: Math.round(waitSeconds * 1000),
    waitSeconds,
  }
}

// 核心调用：组装请求 → CapacitorHttp 原生直连 → 返回 AI 文本
export async function chat(
  messages: ChatMessage[],
  config: APIConfig,
  opts: { search?: boolean } = {},
): Promise<string> {
  const { url, headers, payload, connectTimeout, readTimeout } = await buildAiRequest(messages, config, opts)
  const startedAt = Date.now()
  console.log(`[ai] chat开始: model=${config.model} url=${url} msgs=${messages.length} readTimeout=${readTimeout}ms`)
  // 请求期间启动前台服务保活：避免 App 挂后台时进程被系统冻结导致网络连接中断
  await startKeepAlive()
  try {
    // 监听前后台切换：Android 在 App 挂后台时可能暂停 WebView 并中断进行中的网络请求，
    // 回到前台后请求会以"连接被中止"类错误失败。此时应自动重试一次，而非让用户手动重试。
    let wentBackground = false
    const onVisibility = () => {
      if (document.hidden) wentBackground = true
    }
    document.addEventListener('visibilitychange', onVisibility)
    let response!: Awaited<ReturnType<typeof CapacitorHttp.post>>
    const doPost = () => CapacitorHttp.post({
      url,
      headers,
      data: JSON.stringify(payload),
      responseType: 'json',
      connectTimeout,
      readTimeout,
    })
    try {
      response = await doPost()
    } catch (e) {
      const elapsed = Math.round((Date.now() - startedAt) / 1000)
      const raw = e instanceof Error ? e.message : String(e)
      console.error(`[ai] chat异常: elapsed=${elapsed}s raw=${raw}`)
      if (wentBackground && !document.hidden) {
        // 请求期间进入过后台，且现已回到前台：判定为系统中断连接，自动重试
        console.log(`[ai] 请求期间应用进入后台导致连接中断，页面已恢复，自动重试 raw=${raw}`)
        try {
          response = await doPost()
          console.log(`[ai] 后台中断后重试成功: elapsed=${Math.round((Date.now() - startedAt) / 1000)}s`)
        } catch (e2) {
          const raw2 = e2 instanceof Error ? e2.message : String(e2)
          console.error(`[ai] 重试也失败: raw=${raw2}`)
          if (/timeout|timed\s*out|socket.?timeout/i.test(raw2)) {
            throw new AIError(
              `AI 响应超时（已等待 ${Math.round((Date.now() - startedAt) / 1000)} 秒）：设定较长或服务繁忙，请稍后重试，或延长「最大等待时间」`,
              `readTimeout=${readTimeout}ms`,
            )
          }
          throw new AIError('网络连接失败，请检查网络和 API 地址是否正确后重试', raw2)
        }
      } else if (/timeout|timed\s*out|socket.?timeout/i.test(raw)) {
        throw new AIError(
          `AI 响应超时（已等待 ${elapsed} 秒）：设定较长或服务繁忙，请稍后重试，或延长「最大等待时间」`,
          `readTimeout=${readTimeout}ms`,
        )
      } else {
        throw new AIError('网络连接失败，请检查网络和 API 地址是否正确后重试', raw)
      }
    } finally {
      document.removeEventListener('visibilitychange', onVisibility)
    }

    if (response.status < 200 || response.status >= 300) {
      let errBody = ''
      try {
        errBody = JSON.stringify(response.data)
      } catch {
        errBody = String(response.data)
      }
      if (errBody.length > 500) errBody = errBody.slice(0, 500) + '…'
      throw new AIError(httpErrorHint(response.status), `HTTP ${response.status}：${errBody}`, false, response.status)
    }

    const data = response.data as {
      choices?: Array<{
        message?: { content?: string }
        finish_reason?: string
      }>
      error?: { message?: string }
    }
    if (data.error) {
      throw new AIError(
        'AI 服务返回错误，请检查配置或稍后重试',
        `data.error：${JSON.stringify(data.error)}`,
      )
    }
    const choice = data?.choices?.[0]
    const msg = choice?.message
    const content = msg?.content?.trim()
    // 先判截断：思考型/异常模型可能在 finish_reason=length 时返回空 content，
    // 若先判空内容会丢失 truncated 标记，导致拆分恢复流程不会触发
    if (choice?.finish_reason === 'length') {
      throw new AIError(
        'AI 的输出超出了模型自身上限而被截断，即将自动重试',
        'finish_reason=length',
        true,
      )
    }
    if (!content) {
      throw new AIError(
        'AI 没有返回内容，可能是被内容安全策略拦截或模型异常，请稍后重试或更换模型',
        `choices 为空或 content 为空（finish_reason=${choice?.finish_reason ?? '无'}）`,
      )
    }
    console.log(`[ai] chat完成: elapsed=${Math.round((Date.now() - startedAt) / 1000)}s len=${content.length}`)
    return content
  } finally {
    await stopKeepAlive()
  }
}