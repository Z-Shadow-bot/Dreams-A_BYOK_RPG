import { defineStore } from 'pinia'
import {
  getState,
  putState,
  listPages,
  countPages,
  getPagesRange,
  putPage,
  deletePagesFrom,
  replacePages,
  deleteState,
  listSavePoints,
  putSavePoint,
  deleteSavePoint,
  listMaSnapshots,
  countMessages,
  listMessages,
} from '@/db'
import {
  generateAction,
  generateCharacter,
  normalizeSave,
  applySavePatch,
  ensureOptions,
  compressLoreEntry,
} from '@/ai/service'
import { loreEntryDisplayText, mergeLoreUpdates } from '@/utils/lore'
import { parseSpecialCommands, addBanned, tickBanned, bannedPrompt, purgeInstruction, onceInstruction } from '@/utils/commands'
import { compressDualEntries } from '@/ai/loreCompress'
import { errorMessage } from '@/ai/client'
import { createId } from '@/types'
import type { SaveData, StoryPage, SavePoint, WorldState, World, PanelField, LoreEntry, PresetCharacter, MaState, AgentState, StoryMessage, MaMessageSnapshot, BannedEvent } from '@/types'
import { useSettingsStore } from './settings'
import { useWorldStore, normalizeImportedLorebook } from './world'
import { useMaStore } from './multiagent'

// 冒险页内存窗口大小：只保留当前查看位置附近的若干页，其余按需从 IndexedDB 懒加载
const PAGE_WINDOW = 60

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T
}

// ===== 后台中断检测：用 localStorage 持久化进行中的请求，重启后可检测并提示重试 =====
const PENDING_KEY = 'dreams_pending_request'

interface PendingRequest {
  worldId: string
  mode: 'start' | 'action' | 'ma'
  input: string
  opts?: { summarize?: boolean; expand?: boolean }
  hiddenPreset?: string
  startedAt: number
  messageCount?: number // 多智能体：发请求时的消息条数，用于判断请求是否实际完成
}

function savePendingRequest(req: PendingRequest): void {
  try { localStorage.setItem(PENDING_KEY, JSON.stringify(req)); console.log(`[pending] save: worldId=${req.worldId} mode=${req.mode} input="${req.input.slice(0, 30)}"`) } catch { /* ignore */ }
}

function loadPendingRequest(): PendingRequest | null {
  try {
    const s = localStorage.getItem(PENDING_KEY)
    if (!s) return null
    const req = JSON.parse(s) as PendingRequest
    console.log(`[pending] load: worldId=${req.worldId} mode=${req.mode} startedAt=${req.startedAt}`)
    return req
  } catch { return null }
}

function clearPendingRequest(): void {
  try { localStorage.removeItem(PENDING_KEY); console.log('[pending] clear') } catch { /* ignore */ }
}

// 归一化的比对键：去空格并统一大小写，用于 title/aliases 匹配
function loreKey(s: string | undefined): string {
  return (s ?? '').trim().toLowerCase()
}

// 用世界书的 title/aliases 校正存档中的 active 名称：
// 条目改名后，存档 activeLocations/activeCharacters 可能仍以旧称呼（现已成为该条目的别名）出现，
// 这里将其替换为条目的当前标题，避免状态页按 title 匹配/排序失效。
function syncActiveNamesWithLorebook(save: SaveData | null, lorebook: LoreEntry[] | null | undefined): void {
  if (!save || !Array.isArray(lorebook)) return
  const titleKeys = new Set<string>()
  for (const e of lorebook) {
    const t = (e.title ?? '').trim()
    if (t) titleKeys.add(loreKey(t))
  }
  const aliasToTitle = new Map<string, string>()
  for (const e of lorebook) {
    const t = (e.title ?? '').trim()
    if (!t) continue
    const tKey = loreKey(t)
    for (const a of e.aliases ?? []) {
      const aKey = loreKey(a)
      // 跳过空值、与标题同名的别名，以及本身已是其它条目正式标题的别名
      if (!aKey || aKey === tKey || titleKeys.has(aKey)) continue
      aliasToTitle.set(aKey, t)
    }
  }
  if (aliasToTitle.size === 0) return
  const fix = (arr?: string[]) => {
    if (!Array.isArray(arr)) return
    for (let i = 0; i < arr.length; i++) {
      const cur = (arr[i] ?? '').trim()
      const mapped = aliasToTitle.get(loreKey(cur))
      if (mapped && cur !== mapped) arr[i] = mapped
    }
  }
  fix(save.activeLocations)
  fix(save.activeCharacters)
}

// 从世界书中随机选一个"未在当前活跃人物列表"的人物条目（用于久未见 NPC 随机引入）
function pickUnseenNpc(lorebook: LoreEntry[], activeCharacters: string[]): LoreEntry | null {
  const active = new Set(activeCharacters.map((n) => n.trim()))
  const candidates = lorebook.filter((e) => e.isCharacter && !e.hidden && !active.has((e.title ?? '').trim()))
  if (candidates.length === 0) return null
  return candidates[Math.floor(Math.random() * candidates.length)]
}

export const useAdventureStore = defineStore('adventure', {
  state: () => ({
    worldId: null as string | null,
    currentSave: null as SaveData | null,
    pages: [] as StoryPage[], // 仅保存当前查看位置附近的窗口（懒加载）
    pageWindowStart: 0, // pages[0] 对应的绝对页码
    totalPages: 0, // 该世界总页数
    currentIndex: -1,
    savePoints: [] as SavePoint[],
    loading: false,
    streamNarration: '', // 流式生成：本轮正在逐字显示的正文（仅展示用，不持久化；空串表示重置）
    error: null as string | null,
    opened: false,
    lastInput: null as string | null,
    lastMode: null as 'start' | 'action' | 'ma' | null,
    lastStartOpts: null as { summarize?: boolean; expand?: boolean } | null,
    lastHiddenPreset: null as string | undefined | null,
    eggBgmPending: null as string | null,
    draftInput: '',
    pendingRetry: null as null | {
      input: string
      save: SaveData
      pages: StoryPage[]
      currentIndex: number
      lorebook: LoreEntry[] | null
      bannedEvents?: BannedEvent[]
      npcSurpriseCounter?: number
    },
    bannedEvents: [] as BannedEvent[], // 普通模式的「终止事件」禁令（倒计时）
    recoveryNote: null as string | null, // 截断自动降级时展示的提示文案
    loadingEndTime: 0, // 最近一次生成完成的毫秒时间戳（用于返回冒险页时判断是否需要滚动到顶部）
    npcSurpriseCounter: 0, // 距下一次"久未见 NPC 随机引入"还剩的回合数
  }),
  getters: {
    hasAdventure(state): boolean {
      return state.currentSave !== null
    },
    currentPage(state): StoryPage | null {
      const local = state.currentIndex - state.pageWindowStart
      if (local >= 0 && local < state.pages.length) {
        return state.pages[local]
      }
      return null
    },
  },
  actions: {
    // 流式正文回调：delta 为空串表示重新开始（重试/截断回退时清空）
    onStreamNarration(delta: string) {
      this.streamNarration = delta ? this.streamNarration + delta : ''
    },
    async open(worldId: string | null) {
      if (this.worldId === worldId && this.opened) return
      this.worldId = worldId
      this.currentSave = null
      this.pages = []
      this.pageWindowStart = 0
      this.totalPages = 0
      this.currentIndex = -1
      this.savePoints = []
      this.error = null
      this.loading = false
      this.streamNarration = ''
      this.loadingEndTime = Date.now()
      this.opened = false
      this.lastInput = null
      this.lastMode = null
      this.lastStartOpts = null
      this.lastHiddenPreset = null
      this.eggBgmPending = null
      this.draftInput = ''
      if (!worldId) {
        this.opened = true
        return
      }
      const state = await getState(worldId)
      if (this.worldId !== worldId) return
      const total = await countPages(worldId)
      if (this.worldId !== worldId) return
      const sps = await listSavePoints(worldId)
      if (this.worldId !== worldId) return
      if (state && state.currentSave) {
        this.currentSave = state.currentSave
        // 兼容旧存档（升级前无 skills 字段）：补齐，避免后续 mergeSkills/状态页访问 undefined
        if (!Array.isArray(this.currentSave.skills)) this.currentSave.skills = []
        // 兜底：读档时若存档早于条目改名，用当前世界书校正 active 中的旧称呼
        syncActiveNamesWithLorebook(this.currentSave, useWorldStore().currentWorld?.lorebook)
        this.currentIndex = state.currentIndex
      }
      // 恢复待重试状态：上次行动出错时保存的回退点，退出重进后仍可点「重试」回退
      // 注意必须显式置空：切换世界时若不加 else，会残留上一个世界的快照
      this.pendingRetry = state?.pendingRetry ?? null
      this.bannedEvents = state?.bannedEvents ?? []
      // 恢复"久未见 NPC 随机引入"计数；无记录（或非正数）则随机 1-10
      this.npcSurpriseCounter = state?.npcSurpriseCounter && state.npcSurpriseCounter > 0
        ? state.npcSurpriseCounter
        : 1 + Math.floor(Math.random() * 10)
      this.pages = []
      this.pageWindowStart = 0
      this.totalPages = total
      this.savePoints = sps
      if (total > 0) {
        if (this.currentIndex < 0 || this.currentIndex >= total) {
          this.currentIndex = total - 1
        }
        await this.loadWindowAround(this.currentIndex)
        if (this.worldId !== worldId) return
      } else {
        this.currentIndex = -1
      }
      // 检测后台中断的请求：若 localStorage 中有本世界的 pending request，
      // 且状态未在请求之后更新过，说明请求被进程杀死中断，提示用户重试
      const pending = loadPendingRequest()
      if (pending && pending.worldId === worldId) {
        // 多智能体不能用 maState.updatedAt（进拍时就会写盘），改用消息数判断是否有产出
        const succeeded =
          pending.mode === 'ma'
            ? (await countMessages(worldId)) > (pending.messageCount ?? 0)
            : (state?.updatedAt ?? 0) > pending.startedAt
        if (succeeded) {
          // 状态在请求开始之后更新过 → 请求已成功，只是没来得及清除标记
          clearPendingRequest()
        } else {
          // 请求被中断：恢复重试所需的信息并提示用户
          this.lastInput = pending.input
          this.lastMode = pending.mode
          if (pending.mode === 'start') {
            this.lastStartOpts = pending.opts ?? null
            this.lastHiddenPreset = pending.hiddenPreset ?? null
          }
          this.error = '上次请求因应用转入后台可能被系统中断，请点「重试」重新发送'
          clearPendingRequest()
        }
      }
      this.opened = true
    },
    // 多智能体请求标记（与 normal 模式共用后台中断检测）
    markPendingMa(input: string, messageCount: number): void {
      if (!this.worldId) return
      savePendingRequest({ worldId: this.worldId, mode: 'ma', input, startedAt: Date.now(), messageCount })
    },
    clearPendingRequestMarker(): void {
      clearPendingRequest()
    },
    async persistState() {
      if (!this.worldId) return
      const state: WorldState = {
        worldId: this.worldId,
        currentSave: clone(this.currentSave as SaveData),
        currentIndex: this.currentIndex,
        pendingRetry: this.pendingRetry ? clone(this.pendingRetry) : null,
        bannedEvents: this.bannedEvents.length > 0 ? clone(this.bannedEvents) : undefined,
        npcSurpriseCounter: this.npcSurpriseCounter,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }
      await putState(state)
    },
    // 加载包含 index 的页面窗口（懒加载）
    async loadWindowAround(index: number) {
      const worldId = this.worldId
      if (!worldId) return
      const total = this.totalPages
      if (total <= 0) {
        this.pages = []
        this.pageWindowStart = 0
        return
      }
      const clamped = Math.max(0, Math.min(index, total - 1))
      let start = Math.max(0, clamped - Math.floor(PAGE_WINDOW / 2))
      const end = Math.min(total - 1, start + PAGE_WINDOW - 1)
      start = Math.max(0, end - PAGE_WINDOW + 1)
      const pages = await getPagesRange(worldId, start, end)
      if (this.worldId !== worldId) return
      this.pages = pages
      this.pageWindowStart = start
    },
    async startAdventure(characterInput: string, opts: { summarize?: boolean; expand?: boolean } = {}, hiddenPreset?: string) {
      const world = useWorldStore().currentWorld
      const worldId = this.worldId
      if (!world || !worldId) {
        this.error = '未选择世界，无法开始冒险'
        return
      }
      this.lastInput = characterInput
      this.lastMode = 'start'
      this.lastStartOpts = opts
      this.lastHiddenPreset = hiddenPreset
      this.pendingRetry = null
      this.loading = true
      this.error = null
      this.recoveryNote = null
      this.streamNarration = ''
      savePendingRequest({ worldId, mode: 'start', input: characterInput, opts, hiddenPreset, startedAt: Date.now() })
      try {
        let actualInput = characterInput
        const eggEntry = world.lorebook?.find((e) => {
          if (!e.hidden) return false
          const name = (e.title ?? '').trim()
          if (!name) return false
          const prefix = `扮演${name}`
          if (!characterInput.startsWith(prefix)) return false
          const next = characterInput[prefix.length]
          return !next || next === '。' || next === '.' || next === ' ' || next === '\n' || next === '\t'
        })
        // 彩蛋设定：双字段条目要用 loreEntryDisplayText（persona/setting + memory/event），不能读只读备份 content
        // 先从生成用的世界副本中剔除该条目，但仅在开局成功后才落盘删除，避免请求失败导致彩蛋永久消失
        const genWorld: World = eggEntry
          ? { ...world, lorebook: (world.lorebook ?? []).filter((e) => e.id !== eggEntry.id) }
          : world
        if (eggEntry) {
          const name = (eggEntry.title ?? '').trim()
          const prefix = `扮演${name}`
          const extra = characterInput.slice(prefix.length).replace(/^[。.\s]+/, '').trim()
          const eggText = loreEntryDisplayText(eggEntry)
          actualInput = extra ? `${eggText}\n\n【玩家补充】${extra}` : eggText
        }
        const config = useSettingsStore().config
        const result = await generateCharacter(
          genWorld,
          actualInput,
          config,
          opts,
          useSettingsStore().detailedBag,
          hiddenPreset,
          this.onStreamNarration,
        )
        if (this.worldId !== worldId) return
        if (eggEntry) {
          await useWorldStore().updateWorld(worldId, { lorebook: genWorld.lorebook })
          if (this.worldId !== worldId) return
          const bgmTag = (eggEntry.tags ?? []).find((t) => t.startsWith('eggBgm:'))
          if (bgmTag) this.eggBgmPending = bgmTag.slice('eggBgm:'.length)
        }
        const freshWorld = useWorldStore().currentWorld ?? genWorld
        result.options = await ensureOptions(result.options, result.narration, config, useSettingsStore().optionFallback)
        await deletePagesFrom(worldId, -1)
        if (this.worldId !== worldId) return
        const merged = Array.isArray(freshWorld.lorebook) ? mergeLoreUpdates(freshWorld.lorebook, result.loreUpdates) : null
        if (merged) {
          await useWorldStore().updateWorld(worldId, { lorebook: merged })
        }
        const page: StoryPage = {
          id: createId(),
          worldId,
          index: 0,
          playerInput: characterInput,
          narration: result.narration,
          options: result.options,
          createdAt: Date.now(),
        }
        await putPage(page)
        if (this.worldId !== worldId) return
        this.currentSave = result.save
        syncActiveNamesWithLorebook(this.currentSave, merged ?? freshWorld.lorebook)
        this.pages = [page]
        this.pageWindowStart = 0
        this.totalPages = 1
        this.currentIndex = 0
        await this.persistState()
        void useWorldStore().touch(worldId)
        // 世界书条目超长时异步压缩（不阻塞本轮）
        this.compressTouchedLore(worldId, result.loreUpdates).catch(() => {})
      } catch (e) {
        this.error = errorMessage(e, useSettingsStore().devMode)
      } finally {
        this.loading = false
        this.streamNarration = ''
        this.loadingEndTime = Date.now()
        clearPendingRequest()
      }
    },
    async takeAction(input: string) {
      const world = useWorldStore().currentWorld
      const worldId = this.worldId
      if (!world || !worldId || !this.currentSave) {
        this.error = '尚未开始冒险，无法采取行动'
        return
      }
      // 确保内存窗口覆盖到最新页（例如从旧页触发重试时），避免追加新页后索引错位
      if (this.totalPages > 0) {
        const windowEnd = this.pageWindowStart + this.pages.length - 1
        if (windowEnd !== this.totalPages - 1 || this.currentIndex !== this.totalPages - 1) {
          await this.loadWindowAround(this.totalPages - 1)
          if (this.worldId !== worldId) return
          this.currentIndex = this.totalPages - 1
        }
      }
      // 特殊指令：本地剥离，不进入叙事文本；「终止事件」写入倒计时禁令，其余为一次性指示
      // 禁令、随机 NPC 计数与改写标记都只在生成成功后提交，失败时保留原状以便直接重试
      const parsed = parseSpecialCommands(input)
      const bans = parsed.commands.filter((c) => c.type === 'terminate').map((c) => c.arg).filter((x) => !!x)
      const once = parsed.commands.filter((c) => c.type !== 'terminate')
      let effectiveBans = tickBanned(this.bannedEvents ?? [])
      for (const b of bans) effectiveBans = addBanned(effectiveBans, b)
      const effectiveInput = parsed.text || (parsed.commands.length > 0 ? '（我沉默片刻。）' : '')
      if (!effectiveInput) return
      const extraInstruction = [bannedPrompt(effectiveBans), purgeInstruction(bans), onceInstruction(once)]
        .filter((x) => !!x)
        .join('\n\n')

      this.lastInput = input
      this.lastMode = 'action'
      // 保存"本次行动前"的完整临时快照，供"回退重来"使用
      this.pendingRetry = {
        input,
        save: clone(this.currentSave),
        pages: clone(this.pages),
        currentIndex: this.currentIndex,
        lorebook: world && Array.isArray(world.lorebook) ? clone(world.lorebook) : null,
        bannedEvents: clone(this.bannedEvents ?? []),
        npcSurpriseCounter: this.npcSurpriseCounter,
      }
      this.loading = true
      this.error = null
      this.recoveryNote = null
      this.streamNarration = ''
      savePendingRequest({ worldId, mode: 'action', input, startedAt: Date.now() })
      try {
        const lastNarration = this.currentPage?.narration
        const config = useSettingsStore().config
        const s = useSettingsStore()
        // 玩家改写同步：若最新一页被改写，不再单独发同步请求，
               // 而是在本轮行动指令前加改写提示，让 AI 一次性完成"校正存档/世界书 + 推进剧情"
        let actionInput = effectiveInput
        const latestEdited = this.pages.length > 0 && this.pages[this.pages.length - 1].edited
          ? this.pages[this.pages.length - 1]
          : null
        if (latestEdited) {
          actionInput = `【玩家已改写上一轮叙事，请以此改写版为准，先在 patchSave/loreUpdates 中校正存档与世界书，再推进剧情】\n${effectiveInput}`
        }

        // 久未见 NPC 随机引入：先在本地计算，生成成功后再提交计数
        let unseenNpc: LoreEntry | undefined
        let nextCounter = this.npcSurpriseCounter
        if (nextCounter > 0) nextCounter--
        if (nextCounter <= 0) {
          unseenNpc = pickUnseenNpc(world.lorebook ?? [], this.currentSave?.activeCharacters ?? []) ?? undefined
          nextCounter = 1 + Math.floor(Math.random() * 10)
        }

        const result = await generateAction(
          world,
          this.currentSave,
          actionInput,
          lastNarration,
          config,
          s.detailedBag,
          s.narrativeSpeed,
          () => {
            this.recoveryNote = '文本较长，正在优化生成方式，请稍候…'
            this.streamNarration = '' // 截断后换用拆分重试，已流出的文本作废
          },
          unseenNpc,
          extraInstruction,
          this.onStreamNarration,
        )
        if (this.worldId !== worldId) return
        result.options = await ensureOptions(result.options, result.narration, config, s.optionFallback)
        // 生成成功才提交特殊指令的本地副作用与改写标记
        this.bannedEvents = effectiveBans
        this.npcSurpriseCounter = nextCounter
        if (latestEdited) {
          const cleared = { ...latestEdited, edited: undefined }
          this.pages[this.pages.length - 1] = cleared
          await putPage(cleared)
        }
        // 彩蛋角色出场检测：检查 hidden lorebook 条目对应的角色是否出现在 characters 里
        if (world.lorebook) {
          for (const entry of world.lorebook) {
            if (!entry.hidden) continue
            const name = (entry.title ?? '').trim()
            if (!name) continue
            const appeared =
              (result.save.activeCharacters ?? []).some((c) => c.includes(name) || name.includes(c)) ||
              result.save.characters.some((c) => c.name.includes(name) || name.includes(c.name))
            if (!appeared) continue
            const playedKey = `easterEgg_${name}_played`
            if (result.save.hidden[playedKey]) continue
            result.save.hidden[playedKey] = 'true'
            const bgmTag = (entry.tags ?? []).find((t) => t.startsWith('eggBgm:'))
            if (bgmTag) this.eggBgmPending = bgmTag.slice('eggBgm:'.length)
          }
        }
        const merged = Array.isArray(world.lorebook) ? mergeLoreUpdates(world.lorebook, result.loreUpdates) : null
        if (merged) {
          await useWorldStore().updateWorld(worldId, { lorebook: merged })
        }
        const page: StoryPage = {
          id: createId(),
          worldId,
          index: this.totalPages,
          playerInput: input,
          narration: result.narration,
          options: result.options,
          createdAt: Date.now(),
        }
        await putPage(page)
        if (this.worldId !== worldId) return

        this.pages.push(page)
        this.totalPages += 1
        // 窗口过大时裁掉最旧的部分，保持内存占用有界
        if (this.pages.length > PAGE_WINDOW * 2) {
          const drop = this.pages.length - PAGE_WINDOW
          this.pages.splice(0, drop)
          this.pageWindowStart += drop
        }
        this.currentSave = result.save
        syncActiveNamesWithLorebook(this.currentSave, merged ?? world.lorebook)
        this.currentIndex = page.index
        await this.persistState()
        await this.autoSaveIfDue(page.index + 1)
        void useWorldStore().touch(worldId)
        // 世界书条目超长时异步压缩（不阻塞本轮）
        this.compressTouchedLore(worldId, result.loreUpdates).catch(() => {})
      } catch (e) {
        this.error = errorMessage(e, useSettingsStore().devMode)
        // 保留 pendingRetry 并落盘：失败后仍可点「重试」或回退到本步之前
        await this.persistState().catch(() => {})
      } finally {
        this.loading = false
        this.streamNarration = ''
        this.loadingEndTime = Date.now()
        this.recoveryNote = null
        clearPendingRequest()
      }
    },
    async setPage(index: number) {
      if (index < 0 || index >= this.totalPages) return
      const inWindow = index >= this.pageWindowStart && index < this.pageWindowStart + this.pages.length
      if (!inWindow) await this.loadWindowAround(index)
      if (index < 0 || index >= this.totalPages) return
      this.currentIndex = index
    },
    async rewritePage(index: number, newNarration: string) {
      if (index < 0 || index >= this.totalPages) return
      const trimmed = newNarration.trim()
      if (!trimmed) return
      const inWindow = index >= this.pageWindowStart && index < this.pageWindowStart + this.pages.length
      if (!inWindow) await this.loadWindowAround(index)
      const local = index - this.pageWindowStart
      const cur = this.pages[local]
      if (!cur) return
      const page = { ...cur, narration: trimmed, edited: true }
      this.pages[local] = page
      await putPage(page)
      void useWorldStore().touch(this.worldId ?? '')
    },
    // 手动解除某条「终止事件」禁令
    async removeBanEvent(text: string) {
      this.bannedEvents = (this.bannedEvents ?? []).filter((b) => b.text !== text)
      await this.persistState()
    },
    // 多智能体：应用旁白产生的存档变更（由视图层在每拍结束后调用）
    async applyExternalSavePatch(patch: unknown) {
      const worldStore = useWorldStore()
      const world = worldStore.currentWorld
      const worldId = this.worldId
      if (!world || !worldId) return
      const base = this.currentSave
      if (!base) return
      const next = normalizeSave(applySavePatch(base, patch), world.panelSchema)
      this.currentSave = next
      await this.persistState()
    },
    // 多智能体：长按回退/改写时按快照整体恢复存档
    async restoreSave(save: SaveData) {
      this.currentSave = clone(save)
      await this.persistState()
    },
    async createSavePoint(name: string) {      if (!this.worldId || !this.currentSave || this.totalPages === 0) return
      const world = useWorldStore().currentWorld
      // 存档点需要完整页面快照（内存只保留窗口），此处从数据库读取全部页
      const allPages = await listPages(this.worldId)
      // 多智能体世界：额外快照 maState / agents / messages，读档时才能完全还原
      let maSnap: { maState?: MaState; agents?: AgentState[]; messages?: StoryMessage[] } = {}
      if (world?.multiAgent) {
        const maStore = useMaStore()
        if (maStore.worldId !== this.worldId) await maStore.open(this.worldId)
        if (maStore.ma && maStore.worldId === this.worldId) {
          maSnap = {
            maState: clone(maStore.ma),
            agents: clone(maStore.agents),
            // 内存只保留最近一窗消息，存档点必须用数据库全量
            messages: await listMessages(this.worldId),
          }
        }
      }
      const sp: SavePoint = {
        id: createId(),
        worldId: this.worldId,
        name: name || `存档 ${this.savePoints.length + 1}`,
        save: clone(this.currentSave),
        pageIndex: this.totalPages - 1,
        pages: clone(allPages),
        lorebook: world && Array.isArray(world.lorebook) ? clone(world.lorebook) : undefined,
        worldSetting: world ? world.worldSetting : undefined,
        panelSchema: world ? clone(world.panelSchema) : undefined,
        ...maSnap,
        createdAt: Date.now(),
      }
      await putSavePoint(sp)
      this.savePoints.unshift(sp)
    },
    async loadSavePoint(sp: SavePoint) {
      const worldId = this.worldId
      if (!worldId) return
      const worldStore = useWorldStore()
      // 恢复存档时的完整世界快照（核心设定 + 面板字段 + 世界书），确保时间线一致
      if (sp.lorebook !== undefined || sp.worldSetting !== undefined || sp.panelSchema !== undefined) {
        await worldStore.updateWorld(worldId, {
          ...(sp.lorebook !== undefined ? { lorebook: clone(sp.lorebook) } : {}),
          ...(sp.worldSetting !== undefined ? { worldSetting: sp.worldSetting } : {}),
          ...(sp.panelSchema !== undefined ? { panelSchema: clone(sp.panelSchema) } : {}),
        })
        if (this.worldId !== worldId) return
      }
      const world = worldStore.currentWorld
      const newSave = world ? normalizeSave(sp.save, world.panelSchema) : clone(sp.save)
      // 优先使用完整页面快照恢复（存档内含故事页面，可完整读档）；
      // 兼容无快照的旧存档点：按 pageIndex 从数据库截断
      const snapshotPages =
        Array.isArray(sp.pages) && sp.pages.length > 0
          ? clone(sp.pages).sort((a, b) => a.index - b.index)
          : null
      if (snapshotPages) {
        await replacePages(worldId, snapshotPages)
      } else {
        await deletePagesFrom(worldId, sp.pageIndex)
      }
      if (this.worldId !== worldId) return
      this.totalPages = await countPages(worldId)
      if (this.worldId !== worldId) return
      this.currentSave = newSave
      this.currentIndex = this.totalPages > 0 ? this.totalPages - 1 : -1
      await this.loadWindowAround(this.currentIndex)
      if (this.worldId !== worldId) return
      // 多智能体快照：整体替换消息流与角色状态（rev 回退使在途异步写入失效）
      if (sp.maState && Array.isArray(sp.agents)) {
        const maStore = useMaStore()
        await maStore.restoreSnapshot(worldId, clone(sp.maState), clone(sp.agents), clone(sp.messages ?? []))
        await maStore.clearSnapshots(worldId)
        if (this.worldId !== worldId) return
      }
      await this.persistState()
    },
    async removeSavePoint(id: string) {
      await deleteSavePoint(id)
      this.savePoints = this.savePoints.filter((sp) => sp.id !== id)
    },
    async renameSavePoint(id: string, name: string) {
      const sp = this.savePoints.find((x) => x.id === id)
      if (!sp) return
      const trimmed = name.trim()
      if (!trimmed) return
      const updated = { ...sp, name: trimmed }
      await putSavePoint(updated)
      const idx = this.savePoints.findIndex((x) => x.id === id)
      if (idx >= 0) this.savePoints[idx] = updated
    },
    async resetAdventure() {
      const worldId = this.worldId
      if (!worldId) return
      // 重置前把世界设定恢复到"创建时的原始快照"（世界书与核心设定可能已被剧情/玩家更新，直接清档无法真正重新开始）
      const worldStore = useWorldStore()
      const w = worldStore.currentWorld
      if (w?.original) {
        await worldStore.updateWorld(w.id, {
          worldSetting: w.original.worldSetting,
          lorebook: w.original.lorebook,
          panelSchema: w.original.panelSchema,
        })
        if (this.worldId !== worldId) return
      }
      await deleteState(worldId)
      if (this.worldId !== worldId) return
      // 旧冒险的存档点一并清理，避免重新开始后读档串回旧剧情
      for (const sp of await listSavePoints(worldId)) {
        await deleteSavePoint(sp.id)
      }
      if (this.worldId !== worldId) return
      // 多智能体数据一并清空（消息流、角色私有记忆、时钟与伏笔）
      if (w?.multiAgent) {
        await useMaStore().clearAll()
        if (this.worldId !== worldId) return
      }
      // 解锁模式：重新开始后回到"未锁定"状态，玩家可在开局面板重选普通/多智能体
      await useWorldStore().setWorldMode(worldId, false)
      if (this.worldId !== worldId) return
      clearPendingRequest()
      this.currentSave = null
      this.pages = []
      this.pageWindowStart = 0
      this.totalPages = 0
      this.currentIndex = -1
      this.lastInput = null
      this.lastMode = null
      this.lastStartOpts = null
      this.lastHiddenPreset = null
      this.eggBgmPending = null
      this.pendingRetry = null
      this.bannedEvents = []
      this.npcSurpriseCounter = 0
      this.recoveryNote = null
      this.loadingEndTime = 0
      this.draftInput = ''
      this.error = null
    },
    async retry() {
      if (!this.lastInput || !this.lastMode || this.loading) return
      if (this.lastMode === 'start') {
        await this.startAdventure(this.lastInput, this.lastStartOpts ?? {}, this.lastHiddenPreset ?? undefined)
      } else if (this.lastMode === 'action') {
        await this.takeAction(this.lastInput)
      }
      // mode === 'ma' 由 AdventureView.retryMa() 走多智能体通道
    },
    async rollbackLast(): Promise<string | null> {
      const snap = this.pendingRetry
      const worldId = this.worldId
      if (!snap || !worldId || this.loading) return null
      const worldStore = useWorldStore()
      if (snap.lorebook !== null) {
        await worldStore.updateWorld(worldId, { lorebook: clone(snap.lorebook) })
        if (this.worldId !== worldId) return null
      }
      const world = worldStore.currentWorld
      await deletePagesFrom(worldId, snap.currentIndex)
      if (this.worldId !== worldId) return null
      this.currentSave = world ? normalizeSave(snap.save, world.panelSchema) : clone(snap.save)
      if (snap.bannedEvents !== undefined) this.bannedEvents = clone(snap.bannedEvents)
      if (snap.npcSurpriseCounter !== undefined) this.npcSurpriseCounter = snap.npcSurpriseCounter
      this.totalPages = await countPages(worldId)
      if (this.worldId !== worldId) return null
      this.currentIndex = this.totalPages > 0 ? Math.min(snap.currentIndex, this.totalPages - 1) : -1
      await this.loadWindowAround(this.currentIndex)
      if (this.worldId !== worldId) return null
      await this.persistState()
      this.pendingRetry = null
      return snap.input
    },
    // 世界书条目超阈值自动压缩：只处理本轮被更新过的条目（独立 AI 请求、独立更新，不阻塞主流程）
    async compressTouchedLore(worldId: string, updates: LoreEntry[] | undefined) {
      if (!updates || updates.length === 0) return
      const touched = new Set(
        updates.filter((u) => !u.remove).map((u) => (u.title ?? '').trim()).filter(Boolean),
      )
      if (touched.size === 0) return
      const config = useSettingsStore().config
      // 双字段条目（人物/地点）：记忆·事件压缩 + 长期影响提升进设定 + 设定栏压缩
      await compressDualEntries(worldId, touched, config).catch(() => {})
      if (useWorldStore().currentWorld?.id !== worldId) return
      const threshold = useSettingsStore().loreCompressThreshold
      if (!threshold || threshold <= 0) return
      const world = useWorldStore().currentWorld
      if (!world || world.id !== worldId) return
      const targets = (world.lorebook ?? [])
        // 人物条目走 persona/memory 分层压缩（P4 实现），此处先跳过，避免压缩空 content
        .filter((e) => !e.fixed && !e.hidden && !e.isCharacter && !e.isLocation && touched.has((e.title ?? '').trim()) && (e.content ?? '').length > threshold)
        .slice(0, 2)
      for (const e of targets) {
        try {
          const compressed = await compressLoreEntry(world, e, config, threshold)
          if (this.worldId !== worldId) return
          if (!compressed || compressed.length >= (e.content ?? '').length) continue
          const fresh = useWorldStore().currentWorld
          if (!fresh || !Array.isArray(fresh.lorebook)) return
          const book = fresh.lorebook.map((x) => (x.id === e.id ? { ...x, content: compressed } : x))
          await useWorldStore().updateWorld(worldId, { lorebook: book })
        } catch (err) {
          console.warn('[lore-compress] 压缩失败（已忽略）', err)
        }
      }
    },
    async renormalize() {
      const world = useWorldStore().currentWorld
      if (!world || !this.currentSave) return
      this.currentSave = normalizeSave(this.currentSave, world.panelSchema)
      syncActiveNamesWithLorebook(this.currentSave, world.lorebook)
      try {
        await this.persistState()
      } catch {
        // 持久化失败不阻塞 UI
      }
    },
    async updateCharacterProfile(text: string) {
      if (!this.currentSave) return
      this.currentSave = { ...this.currentSave, characterProfile: text }
      try {
        await this.persistState()
      } catch {
        // 持久化失败不阻塞 UI
      }
    },
    async updateExperience(text: string) {
      if (!this.currentSave) return
      this.currentSave = { ...this.currentSave, experience: text }
      try {
        await this.persistState()
      } catch {
        // 持久化失败不阻塞 UI
      }
    },
    // 自动存档（设置开启时）：按用户设定的周期（每 N 页）触发，存档名"自动存档-X"（X 为存档时的具体页码）
    // 每次触发都新建，不覆盖旧自动存档，给玩家充足的读档机会
    async autoSaveIfDue(pageNumber: number) {
      const worldId = this.worldId
      const world = useWorldStore().currentWorld
      if (!worldId || !this.currentSave || !world || world.multiAgent) return
      const s = useSettingsStore()
      if (!s.autoSave || pageNumber < 1) return
      const interval = Math.max(1, Math.round(s.autoSaveInterval) || 10)
      if (pageNumber % interval !== 0) return
      await this.createSavePoint(`自动存档-${pageNumber}`)
    },
    // 多智能体：按消息数触发自动存档（页数恒为 1，不能沿用普通模式的按页计数）
    async maAutoSaveIfDue(messageCount: number) {
      const worldId = this.worldId
      const world = useWorldStore().currentWorld
      if (!worldId || !this.currentSave || !world?.multiAgent) return
      const s = useSettingsStore()
      if (!s.autoSave || messageCount < 1) return
      const interval = Math.max(1, Math.round(s.maAutoSaveInterval) || 30)
      if (messageCount % interval !== 0) return
      await this.createSavePoint(`自动存档-${messageCount}条`)
    },
    async exportAdventure(): Promise<unknown | null> {
      const world = useWorldStore().currentWorld
      const worldId = this.worldId
      if (!world || !this.currentSave || !worldId) return null
      const pages = await listPages(worldId)
      // 多智能体：附带完整消息流、角色私有状态与按消息快照
      let maPart: Record<string, unknown> = {}
      if (world.multiAgent) {
        const maStore = useMaStore()
        if (maStore.worldId !== worldId) await maStore.open(worldId)
        if (maStore.ma && maStore.worldId === worldId) {
          maPart = {
            multiAgent: {
              maState: clone(maStore.ma),
              agents: clone(maStore.agents),
              // 导出要完整消息流：内存只有窗口，必须从数据库读全量
              messages: await listMessages(worldId),
              snapshots: clone(await listMaSnapshots(worldId)),
            },
          }
        }
      }
      return {
        type: 'dreams-adventure',
        version: 1,
        bannedEvents: clone(world.multiAgent ? useMaStore().ma?.bannedEvents ?? [] : this.bannedEvents),
        world: {
          name: world.name,
          worldSetting: world.worldSetting,
          lorebook: world.lorebook ? clone(world.lorebook) : [],
          panelSchema: world.panelSchema,
          ...(world.dlcId ? { dlcId: world.dlcId } : {}),
          ...(world.sceneField ? { sceneField: world.sceneField } : {}),
          ...(world.bgm ? { bgm: clone(world.bgm) } : {}),
          ...(world.presetCharacters ? { presetCharacters: clone(world.presetCharacters) } : {}),
          ...(world.characterFallback ? { characterFallback: world.characterFallback } : {}),
          ...(world.multiAgent ? { multiAgent: true } : {}),
        },
        currentSave: this.currentSave,
        currentIndex: this.currentIndex,
        pages,
        savePoints: this.savePoints,
        ...maPart,
      }
    },
    // 供导出小说等全量操作使用：从数据库读取该世界全部页面
    async getAllPages(): Promise<StoryPage[]> {
      return this.worldId ? listPages(this.worldId) : []
    },
    async importAdventure(raw: unknown): Promise<string> {
      const data = raw as Record<string, any>
      if (!data || data.type !== 'dreams-adventure') {
        throw new Error('无效的冒险存档文件')
      }
      const worldData = data.world as Record<string, any>
      if (!worldData) throw new Error('无效的世界设定数据')
      const name = typeof worldData.name === 'string' && worldData.name.trim() ? worldData.name : '导入的世界'
      const worldSetting = typeof worldData.worldSetting === 'string' ? worldData.worldSetting : ''
      const rawSchema = Array.isArray(worldData.panelSchema) ? worldData.panelSchema : []
      const seen = new Set<string>()
      const panelSchema: PanelField[] = []
      for (const item of rawSchema) {
        const f = item as Record<string, unknown>
        if (!f || typeof f.key !== 'string' || typeof f.label !== 'string') continue
        const key = f.key.trim()
        const label = f.label.trim()
        if (!key || !label || seen.has(key)) continue
        seen.add(key)
        panelSchema.push({
          key,
          label,
          type: f.type === 'number' ? 'number' : 'text',
          unit: typeof f.unit === 'string' && f.unit.trim() ? f.unit.trim() : undefined,
        })
      }
      if (panelSchema.length === 0) throw new Error('无效的角色面板字段')
      if (!data.currentSave || typeof data.currentSave !== 'object') {
        throw new Error('无效的冒险存档文件：缺少当前存档数据')
      }

      // 保留条目原始 id：多智能体消息的 speakerId / presence / 可见性白名单都引用它
      const rawLorebook = Array.isArray(worldData.lorebook) ? normalizeImportedLorebook(worldData.lorebook, true) : []
      const worldStore = useWorldStore()
      const world = await worldStore.createWorld(name, worldSetting, panelSchema, rawLorebook, worldData.multiAgent === true)

      const dlcUpdates: {
        dlcId?: string
        sceneField?: string
        bgm?: Record<string, string>
        presetCharacters?: PresetCharacter[]
        characterFallback?: string
      } = {}
      if (typeof worldData.dlcId === 'string' && worldData.dlcId) dlcUpdates.dlcId = worldData.dlcId
      if (
        typeof worldData.sceneField === 'string' &&
        worldData.sceneField &&
        panelSchema.some((f) => f.key === worldData.sceneField)
      ) {
        dlcUpdates.sceneField = worldData.sceneField
      }
      if (worldData.bgm && typeof worldData.bgm === 'object' && !Array.isArray(worldData.bgm)) {
        const bgm: Record<string, string> = {}
        for (const [k, v] of Object.entries(worldData.bgm as Record<string, unknown>)) {
          if (typeof k === 'string' && typeof v === 'string') bgm[k] = v
        }
        if (Object.keys(bgm).length > 0) dlcUpdates.bgm = bgm
      }
      if (Array.isArray(worldData.presetCharacters)) {
        const pcs: PresetCharacter[] = []
        for (const pc of worldData.presetCharacters as unknown[]) {
          if (!pc || typeof pc !== 'object') continue
          const r = pc as Record<string, unknown>
          if (typeof r.label !== 'string' || typeof r.description !== 'string') continue
          pcs.push({
            label: r.label,
            description: r.description,
            ...(typeof r.hidden === 'string' ? { hidden: r.hidden } : {}),
          })
        }
        if (pcs.length > 0) dlcUpdates.presetCharacters = pcs
      }
      if (typeof worldData.characterFallback === 'string' && worldData.characterFallback.trim()) {
        dlcUpdates.characterFallback = worldData.characterFallback.trim()
      }
      if (Object.keys(dlcUpdates).length > 0) {
        await worldStore.updateWorld(world.id, dlcUpdates)
      }

      try {
        const rawPages = Array.isArray(data.pages) ? data.pages : []
        const validRawPages: Array<{
          origIndex: number
          playerInput: string
          narration: string
          options: string[]
          createdAt: number
        }> = []
        for (const p of rawPages) {
          if (!p || typeof p.playerInput !== 'string' || typeof p.narration !== 'string') continue
          validRawPages.push({
            origIndex: typeof p.index === 'number' ? p.index : validRawPages.length,
            playerInput: p.playerInput,
            narration: p.narration,
            options: Array.isArray(p.options) ? p.options.filter((x: unknown) => typeof x === 'string') : [],
            createdAt: typeof p.createdAt === 'number' ? p.createdAt : Date.now(),
          })
        }
        validRawPages.sort((a, b) => a.origIndex - b.origIndex)
        const indexMap = new Map<number, number>()
        for (let i = 0; i < validRawPages.length; i++) {
          indexMap.set(validRawPages[i].origIndex, i)
          await putPage({
            id: createId(),
            worldId: world.id,
            index: i,
            playerInput: validRawPages[i].playerInput,
            narration: validRawPages[i].narration,
            options: validRawPages[i].options,
            createdAt: validRawPages[i].createdAt,
          })
        }

        const rawSPs = Array.isArray(data.savePoints) ? data.savePoints : []
        for (const sp of rawSPs) {
          if (!sp || typeof sp.name !== 'string') continue
          const origPageIndex = typeof sp.pageIndex === 'number' ? sp.pageIndex : 0
          const spLorebook = Array.isArray(sp.lorebook) ? normalizeImportedLorebook(sp.lorebook, true) : undefined
          // 页面快照同样重新映射 index，保证读档能完整恢复故事页面
          const spPages = Array.isArray(sp.pages)
            ? (sp.pages as Array<Record<string, unknown>>)
                .filter(
                  (p) => p && typeof p.playerInput === 'string' && typeof p.narration === 'string',
                )
                .map((p) => {
                  const orig = typeof p.index === 'number' ? (p.index as number) : 0
                  const mapped: StoryPage = {
                    id: createId(),
                    worldId: world.id,
                    index: indexMap.get(orig) ?? Math.min(orig, validRawPages.length - 1),
                    playerInput: p.playerInput as string,
                    narration: p.narration as string,
                    options: Array.isArray(p.options)
                      ? (p.options as unknown[]).filter((x) => typeof x === 'string') as string[]
                      : [],
                    createdAt: typeof p.createdAt === 'number' ? (p.createdAt as number) : Date.now(),
                  }
                  return mapped
                })
                .sort((a, b) => a.index - b.index)
            : undefined
          await putSavePoint({
            id: createId(),
            worldId: world.id,
            name: sp.name,
            save: normalizeSave(sp.save, panelSchema),
            pageIndex: indexMap.get(origPageIndex) ?? Math.min(origPageIndex, validRawPages.length - 1),
            pages: spPages && spPages.length > 0 ? spPages : undefined,
            lorebook: spLorebook,
            ...(sp.maState ? { maState: { ...sp.maState, worldId: world.id } } : {}),
            ...(Array.isArray(sp.agents)
              ? { agents: (sp.agents as AgentState[]).map((a) => ({ ...a, worldId: world.id })) }
              : {}),
            ...(Array.isArray(sp.messages)
              ? { messages: (sp.messages as StoryMessage[]).map((m) => ({ ...m, worldId: world.id })) }
              : {}),
            createdAt: typeof sp.createdAt === 'number' ? sp.createdAt : Date.now(),
          })
        }

        const currentSave = normalizeSave(data.currentSave, panelSchema)
        const origCurrentIndex = typeof data.currentIndex === 'number' ? data.currentIndex : 0
        const currentIndex =
          indexMap.get(origCurrentIndex) ?? Math.max(0, Math.min(origCurrentIndex, validRawPages.length - 1))
        const normalizeBans = (v: unknown): BannedEvent[] =>
          Array.isArray(v)
            ? v.filter(
                (b): b is BannedEvent =>
                  !!b && typeof b === 'object' &&
                  typeof (b as BannedEvent).text === 'string' &&
                  typeof (b as BannedEvent).roundsLeft === 'number',
              ).map((b) => ({ text: b.text, roundsLeft: b.roundsLeft }))
            : []
        const bans = normalizeBans(data.bannedEvents)
        await putState({
          worldId: world.id,
          currentSave,
          currentIndex,
          bannedEvents: bans.length > 0 ? bans : undefined,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        })

        // 多智能体：恢复消息流、角色私有状态、禁令与按消息快照
        const maRaw = data.multiAgent as Record<string, any> | undefined
        if (worldData.multiAgent === true && maRaw && maRaw.maState && typeof maRaw.maState === 'object') {
          const maState = { ...(maRaw.maState as MaState), worldId: world.id }
          const agents = (Array.isArray(maRaw.agents) ? maRaw.agents : []).map((a: any) => ({
            ...a,
            worldId: world.id,
          })) as AgentState[]
          const messages = (Array.isArray(maRaw.messages) ? maRaw.messages : []).map((m: any) => ({
            ...m,
            worldId: world.id,
          })) as StoryMessage[]
          await useMaStore().restoreSnapshot(world.id, maState, agents, messages)
          if (bans.length > 0) await useMaStore().patchMa({ bannedEvents: bans })
          const snaps = (Array.isArray(maRaw.snapshots) ? maRaw.snapshots : [])
            .map((s: any) => (s && typeof s === 'object' ? { ...s, worldId: world.id } : null))
            .filter((s: any): s is MaMessageSnapshot =>
              !!s && typeof s.seq === 'number' && !!s.ma && Array.isArray(s.agents),
            )
          await useMaStore().importSnapshots(snaps)
        }
      } catch (e) {
        await worldStore.removeWorld(world.id)
        throw e
      }

      await this.open(world.id)
      return world.id
    },
  },
})