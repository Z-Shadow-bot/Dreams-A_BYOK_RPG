import { defineStore } from 'pinia'
import {
  getMaState,
  putMaState,
  deleteMaState,
  listAgents,
  putAgent,
  deleteAgent,
  listMessages,
  listRecentMessages,
  listMessagesBefore,
  countMessages,
  putMessage,
  replaceMessages,
  listMaSnapshots,
  putMaSnapshot,
  deleteMaSnapshotsFrom,
  deleteMaSnapshotsBefore,
  clearMaSnapshots,
} from '@/db'
import { createId, NARRATOR_ID, PLAYER_ID, CROWD_ID } from '@/types'
import type { MaState, AgentState, StoryMessage, World, LoreEntry, Secret, SaveData, MaMessageSnapshot } from '@/types'
import {
  generateDirector,
  generateNpcSpeech,
  generatePlayerOptions,
  generateNarration,
  generateCrowd,
  generateMaNarratorRewrite,
  generateMaActorRewrite,
  compressAgentMemory,
  compressAgentPersona,
} from '@/ai/agents'
import type { NarratorResult } from '@/ai/agents'
import { buildLoreInjection, buildMaNarratorRules, buildMaActorDetailRule } from '@/ai/prompts'
import { normalizeLorebook } from '@/ai/service'
import { mergeLoreUpdates } from '@/utils/lore'
import { compressDualEntries } from '@/ai/loreCompress'
import { parseSpecialCommands, addBanned, tickBanned, bannedPrompt, purgeInstruction, onceInstruction } from '@/utils/commands'
import { errorMessage } from '@/ai/client'
import { useWorldStore } from './world'
import { useSettingsStore } from './settings'

const DAY_MINUTES = 1440

// 消息窗口大小：内存与视图只保留最近 N 条，更早的按需向上加载（每次 N 条）
export const MA_MSG_WINDOW = 100

// 深拷贝为纯 JSON：剥离 Pinia/Vue 的 reactive Proxy，避免 IndexedDB structured clone 报错
function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T
}

// 世界时钟 → 展示文本（仅多智能体模式使用，普通模式仍用 SaveData.worldTime）
export function clockText(day: number, minute: number): string {
  const h = Math.floor(minute / 60)
  const phase =
    h < 5 ? '凌晨' : h < 8 ? '清晨' : h < 11 ? '上午' : h < 13 ? '正午' : h < 17 ? '下午' : h < 19 ? '傍晚' : h < 23 ? '夜晚' : '深夜'
  return `第 ${day} 天 · ${phase}`
}

// 多智能体运行状态与角色状态的容器。
// 约定：AgentState 存在 === 该角色已被分配为独立智能体。
// 旁白与玩家角色各自始终有一条 AgentState（charId 为保留值）。

export interface DispatchResult {
  next: string
  focus?: string
  presence?: string[]
  combatStart?: boolean
  combatEnd?: boolean
}

export function createDefaultMaState(worldId: string): MaState {
  const now = Date.now()
  return {
    worldId,
    clockDay: 1,
    clockMinute: 8 * 60,
    beat: 0,
    narratorIdle: 0,
    lastSpeakerId: null,
    presence: [],
    sceneState: '',
    sceneAsOfSeq: 0,
    secrets: [],
    digestSeq: 0,
    storySummary: '',
    autoAdvanceLeft: 0,
    createdAt: now,
    updatedAt: now,
  }
}

function createAgent(worldId: string, charId: string, name: string, opts: Partial<AgentState> = {}): AgentState {
  return {
    worldId,
    charId,
    name,
    privatePersona: '',
    memory: '',
    rev: 1,
    updatedAt: Date.now(),
    ...opts,
  }
}

export const useMaStore = defineStore('multiagent', {
  state: () => ({
    worldId: null as string | null,
    ma: null as MaState | null,
    agents: [] as AgentState[],
    messages: [] as StoryMessage[],
    msgTotal: 0, // 该世界消息总条数（数据库真值；messages 只是最近 MA_MSG_WINDOW 条的窗口）
    historyLoading: false, // 正在向上加载更早的历史
    loading: false,
    turnLoading: false,
    error: null as string | null,
    pendingPlayer: false, // 当前是否轮到玩家（显示选项、等待输入）
    currentOptions: [] as string[],
    // 流式展示中的一条消息（仅展示用，不持久化；null = 无）
    streamBubble: null as { speakerId: string; speakerName: string; text: string } | null,
    beatsDone: 0,
    beatsTotal: 0,
    pendingOnce: '', // 本次提交的一次性指令指示（跳过/换场/回顾），用完即清
    // ===== 按消息快照（长按回退/改写）=====
    snapshots: [] as MaMessageSnapshot[], // 按「最大允许回退」滚动保存最近 N 条消息的「写入前」快照
    turnId: '', // 当前轮次标识（新一轮开始清空旧快照）
    maEpoch: 0, // 回退/改写恢复时递增，作废旧异步写回
    snapshotSave: undefined as SaveData | undefined, // 视图层同步的最新存档，供拍快照用
  }),
  getters: {
    isActive(state): boolean {
      return state.worldId !== null && state.ma !== null
    },
    narrator(state): AgentState | null {
      return state.agents.find((a) => a.charId === NARRATOR_ID) ?? null
    },
    player(state): AgentState | null {
      return state.agents.find((a) => a.charId === PLAYER_ID) ?? null
    },
    // 已分配为独立智能体的 NPC（不含旁白/玩家）
    npcs(state): AgentState[] {
      return state.agents.filter((a) => a.charId !== NARRATOR_ID && a.charId !== PLAYER_ID)
    },
    agentOf(state) {
      return (charId: string): AgentState | null => state.agents.find((a) => a.charId === charId) ?? null
    },
    // 是否还有更早的消息未加载（决定要不要显示「点击加载更多」）
    hasMoreHistory(state): boolean {
      return state.msgTotal > state.messages.length
    },
  },
  actions: {
    // 流式正文回调：delta 为空串表示清空；同一发言者连续到达时追加到同一气泡
    onStreamMessage(payload: { speakerId: string; speakerName: string; delta: string }) {
      if (!payload.delta) {
        this.streamBubble = null
        return
      }
      if (
        this.streamBubble?.speakerId !== payload.speakerId ||
        this.streamBubble?.speakerName !== payload.speakerName
      ) {
        this.streamBubble = { speakerId: payload.speakerId, speakerName: payload.speakerName, text: '' }
      }
      this.streamBubble.text += payload.delta
    },
    async open(worldId: string) {
      if (this.worldId === worldId && this.ma) return
      this.loading = true
      this.streamBubble = null
      try {
        let ma = await getMaState(worldId)
        if (!ma) {
          ma = createDefaultMaState(worldId)
          await putMaState(ma)
        }
        if (this.worldId !== worldId && this.worldId !== null) {
          // 切换世界：先清空旧状态
          this.agents = []
          this.messages = []
        }
        this.worldId = worldId
        this.ma = ma
        this.agents = await listAgents(worldId)
        await this.loadWindow()
        this.snapshots = await listMaSnapshots(worldId)
        this.turnId = this.snapshots[this.snapshots.length - 1]?.turnId ?? ''
        await this.ensureSystemAgents()
        // 条目改名后让 agent.name 跟随（世界书是名字的唯一来源）
        const world = useWorldStore().currentWorld
        if (world && world.id === worldId) await this.syncRoster(world)
        // 首次进入：默认所有已分配 NPC 都在场
        if (this.ma && this.ma.presence.length === 0) {
          const ids = this.agents
            .filter((a) => a.charId !== NARRATOR_ID && a.charId !== PLAYER_ID)
            .map((a) => a.charId)
          if (ids.length > 0) {
            this.ma.presence = ids
            await putMaState({ ...this.ma })
          }
        }
      } finally {
        this.loading = false
      }
    },

    // 旁白与玩家角色的 AgentState 始终存在
    async ensureSystemAgents() {
      const worldId = this.worldId
      if (!worldId) return
      if (!this.agents.some((a) => a.charId === NARRATOR_ID)) {
        const a = createAgent(worldId, NARRATOR_ID, '旁白', { isNarrator: true, present: true })
        await putAgent(a)
        this.agents.push(a)
      }
      if (!this.agents.some((a) => a.charId === PLAYER_ID)) {
        const a = createAgent(worldId, PLAYER_ID, '你', { isPlayer: true, present: true })
        await putAgent(a)
        this.agents.push(a)
      }
    },

    // 从世界书同步角色名册：为已分配的 NPC 补齐名称（条目改名后跟随）
    async syncRoster(world: World) {
      const worldId = this.worldId
      if (!worldId) return
      const chars = (world.lorebook ?? []).filter((e): e is LoreEntry => e.isCharacter === true)
      const byId = new Map(chars.map((c) => [c.id, c]))
      for (const a of this.agents) {
        if (a.charId === NARRATOR_ID || a.charId === PLAYER_ID) continue
        const entry = byId.get(a.charId)
        if (!entry) continue
        const name = (entry.title ?? '').trim() || a.name
        if (name !== a.name) {
          a.name = name
          await putAgent(a)
        }
      }
    },

    // 分配为独立智能体：以世界书里的 persona/memory 作为初始值
    async assign(entry: LoreEntry) {
      const worldId = this.worldId
      if (!worldId) return
      if (this.agents.some((a) => a.charId === entry.id)) return
      const name = (entry.title ?? '').trim() || '无名者'
      const agent = createAgent(worldId, entry.id, name, {
        privatePersona: '',
        memory: (entry.memory ?? '').trim(),
        lastSeenDay: this.ma?.clockDay,
      })
      await putAgent(agent)
      this.agents.push(agent)
      // 新分配的角色默认在场，否则导演会认为他不在而永远不选他
      if (this.ma && !this.ma.presence.includes(entry.id)) {
        this.ma.presence.push(entry.id)
        await this.persistMa()
      }
    },

    // 取消分配（会丢弃该 NPC 的私有记忆，需调用方二次确认）
    async unassign(charId: string) {
      const worldId = this.worldId
      if (!worldId) return
      if (charId === NARRATOR_ID || charId === PLAYER_ID) return
      await deleteAgent(worldId, charId)
      this.agents = this.agents.filter((a) => a.charId !== charId)
      if (this.ma) {
        this.ma.presence = this.ma.presence.filter((id) => id !== charId)
        await this.persistMa()
      }
    },

    // 玩家手动编辑（设定/记忆/在场等）：rev++ 使在途的异步写回失效
    async updateAgent(charId: string, patch: Partial<Pick<AgentState, 'name' | 'privatePersona' | 'memory' | 'memorySummary' | 'present' | 'lastSeenDay' | 'stance' | 'knownLore'>>) {
      const worldId = this.worldId
      if (!worldId) return
      const idx = this.agents.findIndex((a) => a.charId === charId)
      if (idx < 0) return
      const next: AgentState = {
        ...this.agents[idx],
        ...patch,
        rev: this.agents[idx].rev + 1,
        updatedAt: Date.now(),
      }
      await putAgent(next)
      this.agents[idx] = next
    },

    // 重新从世界书导入公开人设/记忆（仅覆盖 memory 初始值，不动 privatePersona）
    async clearMemory(charId: string) {
      await this.updateAgent(charId, { memory: '', memorySummary: '' })
    },

    async persistMa() {
      if (!this.ma) return
      this.ma.updatedAt = Date.now()
      await putMaState({ ...this.ma })
    },

    async patchMa(patch: Partial<MaState>) {
      if (!this.ma) return
      this.ma = { ...this.ma, ...patch, updatedAt: Date.now() }
      await putMaState({ ...this.ma })
    },

    // ===== 消息流 =====
    // 重设消息窗口：只读数据库里最近 MA_MSG_WINDOW 条（打开冒险、每轮生成结束后调用）
    async loadWindow() {
      const worldId = this.worldId
      if (!worldId) return
      this.messages = await listRecentMessages(worldId, MA_MSG_WINDOW)
      await this.refreshTotal()
    },

    // 同步真实总条数（窗口化后 messages.length 不再等于总条数）
    async refreshTotal() {
      const worldId = this.worldId
      if (!worldId) return
      this.msgTotal = await countMessages(worldId)
    },

    // 窗口超出上限时只保留最近 N 条（更早的仍留在数据库，可再向上加载）
    trimWindow() {
      if (this.messages.length > MA_MSG_WINDOW) this.messages = this.messages.slice(-MA_MSG_WINDOW)
    },

    // 向上加载更早的一页历史；返回实际加载条数
    // 注意：加载后窗口会临时超过 MA_MSG_WINDOW，下一次生成结束时才重新收窄
    async loadMoreHistory(limit = MA_MSG_WINDOW): Promise<number> {
      const worldId = this.worldId
      if (!worldId || this.messages.length === 0 || this.historyLoading) return 0
      const first = this.messages[0].seq
      if (first <= 0) return 0
      this.historyLoading = true
      try {
        const older = await listMessagesBefore(worldId, first, limit)
        if (older.length === 0) return 0
        this.messages = [...older, ...this.messages].sort((a, b) => a.seq - b.seq)
        return older.length
      } finally {
        this.historyLoading = false
      }
    },

    getNextSeq(): number {
      return this.messages.reduce((m, x) => Math.max(m, x.seq), -1) + 1
    },

    async appendMessage(input: Omit<StoryMessage, 'id' | 'seq' | 'createdAt'> & { seq?: number }): Promise<StoryMessage> {
      const msg: StoryMessage = {
        ...input,
        id: createId(),
        seq: input.seq ?? this.getNextSeq(),
        createdAt: Date.now(),
      } as StoryMessage
      await putMessage(msg)
      this.messages.push(msg)
      this.messages.sort((a, b) => a.seq - b.seq)
      // 每轮生成后窗口固定为最近 N 条
      this.trimWindow()
      await this.refreshTotal()
      return msg
    },

    // 重新加载消息（回退/导入后）
    async reloadMessages() {
      if (!this.worldId) return
      await this.loadWindow()
    },

    // ===== 按消息快照（长按回退/改写）=====
    // 视图层在新一轮开始前调用：只更新轮次与存档基线，不清空跨轮滚动快照
    async beginTurn(save?: SaveData) {
      this.turnId = createId()
      this.snapshotSave = save ? clone(save) : undefined
      await this.pruneSnapshots()
    },

    // 按设置「最大允许回退」滚动裁剪快照，仅保留最近 N 条
    async pruneSnapshots() {
      const worldId = this.worldId
      if (!worldId) return
      const max = Math.max(0, Math.min(100, Math.round(useSettingsStore().maMaxRollback)))
      const drop = Math.max(0, this.snapshots.length - max)
      if (drop === 0) return
      const keep = this.snapshots.slice(drop)
      await deleteMaSnapshotsBefore(worldId, keep[0]?.seq ?? Number.MAX_SAFE_INTEGER)
      this.snapshots = keep
    },

    // 每拍应用 patchSave 后由视图层同步最新存档，保证后续快照的 save 不滞后
    setSnapshotSave(save?: SaveData) {
      this.snapshotSave = save ? clone(save) : undefined
    },

    // 改写结束后补一次 patchSave 时，用最新存档刷新末尾快照（= 改写后的消息之前）
    async refreshLastSnapshotSave() {
      const last = this.snapshots[this.snapshots.length - 1]
      if (!last || !this.snapshotSave) return
      const updated: MaMessageSnapshot = { ...last, save: clone(this.snapshotSave) }
      await putMaSnapshot(updated)
      this.snapshots[this.snapshots.length - 1] = updated
    },

    async clearSnapshots(worldId?: string) {
      const wid = worldId ?? this.worldId
      if (wid) await clearMaSnapshots(wid)
      if (!worldId || worldId === this.worldId) this.snapshots = []
    },

    // 冒险导入：写入快照并按当前设置裁剪
    async importSnapshots(snaps: MaMessageSnapshot[]) {
      for (const s of snaps) await putMaSnapshot(s)
      this.snapshots = [...snaps].sort((a, b) => a.seq - b.seq)
      this.turnId = this.snapshots[this.snapshots.length - 1]?.turnId ?? ''
      await this.pruneSnapshots()
    },

    // 在每条消息写入前的第一个写操作之前拍快照
    async captureMessageSnapshot() {
      const worldId = this.worldId
      const ma = this.ma
      if (!worldId || !ma) return
      if (useSettingsStore().maMaxRollback <= 0) return
      const world = useWorldStore().currentWorld
      if (!this.turnId) this.turnId = createId()
      const snap: MaMessageSnapshot = {
        id: createId(),
        worldId,
        turnId: this.turnId,
        seq: this.getNextSeq(),
        ma: clone(ma),
        agents: clone(this.agents),
        lorebook: world && Array.isArray(world.lorebook) ? clone(world.lorebook) : undefined,
        save: this.snapshotSave ? clone(this.snapshotSave) : undefined,
        createdAt: Date.now(),
      }
      await putMaSnapshot(snap)
      this.snapshots.push(snap)
      this.snapshots.sort((a, b) => a.seq - b.seq)
      await this.pruneSnapshots()
    },

    // 恢复某个快照对应的完整状态；返回该快照的存档供视图层恢复 adventure.currentSave
    async applySnapshot(snap: MaMessageSnapshot, keep: StoryMessage[]): Promise<SaveData | undefined> {
      const worldId = this.worldId
      if (!worldId) return undefined
      this.maEpoch += 1 // 作废在途的异步压缩等写回
      if (snap.lorebook !== undefined) {
        await useWorldStore().updateWorld(worldId, { lorebook: clone(snap.lorebook) })
      }
      await this.restoreSnapshot(worldId, clone(snap.ma), clone(snap.agents), clone(keep))
      this.snapshotSave = snap.save ? clone(snap.save) : undefined
      return snap.save ? clone(snap.save) : undefined
    },

    // 回退到「消息 seq 之后」（即下一条消息之前的快照 seq+1）
    async rollbackToSnapshot(seq: number): Promise<SaveData | undefined> {
      const snap = this.snapshots.find((s) => s.seq === seq)
      if (!snap || !this.worldId) return undefined
      // 内存只有最近一窗消息，落盘要用数据库全量（否则会误删更早的历史）
      const all = await listMessages(this.worldId)
      const keep = all.filter((m) => m.seq < seq)
      const save = await this.applySnapshot(snap, keep)
      await deleteMaSnapshotsFrom(this.worldId, seq)
      this.snapshots = this.snapshots.filter((s) => s.seq < seq)
      return save
    },

    // 改写消息 seq：恢复到该消息之前 → 一次改写调用同步存储 → 以原 seq 写入新文本
    // onRestoreSave：由视图层在调用 AI 前先把存档恢复到快照基线（避免 store 间循环依赖）
    async rewriteMessage(
      seq: number,
      newText: string,
      onRestoreSave?: (save?: SaveData) => Promise<void>,
    ): Promise<{ ok: boolean; save?: SaveData }> {
      const snap = this.snapshots.find((s) => s.seq === seq)
      const msg = this.messages.find((m) => m.seq === seq)
      const worldId = this.worldId
      const world = useWorldStore().currentWorld
      if (!snap || !msg || !worldId || !world) return { ok: false }
      const trimmed = newText.trim()
      if (!trimmed) return { ok: false }
      this.turnLoading = true
      this.error = null
      // 备份内存状态：AI 改写失败时完整恢复，保证原消息与快照绝不丢失
      const backup = {
        ma: this.ma ? clone(this.ma) : null,
        agents: clone(this.agents),
        messages: clone(this.messages),
        snapshots: clone(this.snapshots),
        snapshotSave: this.snapshotSave ? clone(this.snapshotSave) : undefined,
        turnId: this.turnId,
        lorebook: world.lorebook ? clone(world.lorebook) : undefined,
      }
      const restoreMemory = () => {
        this.ma = backup.ma
        this.agents = backup.agents
        this.messages = backup.messages
        this.snapshots = backup.snapshots
        this.snapshotSave = backup.snapshotSave
        this.turnId = backup.turnId
        world.lorebook = backup.lorebook
      }
      try {
        // 1. 仅在内存中回退到该消息之前，用于构造改写提示；落盘留到 AI 成功之后
        this.ma = clone(snap.ma)
        this.agents = clone(snap.agents)
        this.messages = this.messages.filter((m) => m.seq < seq)
        this.snapshotSave = snap.save ? clone(snap.save) : undefined
        if (snap.lorebook !== undefined) world.lorebook = clone(snap.lorebook)

        // 2. 按消息类型做一次改写调用（路人与玩家输入无需调用 AI）
        const ma = this.ma
        const st = useSettingsStore()
        const clockTextNow = ma ? clockText(ma.clockDay, ma.clockMinute) : ''
        const base = {
          worldName: world.name,
          clockText: clockTextNow,
          oldText: msg.text,
          newText: trimmed,
          sceneState: ma?.sceneState ?? '',
          sceneAsOfSeq: ma?.sceneAsOfSeq ?? 0,
          recent: '',
          lore: '',
        }
        let narratorRes: Omit<NarratorResult, 'narration'> | null = null
        let actorRes: { memoryAppend: string[]; memoryRemove: string[]; stance: string } | null = null
        let expired: Secret[] = []
        if (msg.speakerId === NARRATOR_ID) {
          expired = (ma?.secrets ?? []).filter(
            (s) => s.status === 'pending' && s.expiresAtDay !== undefined && (ma?.clockDay ?? 1) > s.expiresAtDay,
          )
          narratorRes = await generateMaNarratorRewrite(
            {
              ...base,
              lore: this.loreFor(NARRATOR_ID, ''),
              recent: this.recentText(12),
              secrets: ma?.secrets ?? [],
              expiredSecrets: expired,
              presence: [
                ...(ma?.presence ?? []).map((id) => ({ id, name: this.agents.find((a) => a.charId === id)?.name ?? id })),
                { id: PLAYER_ID, name: this.player?.name ?? '你' },
              ],
              extra:
                [
                  buildMaNarratorRules(
                    { eventFrequency: st.eventFrequency, difficulty: st.difficulty, narrativeDetail: st.narrativeDetail },
                    st.narrativeSpeed,
                  ),
                  bannedPrompt(ma?.bannedEvents ?? []),
                ]
                  .filter((x) => !!x)
                  .join('\n\n') || undefined,
            },
            st.config,
          )
        } else if (msg.speakerId !== CROWD_ID && msg.speakerId !== PLAYER_ID) {
          const agent = this.agents.find((a) => a.charId === msg.speakerId)
          const entry = (world.lorebook ?? []).find((e) => e.id === msg.speakerId)
          if (agent) {
            actorRes = await generateMaActorRewrite(
              {
                ...base,
                recent: this.recentText(14, msg.speakerId),
                lore: this.loreFor(msg.speakerId, this.recentText(6, msg.speakerId)),
                name: agent.name,
                publicPersona: (entry?.persona ?? entry?.content ?? '').trim(),
                privatePersona: agent.privatePersona,
                memorySummary: agent.memorySummary ?? '',
                memory: agent.memory,
                stance: agent.stance ?? '',
                extra: bannedPrompt(ma?.bannedEvents ?? []),
              },
              st.config,
            )
          }
        }

        // 3. AI 成功后才落盘回退并裁掉失效快照（keep 用数据库全量，避免丢掉窗口外的历史）
        const allForKeep = await listMessages(worldId)
        const save = await this.applySnapshot(snap, allForKeep.filter((m) => m.seq < seq))
        await onRestoreSave?.(save)
        await deleteMaSnapshotsFrom(worldId, seq)
        this.snapshots = this.snapshots.filter((s) => s.seq < seq)
        await this.captureMessageSnapshot() // 改写前的状态（seq）

        // 4. 以原 seq 写入改写后的消息（knows 沿用原值）
        const newMsg = await this.appendMessage({
          worldId,
          speakerId: msg.speakerId,
          speakerName: msg.speakerName,
          text: trimmed,
          knows: msg.knows,
          appliedTo: [],
          meta: msg.meta,
          edited: true,
          turnId: this.turnId,
          seq,
        })

        // 5. 同步该消息负责的存储层
        if (narratorRes) {
          await this.applyNarratorEffects(narratorRes, world, expired, newMsg.seq)
        } else if (actorRes) {
          await this.applyActorMemory(
            msg.speakerId,
            actorRes.memoryRemove,
            actorRes.memoryAppend,
            actorRes.stance,
          )
        } else if (msg.speakerId === CROWD_ID) {
          // 路人消息流是它唯一影响下文的记录：只改文本，同步 lastSpeakerId 即可
          if (this.ma) this.ma.lastSpeakerId = CROWD_ID
        } else if (msg.speakerId === PLAYER_ID) {
          this.replayPlayerInputEffects()
        }
        if (this.ma) await this.persistMa()
        await this.captureMessageSnapshot() // 改写后消息之前（seq+1）
        return { ok: true, save }
      } catch (e) {
        restoreMemory()
        this.error = errorMessage(e, useSettingsStore().devMode)
        return { ok: false }
      } finally {
        this.turnLoading = false
      }
    },

    // 复现玩家输入消息带来的本地副作用（时钟、发言者、战斗序）
    replayPlayerInputEffects() {
      const ma = this.ma
      if (!ma) return
      this.advanceClockLocal(2)
      ma.lastSpeakerId = PLAYER_ID
      const c0 = ma.combat
      if (c0?.active && c0.order[c0.index] === PLAYER_ID) {
        c0.index += 1
        if (c0.index >= c0.order.length) {
          c0.index = 0
          c0.round += 1
        }
      }
    },

    // NPC / 玩家角色的记忆增量写回（常规调用与改写调用共用）
    async applyActorMemory(charId: string, memoryRemove: string[], memoryAppend: string[], stance?: string) {
      const agent = this.agents.find((a) => a.charId === charId)
      const ma = this.ma
      if (!agent || !ma) return
      let memory = agent.memory
      const removes = memoryRemove.filter((x) => !!x.trim())
      if (removes.length > 0) {
        memory = memory
          .split('\n')
          .filter((line) => !line.trim() || !removes.some((r) => line.includes(r)))
          .join('\n')
      }
      for (const item of memoryAppend) {
        if (!item.trim()) continue
        if (memory.includes(item.trim())) continue
        memory = memory ? `${memory}\n${item.trim()}` : item.trim()
      }
      await this.updateAgent(charId, {
        memory,
        lastSeenDay: ma.clockDay,
        present: true,
        ...(stance ? { stance } : {}),
      })
    },

    // 旁白存储效果写回（常规调用与改写调用共用）
    async applyNarratorEffects(res: Omit<NarratorResult, 'narration'>, world: World, expired: Secret[], narrationSeq?: number) {
      const ma = this.ma
      if (!ma) return
      const st = useSettingsStore()
      const epoch = this.maEpoch
      if (narrationSeq !== undefined) ma.sceneAsOfSeq = narrationSeq
      if (res.sceneState) ma.sceneState = res.sceneState
      if (res.eventType) ma.eventType = res.eventType
      // 清理请求已随本轮下发，无论模型是否全部照做都不再重复下发
      if ((ma.pendingPurge?.length ?? 0) > 0) ma.pendingPurge = []
      this.pendingOnce = ''
      // 旁白是世界书更新的唯一写入者：合并 loreUpdates（含 access / revealTo）
      if (res.loreUpdates && res.loreUpdates.length > 0) {
        const updates = normalizeLorebook(res.loreUpdates)
        if (updates.length > 0) {
          const book = Array.isArray(world.lorebook) ? world.lorebook : []
          const merged = mergeLoreUpdates(book, updates)
          if (merged) {
            await useWorldStore().updateWorld(world.id, { lorebook: merged })
            const titles = new Set(updates.map((u) => (u.title ?? '').trim()).filter(Boolean))
            void compressDualEntries(world.id, titles, st.config, () => this.maEpoch !== epoch).catch(() => {})
          }
        }
      }
      // 伏笔处置即移除（重要的事已由旁白写进 loreUpdates）；过期的若旁白没处置也一并移除
      const handled = new Set<string>(res.secretUpdates.map((u) => u.id))
      for (const s of expired) handled.add(s.id)
      if (handled.size > 0) ma.secrets = ma.secrets.filter((s) => !handled.has(s.id))
      for (const n of res.newSecrets) {
        const sec: Secret = {
          id: createId(),
          text: n.text,
          trigger: n.trigger,
          expiresAtDay: n.expiresAtDay,
          status: 'pending',
        }
        ma.secrets.push(sec)
      }
      if (res.combat?.order && res.combat.order.length > 0) {
        const known = new Set(this.agents.map((a) => a.charId))
        const order = res.combat.order.filter((id) => known.has(id))
        if (order.length > 0) ma.combat = { active: true, round: 1, order, index: 0 }
      }
      if (res.combat?.end) ma.combat = undefined
      if (res.presence && res.presence.length > 0) {
        ma.presence = res.presence.filter((id) => id !== PLAYER_ID && id !== NARRATOR_ID && id !== CROWD_ID)
      }
      if (res.patchSave && Object.keys(res.patchSave).length > 0) {
        ma.pendingSavePatch = { ...(ma.pendingSavePatch ?? {}), ...res.patchSave }
      }
      this.advanceClockLocal(res.timeAdvanceMinutes)
      ma.narratorIdle = 0
      await this.persistMa()
    },

    // ===== 并发安全的写回（异步压缩/摘要必须带 baseRev）=====
    async safeWriteAgent(
      charId: string,
      baseRev: number,
      patch: Partial<Pick<AgentState, 'memory' | 'memorySummary' | 'privatePersona' | 'present' | 'lastSeenDay'>>,
    ): Promise<boolean> {
      const idx = this.agents.findIndex((a) => a.charId === charId)
      if (idx < 0) return false
      const cur = this.agents[idx]
      // 已被回退/手动编辑/其它写回更新过 → 丢弃本次结果，避免覆盖新状态
      if (cur.rev !== baseRev) return false
      const next: AgentState = { ...cur, ...patch, rev: cur.rev + 1, updatedAt: Date.now() }
      await putAgent(next)
      this.agents[idx] = next
      return true
    },

    // 记忆/设定超阈值时压缩（异步、带 rev 与 epoch 校验；失败静默）
    async compressAgentIfNeeded(charId: string): Promise<void> {
      const world = useWorldStore().currentWorld
      const st = useSettingsStore()
      const agent = this.agents.find((a) => a.charId === charId)
      if (!world || !agent) return
      // 世界已切换（异步压缩在途）：丢弃，避免用错世界名或写错世界
      if (world.id !== agent.worldId) return
      if (agent.charId === NARRATOR_ID || agent.charId === CROWD_ID) return
      const epoch = this.maEpoch

      // 1) 记忆压缩：保留近期原文，更早内容并入摘要
      const memThreshold = st.maMemoryThreshold
      if (memThreshold > 0 && agent.memory.length > memThreshold) {
        const baseRev = agent.rev
        try {
          const res = await compressAgentMemory(
            world.name,
            agent.name,
            agent.memorySummary ?? '',
            agent.memory,
            memThreshold,
            st.config,
          )
          const lines = agent.memory.split('\n').map((l) => l.trim()).filter(Boolean)
          const kept = lines.slice(res.keepFrom).join('\n')
          // res.summary 已是合并后的完整摘要，直接替换（拼接会越滚越长）
          const summary = res.summary.trim() || (agent.memorySummary ?? '')
          // 长期影响提升进设定，避免"和某人成了朋友"被压进摘要后淡出
          const persona = res.promote.trim()
            ? [agent.privatePersona, res.promote.trim()].filter((x) => !!x).join('\n')
            : agent.privatePersona
          if (kept.length < agent.memory.length && this.maEpoch === epoch) {
            await this.safeWriteAgent(charId, baseRev, {
              memory: kept,
              memorySummary: summary,
              privatePersona: persona,
            })
          }
        } catch (err) {
          console.warn('[ma] 记忆压缩失败（已忽略）', err)
        }
      }

      // 2) 设定压缩：仅在明显超长时触发，且只去冗余
      const fresh = this.agents.find((a) => a.charId === charId)
      const personaThreshold = st.maPersonaThreshold
      if (!fresh || personaThreshold <= 0 || fresh.privatePersona.length <= personaThreshold) return
      const baseRev = fresh.rev
      try {
        const compressed = await compressAgentPersona(world.name, fresh.name, fresh.privatePersona, st.config)
        if (compressed && compressed.length < fresh.privatePersona.length && this.maEpoch === epoch) {
          await this.safeWriteAgent(charId, baseRev, { privatePersona: compressed })
        }
      } catch (err) {
        console.warn('[ma] 设定压缩失败（已忽略）', err)
      }
    },

    // ===== 回合核心 =====

    computeKnows(): string[] {
      return [...new Set([PLAYER_ID, ...(this.ma?.presence ?? [])])]
    },

    advanceClockLocal(minutes: number) {
      const ma = this.ma
      if (!ma || !Number.isFinite(minutes) || minutes <= 0) return
      let m = ma.clockMinute + Math.round(minutes)
      let d = ma.clockDay
      while (m >= DAY_MINUTES) {
        m -= DAY_MINUTES
        d += 1
      }
      ma.clockMinute = m
      ma.clockDay = d
    },

    // 最近消息的机械拼接（不依赖 AI，永远最新）；给角色视角标注「点名 / 低声限定受众」
    recentText(limit = 14, viewer?: string): string {
      const list = this.messages
        .filter((m) => !viewer || m.knows.includes(viewer) || m.speakerId === viewer)
        .slice(-limit)
      const viewerName = viewer ? (this.agents.find((a) => a.charId === viewer)?.name ?? '') : ''
      const fullAudience = new Set([PLAYER_ID, ...(this.ma?.presence ?? [])])
      return list
        .map((m) => {
          const t = m.meta ? `[第${m.meta.day}天]` : ''
          const tags: string[] = []
          if (viewer && m.speakerId !== viewer) {
            // knows 小于当前在场集合（且不含旁白/观众以外的角色）＝只对部分人说的悄悄话
            if (m.knows.length < fullAudience.size && m.knows.some((id) => fullAudience.has(id))) {
              tags.push('压低声音，只让部分人听见')
            }
            if (viewerName && m.text.includes(viewerName)) tags.push('点名了你')
          }
          const tag = tags.length ? `（${tags.join('；')}）` : ''
          return `${t}${m.speakerName}${tag}：${m.text}`
        })
        .join('\n')
    },

    activeNames(): string[] {
      const ma = this.ma
      if (!ma) return []
      return ma.presence
        .map((id) => this.agents.find((a) => a.charId === id)?.name ?? '')
        .filter(Boolean)
    },

    loreFor(viewerCharId: string, context: string): string {
      const world = useWorldStore().currentWorld
      if (!world) return ''
      const st = useSettingsStore()
      // 该角色的"应当知道的世界书条目标题"白名单（优化人设时配置）
      const knownLore = this.agents.find((a) => a.charId === viewerCharId)?.knownLore
      // 旁白需要看到全部秘密，给它更大的预算与条数；角色按常规预算
      const isNarrator = viewerCharId === NARRATOR_ID
      const budget = isNarrator ? Math.round(st.loreBudget * 1.5) : st.loreBudget
      const limit = isNarrator ? Math.max(world.loreLimit ?? 15, 24) : world.loreLimit
      return buildLoreInjection(
        world,
        context,
        this.ma?.sceneValue,
        this.activeNames(),
        { loreLimit: limit, loreBudget: budget, linkBudget: st.linkBudget },
        viewerCharId,
        knownLore,
      )
    },

    // 最近一条消息是否意味着"世界事实"发生变化（移动/战斗/时间跳跃等），需要旁白介入。
    // 无消息时返回 false：首次旁白由 sceneState 为空触发，避免刚刚旁白完又重复调用。
    worldFactChanged(): boolean {
      const last = this.messages[this.messages.length - 1]
      if (!last) return false
      if (last.speakerId === NARRATOR_ID) return false
      return /(前往|动身|离开|进入|抵达|到达|回到|走出|走进|推开|拔剑|开火|攻击|倒下|昏迷|醒来|天亮|天黑|第二天|次日)/.test(
        last.text,
      )
    },

    needNarrator(): boolean {
      const ma = this.ma
      if (!ma) return false
      const st = useSettingsStore()
      const interval = ma.heartbeatInterval ?? st.maNarratorHeartbeat
      if (!ma.sceneState.trim()) return true
      if (ma.narratorIdle >= interval) return true
      // 战斗中由导演逐拍决定"要不要插旁白"，不再用关键词触发，否则每一击都会拉一次旁白
      if (ma.combat?.active) return false
      if (this.worldFactChanged()) return true
      if (ma.secrets.some((s) => s.status === 'pending' && s.expiresAtDay !== undefined && ma.clockDay > s.expiresAtDay)) return true
      return false
    },

    // 本地打分（仅 hybrid 档使用）：所有角色（含玩家角色）统一规则，不做任何特判
    rankCandidates(): Array<{ id: string; name: string; score: number }> {
      const ma = this.ma
      if (!ma) return []
      const msgs = this.messages
      const last = msgs[msgs.length - 1]
      const lastSeq = last?.seq ?? 0
      const out: Array<{ id: string; name: string; score: number }> = []
      for (const a of this.agents) {
        if (a.charId === NARRATOR_ID) continue
        const present = a.charId === PLAYER_ID || ma.presence.includes(a.charId)
        const called = !!(last && a.name && last.text.includes(a.name))
        if (!present && !called) continue
        let score = present ? 60 : -50
        if (called) score += 100
        if (last && last.speakerId !== a.charId && last.knows.includes(a.charId)) score += 80
        const lastSpoke = [...msgs].reverse().find((m) => m.speakerId === a.charId)
        const idle = lastSpoke ? lastSeq - lastSpoke.seq : 12
        score += Math.min(idle, 12) * 3
        if (a.charId === ma.lastSpeakerId) score -= 999
        out.push({ id: a.charId, name: a.name, score })
      }
      return out.sort((x, y) => y.score - x.score)
    },

    // 调度档位：solo 仅在恰好 1 名 NPC 时生效，否则回落 director
    resolveDispatchMode(): 'director' | 'hybrid' | 'solo' {
      const mode = useSettingsStore().maDispatchMode
      if (mode === 'solo' && this.npcs.length !== 1) return 'director'
      return mode
    },

    // 最近一次"角色级"发言者（跳过旁白与路人），用于一对一档的轮转基准。
    // 若直接用 lastSpeakerId，旁白心跳插一句后就变成"NPC 连说两次"。
    lastActorId(): string | null {
      for (let i = this.messages.length - 1; i >= 0; i--) {
        const id = this.messages[i].speakerId
        if (id !== NARRATOR_ID && id !== CROWD_ID) return id
      }
      return null
    },

    // 每个角色"距上次开口多少条消息"，用于名册
    idleOf(charId: string): number {
      const msgs = this.messages
      if (msgs.length === 0) return 0
      const lastSeq = msgs[msgs.length - 1].seq
      const lastSpoke = [...msgs].reverse().find((m) => m.speakerId === charId)
      return lastSpoke ? lastSeq - lastSpoke.seq : msgs.length
    },

    // 场外可入场人物：世界书里未分配的人物中，被场景/最近对话提到的优先
    offstageActors(world: World): Array<{ name: string; brief: string }> {
      const assigned = new Set(this.agents.map((a) => a.charId))
      const text = `${this.ma?.sceneState ?? ''}\n${this.recentText(12)}`
      const list = (world.lorebook ?? []).filter(
        (e) => e.isCharacter === true && !e.hidden && !assigned.has(e.id) && e.access?.mode !== 'secret',
      )
      const mentioned = list.filter((e) => {
        const t = (e.title ?? '').trim()
        return t.length > 0 && text.includes(t)
      })
      const picked = mentioned.length > 0 ? mentioned : list
      return picked.slice(0, 6).map((e) => ({
        name: (e.title ?? '').trim() || '无名者',
        brief: ((e.persona ?? e.content ?? '').split('\n')[0] ?? '').slice(0, 40),
      }))
    },

    // 调导演：对称名册（不出现"玩家"标签），战斗时 restricted 限定本轮可行动者
    async askDirector(
      world: World,
      config: ReturnType<typeof useSettingsStore>['config'],
      restricted?: string[],
    ): Promise<DispatchResult> {
      const ma = this.ma
      if (!ma) return { next: CROWD_ID }
      const roster = this.agents
        .filter((a) => a.charId !== NARRATOR_ID)
        .map((a) => {
          const entry = (world.lorebook ?? []).find((x) => x.id === a.charId)
          const persona = a.charId === PLAYER_ID ? a.privatePersona : (entry?.persona ?? entry?.content ?? '')
          return {
            id: a.charId,
            name: a.name,
            brief: (persona.split('\n')[0] ?? '').slice(0, 40),
            stance: a.stance ?? '',
            present: a.charId === PLAYER_ID || ma.presence.includes(a.charId),
            idleBeats: this.idleOf(a.charId),
          }
        })
      const combat = ma.combat?.active
        ? {
            round: ma.combat.round,
            order: ma.combat.order.map((id) => ({
              id,
              name: this.agents.find((a) => a.charId === id)?.name ?? id,
            })),
            currentId: restricted?.[0] ?? ma.combat.order[ma.combat.index] ?? '',
          }
        : undefined

      try {
        const res = await generateDirector(
          {
            worldName: world.name,
            clockText: clockText(ma.clockDay, ma.clockMinute),
            sceneState: ma.sceneState,
            sceneAsOfSeq: ma.sceneAsOfSeq,
            eventType: ma.eventType ?? '',
            recent: this.recentText(12),
            roster,
            offstage: this.offstageActors(world),
            // 路人不在 agents 名册里：从最后一条消息取称呼，方便导演判断是否换人
            lastSpeakerName:
              ma.lastSpeakerId === CROWD_ID
                ? [...this.messages].reverse().find((m) => m.speakerId === CROWD_ID)?.speakerName ?? ''
                : this.agents.find((a) => a.charId === ma.lastSpeakerId)?.name ?? '',
            combat,
          },
          config,
        )
        const allowed = new Set<string>([...this.agents.map((a) => a.charId), NARRATOR_ID, CROWD_ID])
        const next = allowed.has(res.next) ? res.next : ''
        // 战斗中只接受"本轮轮到者"或旁白
        const finalNext = restricted && restricted.length > 0
          ? next === NARRATOR_ID
            ? NARRATOR_ID
            : restricted[0]
          : next
        return {
          next: finalNext || restricted?.[0] || this.rankCandidates()[0]?.id || CROWD_ID,
          focus: res.focus,
          presence: res.presence,
          combatStart: res.combatStart,
          combatEnd: res.combatEnd,
        }
      } catch (e) {
        // 不静默吞掉 API 错误：调度失败时既提示用户，也保留本地打分兜底
        console.error('[ma] 导演调用失败，回退本地打分', e)
        this.error = errorMessage(e, useSettingsStore().devMode)
        const fallback = restricted?.[0] ?? this.rankCandidates()[0]?.id ?? CROWD_ID
        return { next: fallback }
      }
    },

    async chooseNext(
      world: World,
      config: ReturnType<typeof useSettingsStore>['config'],
    ): Promise<DispatchResult> {
      const ma = this.ma
      if (!ma) return { next: CROWD_ID }
      const mode = this.resolveDispatchMode()

      // 战斗：按回合序轮转（各档位一致），导演只决定"要不要插旁白"
      if (ma.combat?.active) {
        const c = ma.combat
        const currentId = c.order[c.index] ?? c.order[0]
        if (!currentId) return { next: CROWD_ID }
        return await this.askDirector(world, config, [currentId])
      }

      // 一对一：固定 NPC ↔ 玩家轮转，不调导演、不调路人
      if (mode === 'solo' && this.npcs.length === 1) {
        const only = this.npcs[0]
        return { next: this.lastActorId() === only.charId ? PLAYER_ID : only.charId }
      }

      // hybrid：本地分差足够大时直接决定（省一次请求）
      if (mode === 'hybrid') {
        const ranked = this.rankCandidates()
        if (ranked.length === 1) return { next: ranked[0].id }
        if (ranked.length > 1 && ranked[0].score - ranked[1].score >= 30) return { next: ranked[0].id }
      }

      const res = await this.askDirector(world, config)
      // 兜底：模型可能忽略"不要连选"的规则，刚说完的人不该立刻再说（玩家也不例外）
      // 路人不适用：连续两次 __crowd__ 完全可能是两位不同的路人（focus 不同）
      if (res.next && res.next !== CROWD_ID && res.next === ma.lastSpeakerId) {
        const alt = this.rankCandidates().find((r) => r.id !== ma.lastSpeakerId)
        if (alt) return { ...res, next: alt.id }
        return { ...res, next: NARRATOR_ID }
      }
      return res
    },

    async runNarrator(world: World, opts: { combatStart?: boolean } = {}) {
      const ma = this.ma
      if (!ma) return
      const st = useSettingsStore()
      const expired = ma.secrets.filter(
        (s) => s.status === 'pending' && s.expiresAtDay !== undefined && ma.clockDay > s.expiresAtDay,
      )
      const res = await generateNarration(
        {
          worldName: world.name,
          sceneState: ma.sceneState,
          sceneAsOfSeq: ma.sceneAsOfSeq,
          eventType: ma.eventType ?? '',
          recent: this.recentText(12),
          lore: this.loreFor(NARRATOR_ID, ''),
          clockText: clockText(ma.clockDay, ma.clockMinute),
          secrets: ma.secrets,
          expiredSecrets: expired,
          // 在场者列表要包含玩家，否则旁白无法把秘密揭示给玩家（revealTo 需要用 __player__）
          presence: [
            ...ma.presence.map((id) => ({ id, name: this.agents.find((a) => a.charId === id)?.name ?? id })),
            { id: PLAYER_ID, name: this.player?.name ?? '你' },
          ],
          narrationMax: st.config.narrationMax ?? 500,
          combatStart: opts.combatStart === true,
          extra:
            [
              buildMaNarratorRules(
                { eventFrequency: st.eventFrequency, difficulty: st.difficulty, narrativeDetail: st.narrativeDetail },
                st.narrativeSpeed,
              ),
              bannedPrompt(ma.bannedEvents),
              purgeInstruction(ma.pendingPurge ?? []),
              this.pendingOnce,
            ]
              .filter((x) => !!x)
              .join('\n\n') || undefined,
        },
        st.config,
        (delta) => this.onStreamMessage({ speakerId: NARRATOR_ID, speakerName: '旁白', delta }),
      )

      let narrationSeq: number | undefined
      if (res.narration) {
        await this.captureMessageSnapshot()
        const msg = await this.appendMessage({
          worldId: world.id,
          speakerId: NARRATOR_ID,
          speakerName: '旁白',
          text: res.narration,
          knows: [...new Set([PLAYER_ID, ...ma.presence])],
          appliedTo: [],
          meta: { day: ma.clockDay, minute: ma.clockMinute },
          turnId: this.turnId,
        })
        narrationSeq = msg.seq
        ma.lastSpeakerId = NARRATOR_ID
      }
      this.streamBubble = null
      await this.applyNarratorEffects(res, world, expired, narrationSeq)
    },

    async runCrowd(world: World, focus?: string) {
      const ma = this.ma
      if (!ma) return
      const st = useSettingsStore()
      const recent = this.recentText(8)
      const res = await generateCrowd(
        {
          worldName: world.name,
          sceneState: ma.sceneState,
          sceneAsOfSeq: ma.sceneAsOfSeq,
          recent,
          lore: this.loreFor(CROWD_ID, focus ? `${focus} ${recent}` : recent),
          clockText: clockText(ma.clockDay, ma.clockMinute),
          focus,
        },
        st.config,
        (delta) => this.onStreamMessage({ speakerId: CROWD_ID, speakerName: focus || '路人', delta }),
      )
      if (!res.speech) {
        this.streamBubble = null
        return
      }
      await this.captureMessageSnapshot()
      await this.appendMessage({
        worldId: world.id,
        speakerId: CROWD_ID,
        speakerName: res.name,
        text: res.speech,
        knows: [...new Set([PLAYER_ID, ...ma.presence])],
        appliedTo: [],
        meta: { day: ma.clockDay, minute: ma.clockMinute },
        turnId: this.turnId,
      })
      this.streamBubble = null
      ma.lastSpeakerId = CROWD_ID
      await this.persistMa()
    },

    async runNpc(charId: string, world: World) {
      const ma = this.ma
      const agent = this.agents.find((a) => a.charId === charId)
      if (!ma || !agent) return
      const st = useSettingsStore()
      const entry = (world.lorebook ?? []).find((e) => e.id === charId)
      const offlineDays = agent.lastSeenDay !== undefined ? ma.clockDay - agent.lastSeenDay : 0
      const res = await generateNpcSpeech(
        {
          worldName: world.name,
          name: agent.name,
          publicPersona: (entry?.persona ?? entry?.content ?? '').trim(),
          privatePersona: agent.privatePersona,
          memorySummary: agent.memorySummary ?? '',
          memory: agent.memory,
          stance: agent.stance ?? '',
          sceneState: ma.sceneState,
          sceneAsOfSeq: ma.sceneAsOfSeq,
          recent: this.recentText(14, charId),
          lore: this.loreFor(charId, this.recentText(6, charId)),
          clockText: clockText(ma.clockDay, ma.clockMinute),
          offlineDays: offlineDays > 0 ? offlineDays : undefined,
          extra:
            [buildMaActorDetailRule(st.narrativeDetail), bannedPrompt(ma.bannedEvents)]
              .filter((x) => !!x)
              .join('\n\n') || undefined,
        },
        st.config,
        (delta) => this.onStreamMessage({ speakerId: charId, speakerName: agent.name, delta }),
      )

      if (!res.speech) {
        this.streamBubble = null
        return
      }

      const audience = res.audience && res.audience.length > 0 ? res.audience : null
      // 快照须在一切写操作之前拍；记忆写回放到 appendMessage 之后，保证「消息前」状态干净
      await this.captureMessageSnapshot()
      await this.appendMessage({
        worldId: world.id,
        speakerId: charId,
        speakerName: agent.name,
        text: res.speech,
        knows: audience ? [...new Set([PLAYER_ID, ...audience])] : [...new Set([PLAYER_ID, ...ma.presence])],
        appliedTo: [],
        meta: { day: ma.clockDay, minute: ma.clockMinute },
        turnId: this.turnId,
      })
      await this.applyActorMemory(charId, res.memoryRemove, res.memoryAppend, res.stance)
      this.streamBubble = null
      ma.lastSpeakerId = charId
      this.advanceClockLocal(res.timeAdvanceMinutes)
      // 本轮开口的 NPC 视为在场
      if (!ma.presence.includes(charId)) ma.presence.push(charId)
      await this.persistMa()
    },

    // 玩家角色被调度到时调用：生成三个"可能的输出"（第一人称，与 NPC 同构），等待玩家选择或自行输入
    async runPlayer(world: World) {
      const ma = this.ma
      if (!ma) return
      const st = useSettingsStore()
      const agent = this.player
      try {
        const recent = this.recentText(10, PLAYER_ID)
        const res = await generatePlayerOptions(
          {
            worldName: world.name,
            playerName: agent?.name ?? '你',
            playerPersona: (agent?.privatePersona ?? '').trim(),
            playerMemory: agent?.memory ?? '',
            playerStance: agent?.stance ?? '',
            sceneState: ma.sceneState,
            sceneAsOfSeq: ma.sceneAsOfSeq,
            recent,
            lore: this.loreFor(PLAYER_ID, recent),
            clockText: clockText(ma.clockDay, ma.clockMinute),
            optionCount: st.optionCount || 3,
            extra:
              [buildMaActorDetailRule(st.narrativeDetail), bannedPrompt(ma.bannedEvents)]
                .filter((x) => !!x)
                .join('\n\n') || undefined,
          },
          st.config,
        )
        this.currentOptions = res.options
        if (agent && (res.memoryAppend.length > 0 || res.stance)) {
          let memory = agent.memory
          for (const item of res.memoryAppend) {
            if (item.trim() && !memory.includes(item.trim())) {
              memory = memory ? `${memory}\n${item.trim()}` : item.trim()
            }
          }
          await this.updateAgent(PLAYER_ID, {
            memory,
            ...(res.stance ? { stance: res.stance } : {}),
          })
        }
      } catch (e) {
        this.error = errorMessage(e, st.devMode)
      }
      await this.persistMa()
    },

    // 推进一拍；返回 true 表示已轮到玩家（自动推进应停止）
    // onAfterMessage：每条消息产生并写回存储后调用（视图层即时应用 patchSave，保证轮内快照不滞后）
    async beat(playerInput?: string, onAfterMessage?: () => Promise<void>): Promise<boolean> {
      const world = useWorldStore().currentWorld
      const ma = this.ma
      const st = useSettingsStore()
      if (!world || !ma || !world.multiAgent) return false
      const worldId = world.id
      this.error = null
      this.turnLoading = true
      try {
        // 1. 玩家输入入流
        const text = (playerInput ?? '').trim()
        if (text) {
          await this.captureMessageSnapshot()
          await this.appendMessage({
            worldId,
            speakerId: PLAYER_ID,
            speakerName: this.player?.name ?? '你',
            text,
            knows: this.computeKnows(),
            appliedTo: [],
            meta: { day: ma.clockDay, minute: ma.clockMinute },
            turnId: this.turnId,
          })
          this.replayPlayerInputEffects()
          if (onAfterMessage) await onAfterMessage()
        }

        // 2. 先问调度：同时得到下一个发言者、在场修正与战斗指令
        const dispatch = await this.chooseNext(world, st.config)
        if (this.worldId !== worldId) return false

        // 3. 先应用导演的在场修正 / 战斗结束，旁白再基于修正后的在场者判断（旁白的结论优先级更高，后写覆盖）
        if (dispatch.presence && dispatch.presence.length > 0) {
          ma.presence = dispatch.presence.filter((id) => id !== PLAYER_ID && id !== NARRATOR_ID && id !== CROWD_ID)
        }
        if (dispatch.combatEnd) {
          ma.combat = undefined
          if (ma.eventType === '战斗') ma.eventType = '对话'
        }

        // 4. 旁白：心跳 / 本拍就是旁白 / 战斗开场
        if (this.needNarrator() || dispatch.next === NARRATOR_ID || dispatch.combatStart) {
          await this.runNarrator(world, { combatStart: dispatch.combatStart === true })
          if (this.worldId !== worldId) return false
          if (onAfterMessage) await onAfterMessage()
        } else {
          ma.narratorIdle += 1
        }

        // 5. 执行
        if (dispatch.next === PLAYER_ID) {
          await this.runPlayer(world)
          if (onAfterMessage) await onAfterMessage()
          this.pendingPlayer = true
          return true
        }
        if (dispatch.next === NARRATOR_ID) {
          // 第 3 步已由旁白完成本拍
        } else if (dispatch.next === CROWD_ID) {
          await this.runCrowd(world, dispatch.focus)
        } else {
          await this.runNpc(dispatch.next, world)
        }
        if (onAfterMessage) await onAfterMessage()

        // 5. 战斗回合推进（仅当本拍确实是该回合角色行动）
        const c = ma.combat
        if (c?.active && dispatch.next === c.order[c.index]) {
          c.index += 1
          if (c.index >= c.order.length) {
            c.index = 0
            c.round += 1
          }
        }
        return false
      } catch (e) {
        this.error = errorMessage(e, st.devMode)
        return false
      } finally {
        this.streamBubble = null
        if (this.worldId === worldId && this.ma) {
          this.ma.beat += 1
          this.turnLoading = false
          await this.persistMa().catch(() => {})
          // 本轮发言的角色：异步检查记忆/设定是否需要压缩（不阻塞下一拍）
          const speaker = this.ma.lastSpeakerId
          if (speaker && speaker !== NARRATOR_ID && speaker !== CROWD_ID && speaker !== PLAYER_ID) {
            void this.compressAgentIfNeeded(speaker).catch(() => {})
          }
        }
      }
    },

    // 玩家发送 / 继续：走一拍后按设置自动推进若干拍
    // onBeatDone：每条消息写回后由视图层应用 pendingSavePatch 并同步 sceneValue，保证轮内快照的存档不滞后
    async submit(input?: string, onBeatDone?: () => Promise<void>) {
      const ma = this.ma
      if (!ma) return
      this.streamBubble = null
      this.pendingPlayer = false
      this.currentOptions = []
      this.pendingOnce = ''

      // 特殊指令：本地剥离；禁令先按回合递减，再加入本次新增
      const parsed = parseSpecialCommands(input ?? '')
      ma.bannedEvents = tickBanned(ma.bannedEvents ?? [])
      let text = parsed.text
      if (parsed.commands.length > 0) {
        const bans = parsed.commands.filter((c) => c.type === 'terminate').map((c) => c.arg).filter(Boolean)
        const once = parsed.commands.filter((c) => c.type !== 'terminate')
        for (const b of bans) {
          ma.bannedEvents = addBanned(ma.bannedEvents, b)
          ma.pendingPurge = [...new Set([...(ma.pendingPurge ?? []), b])]
        }
        this.pendingOnce = onceInstruction(once)
        await this.persistMa()
        // 只有指令、没有正文：只让旁白做一次清理，不推进角色
        if (!text) {
          const world = useWorldStore().currentWorld
          if (world && (bans.length > 0 || once.length > 0)) {
            this.turnLoading = true
            try {
              await this.runNarrator(world)
            } catch (e) {
              this.error = errorMessage(e, useSettingsStore().devMode)
            } finally {
              this.pendingOnce = ''
              this.turnLoading = false
            }
            if (onBeatDone) await onBeatDone()
            return
          }
          return
        }
      }

      const total = Math.max(1, Math.min(10, ma.autoAdvance ?? useSettingsStore().maAutoAdvance))
      this.beatsTotal = total
      this.beatsDone = 0

      let waiting = await this.beat(text || undefined, onBeatDone)
      this.beatsDone = 1
      let left = total - 1
      let emptyStraight = 0
      while (!waiting && left > 0) {
        const before = this.messages.length
        waiting = await this.beat(undefined, onBeatDone)
        this.beatsDone += 1
        left -= 1
        // 连续两拍没有任何消息产出时停止，避免空转烧 token
        emptyStraight = this.messages.length === before ? emptyStraight + 1 : 0
        if (emptyStraight >= 2) break
      }
      if (waiting) {
        // 轮到玩家：重新计数，等玩家输入
        this.beatsDone = 0
        this.beatsTotal = 0
      }
    },

    // 手动解除某条「终止事件」禁令
    async removeBanned(text: string) {
      const ma = this.ma
      if (!ma) return
      ma.bannedEvents = (ma.bannedEvents ?? []).filter((b) => b.text !== text)
      await this.persistMa()
    },

    async resetTurnState() {
      this.streamBubble = null
      this.pendingPlayer = false
      this.currentOptions = []
      this.beatsDone = 0
      this.beatsTotal = 0
      this.error = null
    },

    // 读档/导入：用快照整体替换多智能体状态
    async restoreSnapshot(worldId: string, maState: MaState, agents: AgentState[], messages: StoryMessage[]) {
      const existing = await listAgents(worldId)
      for (const a of existing) await deleteAgent(worldId, a.charId)
      for (const a of agents) await putAgent(a)
      await replaceMessages(worldId, messages)
      await putMaState(maState)
      this.worldId = worldId
      this.ma = maState
      this.agents = [...agents]
      this.messages = [...messages].sort((a, b) => a.seq - b.seq)
      // 落盘是全量，内存只保留最近一窗
      this.trimWindow()
      await this.refreshTotal()
      this.streamBubble = null
      this.pendingPlayer = false
      this.currentOptions = []
      this.beatsDone = 0
      this.beatsTotal = 0
      this.error = null
      await this.ensureSystemAgents()
    },

    // 重新开始：清空该世界的全部多智能体数据
    async clearAll() {
      const worldId = this.worldId
      if (!worldId) return
      const existing = await listAgents(worldId)
      for (const a of existing) await deleteAgent(worldId, a.charId)
      await replaceMessages(worldId, [])
      await deleteMaState(worldId)
      await clearMaSnapshots(worldId)
      this.snapshots = []
      this.turnId = ''
      this.ma = null
      this.agents = []
      this.messages = []
      this.msgTotal = 0
      this.streamBubble = null
      this.pendingPlayer = false
      this.currentOptions = []
      this.beatsDone = 0
      this.beatsTotal = 0
    },

    // 开局：把普通模式生成的开场白转成多智能体消息流的起点
    async seedOpening(input: { worldId: string; playerInput: string; narration: string; playerProfile: string }) {
      const ma = this.ma
      if (!ma) return
      if (this.messages.length > 0 || this.msgTotal > 0) return // 已有剧情，不重复播种
      await this.beginTurn(this.snapshotSave)
      if (input.playerInput.trim()) {
        await this.captureMessageSnapshot()
        await this.appendMessage({
          worldId: input.worldId,
          speakerId: PLAYER_ID,
          speakerName: this.player?.name ?? '你',
          text: input.playerInput.trim(),
          knows: [PLAYER_ID, ...(ma.presence ?? [])],
          appliedTo: [],
          meta: { day: ma.clockDay, minute: ma.clockMinute },
          turnId: this.turnId,
        })
      }
      if (input.narration.trim()) {
        await this.captureMessageSnapshot()
        const msg = await this.appendMessage({
          worldId: input.worldId,
          speakerId: NARRATOR_ID,
          speakerName: '旁白',
          text: input.narration.trim(),
          knows: [PLAYER_ID, ...(ma.presence ?? [])],
          appliedTo: [],
          meta: { day: ma.clockDay, minute: ma.clockMinute },
          turnId: this.turnId,
        })
        ma.sceneAsOfSeq = msg.seq
        ma.sceneState = input.narration.trim().slice(0, 1200)
        ma.lastSpeakerId = NARRATOR_ID
      }
      ma.beat = 1
      ma.narratorIdle = 0
      if (input.playerProfile.trim()) {
        await this.updateAgent(PLAYER_ID, { privatePersona: input.playerProfile.trim() })
      }
      await this.persistMa()
    },
  },
})
