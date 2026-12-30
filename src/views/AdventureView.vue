<script lang="ts">
// 模块级滚动位置：切换路由会销毁并重建 AdventureView，实例级变量会随之丢失，
// 因此必须放在模块作用域，才能在「切走→切回」时保留原位。
let savedAdventureScroll = 0
</script>

<script setup lang="ts">
import { computed, ref, watch, onMounted, onBeforeUnmount, onUnmounted, nextTick } from 'vue'
import { useAdventureStore } from '@/stores/adventure'
import { useWorldStore } from '@/stores/world'
import { useSettingsStore } from '@/stores/settings'
import { useMaStore, clockText } from '@/stores/multiagent'
import { PLAYER_ID, NARRATOR_ID } from '@/types'
import MaGuideModal from '@/components/MaGuideModal.vue'
import AdventureSettings from '@/components/AdventureSettings.vue'
import { playSceneBgm, playBgmByName, stopBgm, setBgmMuted } from '@/audio/bgm'

const adventure = useAdventureStore()
const worldStore = useWorldStore()
const settings = useSettingsStore()

const startInput = ref('')
const input = computed({
  get: () => adventure.draftInput,
  set: (v) => {
    adventure.draftInput = v
  },
})
const enhanceSummarize = ref(true) // 总结优化已有设定
const enhanceExpand = ref(true) // 补充更多合理设定

// ===== 多智能体（仅 World.multiAgent === true 时生效）=====
const ma = useMaStore()
const isMultiAgent = computed(() => worldStore.currentWorld?.multiAgent === true)
// 开局面板里的模式选择：世界未锁定模式时用本次选择锁定（默认跟随世界当前设定）
const modeChoice = ref<'normal' | 'multi'>(isMultiAgent.value ? 'multi' : 'normal')
watch(
  () => worldStore.currentWorldId,
  () => {
    modeChoice.value = worldStore.currentWorld?.multiAgent === true ? 'multi' : 'normal'
  },
)
// 玩法说明弹窗：每个多智能体世界「开始冒险」时弹一次（localStorage 本地记忆，不写入剧情/上下文）
const showMaGuide = ref(false)
const maGuideKey = () => `dreams_ma_guide_seen_v2_${worldStore.currentWorldId ?? ''}`
function maTryShowGuide() {
  if (!isMultiAgent.value) return
  const key = maGuideKey()
  if (!key || localStorage.getItem(key)) return
  localStorage.setItem(key, '1')
  showMaGuide.value = true
}
// 多智能体模式用消息总数判断"是否已开始"（内存只保留最近一窗，窗口为空即无剧情）
const hasAnyAdventure = computed(() => (isMultiAgent.value ? ma.msgTotal > 0 : adventure.hasAdventure))
const maClock = computed(() => (ma.ma ? clockText(ma.ma.clockDay, ma.ma.clockMinute) : ''))
const maStream = ref<HTMLElement | null>(null)
// 底部动态留白：让「本轮第一条新消息」可以真正顶到阅读区顶部（消息较短时否则会被滚到底限住）
const maBottomPad = ref(0)
// 内容真实底部（不含底部留白）对应的 scrollTop
function maBottomScrollTop(s: HTMLElement): number {
  return Math.max(0, s.scrollHeight - maBottomPad.value - s.clientHeight)
}
// 世界加载完成 / 切换世界后，加载多智能体状态（onMounted 时 world 可能尚未就绪）
watch(
  () => [worldStore.currentWorldId, worldStore.currentWorld?.multiAgent === true] as const,
  async ([id, isMa]) => {
    // 换世界/重开时清掉上一份底部留白，避免新世界底部先出现一段空白
    maBottomPad.value = 0
    if (id && isMa) {
      await ma.open(id)
      syncSceneValue()
    }
  },
  { immediate: true },
)
// 生成过程中保持跟随底部（看得见正在写的字）；轮末再统一对齐到本轮第一条新消息顶部
let suppressMaFollow = false
watch(
  () => [ma.msgTotal, ma.streamBubble?.text.length ?? 0] as const,
  async () => {
    if (!isMultiAgent.value) {
      maBottomPad.value = 0
      return
    }
    // 重开/清空后不再需要底部留白
    if (ma.msgTotal === 0 && maBottomPad.value !== 0) maBottomPad.value = 0
    if (suppressMaFollow) return
    await nextTick()
    const s = maStream.value
    if (s) s.scrollTo({ top: maBottomScrollTop(s) })
    updateMaFloatVisible()
  },
)
function cloneSave() {
  return adventure.currentSave ? (JSON.parse(JSON.stringify(adventure.currentSave)) as typeof adventure.currentSave) : undefined
}
function maSend() {
  if (ma.turnLoading) return
  const v = input.value.trim()
  input.value = ''
  adventure.error = null
  void (async () => {
    // 新一轮开始：同步存档基线并裁剪滚动快照
    const beforeTotal = ma.msgTotal
    // 本轮第一条新消息的 seq（轮末据此把阅读位置对齐到本轮开头）
    const lastSeq = ma.messages.length > 0 ? ma.messages[ma.messages.length - 1].seq : -1
    const turnStartSeq = lastSeq + 1
    adventure.markPendingMa(v, ma.msgTotal)
    await ma.beginTurn(cloneSave())
    try {
      await ma.submit(v || undefined, async () => {
        // 每条消息写回后即应用存档变更，保证轮内快照里的存档不滞后
        await applyMaSavePatch()
        syncSceneValue()
      })
    } finally {
      adventure.clearPendingRequestMarker()
    }
    syncSceneValue()
    // 多智能体自动存档按消息数触发（仅在本轮确实产生新消息时判定，避免空推进重复存档）
    if (ma.msgTotal > beforeTotal) {
      await adventure.maAutoSaveIfDue(ma.msgTotal)
    }
    // 轮末：本轮第一条新消息的顶部对齐阅读区顶部，方便按顺序往下读
    await maAlignTurnStart(turnStartSeq)
  })()
}
// 把 seq 对应的消息顶部对齐到阅读区顶部（内层流区 + 外层滚动都处理）
async function maAlignTurnStart(seq: number) {
  if (!isMultiAgent.value) return
  suppressMaFollow = true
  try {
    await nextTick()
    const stream = maStream.value
    if (!stream) return
    const el = stream.querySelector<HTMLElement>(`[data-seq="${seq}"]`)
    if (!el) return
    const offset =
      el.getBoundingClientRect().top - stream.getBoundingClientRect().top + stream.scrollTop
    // 补足底部留白，否则最后一条较短时会被"滚到底"的极限卡住，顶不到阅读区顶部
    const contentHeight = stream.scrollHeight - maBottomPad.value
    const needPad = Math.max(0, Math.ceil(offset + stream.clientHeight - contentHeight))
    if (needPad !== maBottomPad.value) {
      maBottomPad.value = needPad
      await nextTick()
    }
    stream.scrollTop = Math.max(0, offset - 2)
    // 外层回到顶部，让内层阅读区贴着屏幕上方
    const scroller = getMainScroller()
    if (scroller) scroller.scrollTop = 0
    onMaScroll()
    updateMaFloatVisible()
    await nextTick()
  } finally {
    requestAnimationFrame(() => {
      suppressMaFollow = false
    })
  }
}
// ===== 快速回顶 / 回底 =====
const maAtTop = ref(true)
const maAtBottom = ref(true)
const readerAtTop = ref(true)
const readerAtBottom = ref(true)
// 内层阅读区滚出视口时隐藏浮钮，避免压住输入框与按钮
const maFloatVisible = ref(false)

// 真正的滚动容器：adventure 页整体滚 .app-main（多智能体没有 reader-body）
// App.vue 的 .app-main 始终存在且稳定，直接缓存它；refs 在未开局时为空
let cachedMainScroller: HTMLElement | null = null
function getMainScroller(): HTMLElement | null {
  if (cachedMainScroller?.isConnected) return cachedMainScroller
  cachedMainScroller =
    (document.querySelector('.app-main') as HTMLElement | null) ??
    (document.scrollingElement as HTMLElement | null)
  return cachedMainScroller
}

function updateMaFloatVisible() {
  if (!isMultiAgent.value || !maStream.value) {
    maFloatVisible.value = false
    return
  }
  // 浮钮竖排在视口垂直中央，只有阅读区覆盖中央时才显示（滚到输入框区域即自动隐藏）
  const r = maStream.value.getBoundingClientRect()
  const centerY = window.innerHeight / 2
  maFloatVisible.value = r.top < centerY && r.bottom > centerY
}

function onMaScroll() {
  const s = maStream.value
  if (!s) return
  maAtTop.value = s.scrollTop < 8
  maAtBottom.value = s.scrollTop >= maBottomScrollTop(s) - 8
  updateMaFloatVisible()
}

function onReaderScroll() {
  const s = getMainScroller()
  if (s) {
    readerAtTop.value = s.scrollTop < 8
    readerAtBottom.value = s.scrollTop + s.clientHeight >= s.scrollHeight - 8
  }
  updateMaFloatVisible()
}

// 向上加载一页更早的消息，加载后补偿滚动位置，视觉上不跳动
async function maLoadMore() {
  const stream = maStream.value
  if (!stream || ma.historyLoading) return
  const prevTop = stream.scrollTop
  const prevHeight = stream.scrollHeight
  const loaded = await ma.loadMoreHistory()
  if (loaded <= 0) return
  await nextTick()
  stream.scrollTop = prevTop + (stream.scrollHeight - prevHeight)
  onMaScroll()
}

function maToTop() {
  // 回到已加载部分的顶部，并把外层也拉回顶部
  maStream.value?.scrollTo({ top: 0, behavior: 'smooth' })
  getMainScroller()?.scrollTo({ top: 0, behavior: 'smooth' })
}
function maToBottom() {
  const s = maStream.value
  if (s) s.scrollTo({ top: maBottomScrollTop(s), behavior: 'smooth' })
}
function readerToTop() {
  getMainScroller()?.scrollTo({ top: 0, behavior: 'smooth' })
}
function readerToBottom() {
  const s = getMainScroller()
  if (s) s.scrollTo({ top: s.scrollHeight, behavior: 'smooth' })
}

// 外层滚动容器的监听绑定（切换页面会重建本组件，重绑即可）
let mainScrollerEl: HTMLElement | null = null
function bindReaderScroll() {
  const el = getMainScroller()
  if (el === mainScrollerEl) {
    onReaderScroll()
    return
  }
  mainScrollerEl?.removeEventListener('scroll', onReaderScroll)
  mainScrollerEl = el
  mainScrollerEl?.addEventListener('scroll', onReaderScroll, { passive: true })
  onReaderScroll()
}
function unbindReaderScroll() {
  window.removeEventListener('resize', onReaderScroll)
  mainScrollerEl?.removeEventListener('scroll', onReaderScroll)
  mainScrollerEl = null
}

// 每拍结束后应用旁白产生的存档变更（面板/背包/位置等）
async function applyMaSavePatch() {
  const p = ma.ma?.pendingSavePatch
  if (!p) return
  await ma.patchMa({ pendingSavePatch: null })
  await adventure.applyExternalSavePatch(p)
  ma.setSnapshotSave(cloneSave())
}
// 把当前场景值同步给多智能体（用于世界书精确匹配）
function syncSceneValue() {
  const w = worldStore.currentWorld
  const save = adventure.currentSave
  if (!w?.sceneField || !save) return
  const v = String(save.panel[w.sceneField] ?? '')
  if (v && v !== (ma.ma?.sceneValue ?? '')) void ma.patchMa({ sceneValue: v })
}

// ===== 多智能体：长按发言者 → 回退 / 改写 =====
const maMenuSeq = ref<number | null>(null)
const maMenuSpeaker = ref('')
const maRollbackConfirm = ref(false)
const maRewriteSeq = ref<number | null>(null)
const maRewriteEditor = ref(false)
const maRewriteConfirm = ref(false)
const maRewriteText = ref('')
const maActionError = ref('')
const maBusy = ref(false)
let speakerPressTimer: ReturnType<typeof setTimeout> | null = null

function clearSpeakerPress() {
  if (speakerPressTimer) clearTimeout(speakerPressTimer)
  speakerPressTimer = null
}
function onSpeakerPointerDown(m: { seq: number; speakerName: string }, e: PointerEvent) {
  if (ma.turnLoading || maBusy.value) return
  if (e.button !== undefined && e.button !== 0) return
  clearSpeakerPress()
  speakerPressTimer = setTimeout(() => {
    speakerPressTimer = null
    maMenuSeq.value = m.seq
    maMenuSpeaker.value = m.speakerName
  }, 480)
}
function closeMaModals() {
  maMenuSeq.value = null
  maRollbackConfirm.value = false
  maRewriteSeq.value = null
  maRewriteEditor.value = false
  maRewriteConfirm.value = false
  maRewriteText.value = ''
  maActionError.value = ''
}
async function restoreMaSave(save?: typeof adventure.currentSave) {
  if (save) await adventure.restoreSave(save)
  syncSceneValue()
}
async function confirmMaRollback() {
  if (maMenuSeq.value === null || maBusy.value) return
  const seq = maMenuSeq.value
  maBusy.value = true
  try {
    const save = await ma.rollbackToSnapshot(seq + 1)
    if (save) {
      await restoreMaSave(save)
      closeMaModals()
    } else {
      maActionError.value = '该消息没有可用的回退快照（超出「最大允许回退」范围或已被改写截断）'
    }
  } finally {
    maBusy.value = false
  }
}
function openMaRewriteEditor() {
  if (maMenuSeq.value === null) return
  const m = ma.messages.find((x) => x.seq === maMenuSeq.value)
  if (!m) return
  maRewriteSeq.value = m.seq
  maMenuSeq.value = null
  maRewriteText.value = m.text
  maRewriteEditor.value = true
}
async function confirmMaRewrite() {
  if (maRewriteSeq.value === null || maBusy.value) return
  const seq = maRewriteSeq.value
  maBusy.value = true
  try {
    const res = await ma.rewriteMessage(seq, maRewriteText.value, restoreMaSave)
    if (res.ok) {
      // 改写调用可能产生新的 patchSave，基于已恢复的存档立即应用
      await applyMaSavePatch()
      await ma.refreshLastSnapshotSave()
      syncSceneValue()
      closeMaModals()
    } else {
      // 原消息与快照已保留，向用户说明失败原因
      maActionError.value = ma.error ?? '改写失败，原消息已保留'
    }
  } finally {
    maBusy.value = false
  }
}
function maChoose(o: string) {
  input.value = o
  void nextTick(() => actionInputEl.value?.focus())
}

// 允许改写：双击最新页内容可编辑，行动前 AI 先同步改写内容
const editingPage = ref(false)
const editText = ref('')
function startRewrite() {
  const p = adventure.currentPage
  if (!p || !settings.allowRewrite || !isLatest.value || editingPage.value) return
  editText.value = p.narration
  editingPage.value = true
}
function cancelRewrite() {
  editingPage.value = false
  editText.value = ''
}
async function saveRewrite() {
  const p = adventure.currentPage
  if (!p) return
  await adventure.rewritePage(adventure.currentIndex, editText.value)
  editingPage.value = false
  editText.value = ''
}

const worldName = computed(() => worldStore.currentWorld?.name ?? '未选择世界')
const currentPage = computed(() => adventure.currentPage)
const pageIndicator = computed(() =>
  isMultiAgent.value
    ? ''
    : adventure.hasAdventure
      ? `${adventure.currentIndex + 1} / ${adventure.totalPages}`
      : '',
)
const canPrev = computed(() => adventure.currentIndex > 0)
const canNext = computed(() => adventure.currentIndex < adventure.totalPages - 1)
const isLatest = computed(
  () => adventure.hasAdventure && adventure.currentIndex === adventure.totalPages - 1,
)

const readerBody = ref<HTMLElement | null>(null)
// 切换页面（如去看状态/世界书）再返回时保留原位置；仅翻页/生成新页才回顶部
let suppressScrollReset = true
function getScroller(): Element | null {
  return readerBody.value?.closest('.app-main') ?? document.scrollingElement
}
watch(currentPage, () => {
  if (suppressScrollReset) return
  const scroller = getScroller()
  if (scroller) scroller.scrollTop = 0
}, { flush: 'post' })

const loadingSeconds = ref(0)
let loadingTimer: ReturnType<typeof setInterval> | null = null
watch(
  () => adventure.loading,
  (v) => {
    if (v) {
      loadingSeconds.value = 0
      loadingTimer = setInterval(() => {
        loadingSeconds.value++
      }, 1000)
    } else {
      if (loadingTimer) clearInterval(loadingTimer)
      loadingTimer = null
    }
  },
)


const currentScene = computed(() => {
  const world = worldStore.currentWorld
  if (!world || !world.sceneField || !adventure.currentSave) return undefined
  const v = adventure.currentSave.panel[world.sceneField]
  return typeof v === 'string' ? v : v != null ? String(v) : undefined
})

// DLC 世界的 BGM 映射为空（通常是旧版本导入所致），提示用户重新导入 DLC
const bgmMissing = computed(() => {
  const w = worldStore.currentWorld
  return !!(w?.dlcId && w.bgm && Object.keys(w.bgm).length === 0)
})

const presetCharacters = computed(() => worldStore.currentWorld?.presetCharacters ?? [])
const selectedPreset = ref('')
const hiddenPreset = ref<string | undefined>(undefined)
function applyPreset() {
  const key = selectedPreset.value
  if (!key) {
    hiddenPreset.value = undefined
    return
  }
  const p = presetCharacters.value.find((c) => c.label === key)
  if (p) {
    startInput.value = p.description
    hiddenPreset.value = p.hidden
  }
}

// 彩蛋 BGM 播放后的保护窗口：在此期间 triggerBgm 跳过场景 BGM，
// 避免 onMounted 先播彩蛋 BGM、随后 watch(currentScene) 立即用场景 BGM 覆盖
let eggBgmLockUntil = 0
function triggerBgm() {
  if (adventure.eggBgmPending) {
    const name = adventure.eggBgmPending
    adventure.eggBgmPending = null
    eggBgmLockUntil = Date.now() + 3000
    void playBgmByName(worldStore.currentWorld, name)
    return
  }
  if (Date.now() < eggBgmLockUntil) return
  if (adventure.hasAdventure) {
    void playSceneBgm(worldStore.currentWorld, currentScene.value)
  } else {
    void stopBgm()
  }
}


onMounted(async () => {
  if (isMultiAgent.value && worldStore.currentWorldId) {
    await ma.open(worldStore.currentWorldId)
  }
  void setBgmMuted(settings.muted)
  triggerBgm()
  // 恢复被后台中断的 startAdventure 输入
  if (!adventure.hasAdventure && adventure.lastInput && adventure.lastMode === 'start' && adventure.error) {
    startInput.value = adventure.lastInput
    if (adventure.lastStartOpts) {
      enhanceSummarize.value = adventure.lastStartOpts.summarize ?? true
      enhanceExpand.value = adventure.lastStartOpts.expand ?? true
    }
  }
  // 从其他页面切回时恢复冒险页滚动位置（当前页未变，watcher 不会回顶部）
  // 但如果刚完成生成（loadingEndTime 在 3 秒内），则滚动到顶部显示最新内容
  suppressScrollReset = true
  await nextTick()
  const scroller = getScroller()
  const justFinishedLoading = adventure.loadingEndTime > 0 && Date.now() - adventure.loadingEndTime < 3000
  if (scroller && !justFinishedLoading && savedAdventureScroll > 0) {
    scroller.scrollTop = savedAdventureScroll
  } else if (scroller && justFinishedLoading) {
    scroller.scrollTop = 0
  }
  savedAdventureScroll = 0
  requestAnimationFrame(() => {
    suppressScrollReset = false
  })
  // 滚动监听（回顶/回底浮钮的状态与显隐都靠它）
  bindReaderScroll()
  window.addEventListener('resize', onReaderScroll)
  // 多智能体：打开时停在最新消息处（窗口已是最近 N 条）
  if (isMultiAgent.value) {
    const s = maStream.value
    if (s) s.scrollTop = maBottomScrollTop(s)
    onMaScroll()
    updateMaFloatVisible()
  }
})

onBeforeUnmount(() => {
  if (loadingTimer) clearInterval(loadingTimer)
  loadingTimer = null
  unbindReaderScroll()
  const scroller = getScroller()
  if (scroller) savedAdventureScroll = scroller.scrollTop
})

onUnmounted(() => {})



watch(currentScene, () => triggerBgm())

async function toggleMute() {
  const next = !settings.muted
  await settings.setBgmMuted(next)
  await setBgmMuted(next)
}

async function begin() {
  if (!startInput.value.trim()) return
  if (!settings.hasKey || !settings.config.baseUrl || !settings.config.model) {
    adventure.error = '请先在「我的」页面完成 API 配置'
    return
  }
  const wid = worldStore.currentWorldId
  const world = worldStore.currentWorld
  // 首次开局：锁定所选模式到世界（已锁定的世界沿用当前模式不变）
  if (wid && world && world.multiAgent === undefined) {
    await worldStore.setWorldMode(wid, modeChoice.value === 'multi')
  }
  const isMulti = worldStore.currentWorld?.multiAgent === true
  const opts = {
    summarize: enhanceSummarize.value,
    expand: enhanceExpand.value,
  }
  if (isMulti) {
    maTryShowGuide()
    if (wid) await ma.open(wid)
    await adventure.startAdventure(startInput.value.trim(), opts, hiddenPreset.value)
    const page = adventure.currentPage
    if (wid && page) {
      ma.setSnapshotSave(cloneSave())
      await ma.seedOpening({
        worldId: wid,
        playerInput: startInput.value.trim(),
        narration: page.narration,
        playerProfile: adventure.currentSave?.characterProfile ?? startInput.value.trim(),
      })
    }
    return
  }
  await adventure.startAdventure(startInput.value.trim(), opts, hiddenPreset.value)
}

function prev() {
  if (canPrev.value) void adventure.setPage(adventure.currentIndex - 1)
}
function next() {
  if (canNext.value) void adventure.setPage(adventure.currentIndex + 1)
}
function goLatest() {
  void adventure.setPage(adventure.totalPages - 1)
}
// 点击行动选项：不再立即发送，而是复制到下方输入框，方便玩家修改后再发送
const actionInputEl = ref<HTMLTextAreaElement | null>(null)
function choose(option: string) {
  input.value = option
  void nextTick(() => {
    actionInputEl.value?.focus()
  })
}
async function submit() {
  if (adventure.loading) return
  const v = input.value.trim()
  if (!v) return
  input.value = ''
  await adventure.takeAction(v)
}
async function rollback() {
  if (!adventure.pendingRetry || adventure.loading) return
  if (!window.confirm('回退到上一步并撤销本次输出？你可以修改输入后再继续。')) return
  const restored = await adventure.rollbackLast()
  if (restored) {
    input.value = restored
  }
}
function retryMa() {
  input.value = adventure.lastInput ?? ''
  maSend()
}
</script>

<template>
  <div class="page">
    <header class="header">

      <span class="world-name">{{ worldName }}</span>
      <div class="header-right">
        <button
          v-if="adventure.pendingRetry"
          class="rollback-btn"
          :disabled="adventure.loading"
          @click="rollback"
        >
          重试
        </button>
        <button
          v-else-if="isMultiAgent && adventure.lastMode === 'ma' && adventure.error"
          class="rollback-btn"
          :disabled="ma.turnLoading"
          @click="retryMa"
        >
          重试
        </button>
        <button
          v-if="worldStore.currentWorld?.dlcId"
          class="mute-btn"
          :class="{ muted: settings.muted }"
          @click="toggleMute"
        >
          {{ settings.muted ? '🔇' : '🔊' }}
        </button>
        <span class="page-indicator">{{ pageIndicator }}</span>
      </div>
    </header>

    <!-- 未开始冒险 -->
    <div v-if="!hasAnyAdventure" class="start">
      <h2>开始你的冒险</h2>
      <p class="start-tip">请描述你想扮演的角色，AI 会为你整理角色设定并拉开序幕</p>
      <textarea
        v-model="startInput"
        class="textarea"
        rows="5"
        placeholder="例如：一个落魄的流浪剑客，背负着未了的心愿，踏入这座陌生的城市…"
      />
      <label v-if="presetCharacters.length" class="preset-select-row">
        <span class="preset-label">或选择预设角色</span>
        <select v-model="selectedPreset" class="preset-select" @change="applyPreset">
          <option value="">（自定义）</option>
          <option v-for="c in presetCharacters" :key="c.label" :value="c.label">{{ c.label }}</option>
        </select>
      </label>
      <div class="mode-row">
        <template v-if="isMultiAgent">
          <span class="mode-check no-toggle">冒险模式：多智能体</span>
        </template>
        <template v-else>
          <label class="mode-check">
            <input type="radio" value="normal" v-model="modeChoice" />
            <span>普通模式</span>
          </label>
          <label class="mode-check">
            <input type="radio" value="multi" v-model="modeChoice" />
            <span>多智能体模式</span>
          </label>
        </template>
      </div>
      <label class="checkbox-row">
        <input type="checkbox" v-model="enhanceSummarize" />
        <span>总结优化已有设定</span>
      </label>
      <label class="checkbox-row">
        <input type="checkbox" v-model="enhanceExpand" />
        <span>补充更多合理设定</span>
      </label>
      <p class="desc-hint">两者都不勾选：仅按输入忠实整理，不额外编造</p>
      <button class="start-btn" :disabled="adventure.loading || !startInput.trim()" @click="begin">
        {{ adventure.loading ? '正在生成…' : '开始冒险' }}
      </button>
      <div v-if="adventure.loading && adventure.streamNarration" class="stream-preview">
        {{ adventure.streamNarration }}<span class="stream-caret">▍</span>
      </div>
    </div>

    <!-- 冒险中 -->
    <template v-else>
      <!-- 多智能体模式：消息流 -->
      <template v-if="isMultiAgent">
        <div class="ma-head">
          <span class="ma-clock">{{ maClock }}</span>
          <span v-if="ma.beatsTotal > 1" class="ma-beats">自动 {{ ma.beatsDone }}/{{ ma.beatsTotal }}</span>
        </div>
        <div ref="maStream" class="ma-stream" @scroll.passive="onMaScroll">
          <button
            v-if="ma.hasMoreHistory"
            class="ma-load-more"
            :disabled="ma.historyLoading"
            @click="maLoadMore"
          >
            {{ ma.historyLoading ? '正在加载…' : '点击加载更多' }}
          </button>
          <p v-if="ma.msgTotal === 0" class="ma-empty">发送第一句话，故事就开始了。</p>
          <div
            v-for="m in ma.messages"
            :key="m.id"
            :data-seq="m.seq"
            class="ma-msg"
            :class="{ self: m.speakerId === PLAYER_ID, narrator: m.speakerId === NARRATOR_ID }"
          >
            <div
              class="ma-speaker"
              :class="{ pressable: ma.snapshots.some((s) => s.seq === m.seq) && !ma.turnLoading }"
              @pointerdown="onSpeakerPointerDown(m, $event)"
              @pointerup="clearSpeakerPress"
              @pointercancel="clearSpeakerPress"
              @pointerleave="clearSpeakerPress"
              @contextmenu.prevent
            >
              {{ m.speakerName }}
              <span v-if="m.edited" class="ma-edited">已改写</span>
              <span v-if="settings.maGodView && !m.knows.includes(PLAYER_ID)" class="ma-blind">你的角色不知情</span>
            </div>
            <div class="ma-text">{{ m.text }}</div>
          </div>
          <div v-if="ma.streamBubble" class="ma-msg" :class="{ narrator: ma.streamBubble.speakerId === NARRATOR_ID, self: ma.streamBubble.speakerId === PLAYER_ID }">
            <div class="ma-speaker">{{ ma.streamBubble.speakerName }}</div>
            <div class="ma-text">{{ ma.streamBubble.text }}<span class="stream-caret">▍</span></div>
          </div>
          <div v-if="ma.turnLoading && !ma.streamBubble" class="ma-thinking">
            推进中 {{ ma.beatsDone }}/{{ ma.beatsTotal || 1 }}…
          </div>
          <!-- 底部动态留白：保证「本轮第一条新消息」能顶到阅读区顶部 -->
          <div class="ma-pad" :style="{ height: `${maBottomPad}px` }" aria-hidden="true"></div>
        </div>
        <!-- 右侧中央半透明浮钮：不随内层滚动，回到已加载部分顶部 / 底部 -->
        <div v-if="maFloatVisible" class="ma-jump">
          <button class="ma-jump-btn" :disabled="maAtTop" title="回到顶部" @click="maToTop">▲</button>
          <button class="ma-jump-btn" :disabled="maAtBottom" title="回到底部" @click="maToBottom">▼</button>
        </div>
        <div v-if="settings.maGodView && (ma.ma?.secrets.length ?? 0) > 0" class="ma-secrets">
          <p class="ma-secrets-title">旁白的伏笔（{{ ma.ma?.secrets.length }}）</p>
          <p v-for="s in ma.ma?.secrets ?? []" :key="s.id" class="ma-secret">
            · {{ s.text }}<span v-if="s.expiresAtDay">（第 {{ s.expiresAtDay }} 天后过期）</span>
          </p>
        </div>
        <div class="ma-controls">
          <AdventureSettings />
          <div v-if="ma.pendingPlayer" class="ma-waiting">大家都在等你。</div>
          <button
            v-for="(o, i) in ma.currentOptions"
            :key="i"
            class="option"
            :disabled="ma.turnLoading"
            @click="maChoose(o)"
          >
            {{ o }}
          </button>
          <div class="input-row">
            <textarea
              ref="actionInputEl"
              v-model="input"
              class="input"
              rows="3"
              placeholder="说点什么，或描述你的行动…（Ctrl+Enter 发送）"
              :disabled="ma.turnLoading"
              @keydown.ctrl.enter.prevent="maSend"
              @keydown.meta.enter.prevent="maSend"
            />
            <button class="send" :disabled="ma.turnLoading" @click="maSend">
              {{ input.trim() ? '发送' : '继续' }}
            </button>
          </div>
          <p class="ma-hint">空着发送 = 让场景继续。轮到你的角色时可以自由插话。</p>
          <div v-if="ma.error" class="error-row">
            <span class="error">⚠ {{ ma.error }}</span>
          </div>
        </div>
      </template>

      <!-- 普通模式：分页阅读 -->
      <template v-else>
      <div class="reader">
        <button class="nav prev" :disabled="!canPrev" @click="prev">‹</button>
        <div ref="readerBody" class="reader-body">
          <div v-if="currentPage" class="ai-notice">内容由AI生成，仅供参考</div>
          <div v-if="currentPage" class="player-input">你的行动：{{ currentPage.playerInput }}</div>
          <div class="narration" @dblclick="startRewrite">
            <template v-if="editingPage">
              <textarea
                v-model="editText"
                class="rewrite-input"
                rows="10"
                placeholder="修改本页内容…（Ctrl+Enter 完成 / Esc 取消）"
                @keydown.esc.prevent="cancelRewrite"
                @keydown.ctrl.enter.prevent="saveRewrite"
                @keydown.meta.enter.prevent="saveRewrite"
              ></textarea>
              <div class="rewrite-btns">
                <button class="rewrite-save" @click="saveRewrite">完成</button>
                <button class="rewrite-cancel" @click="cancelRewrite">取消</button>
              </div>
            </template>
            <template v-else>
              <span v-if="adventure.loading && adventure.streamNarration">{{ adventure.streamNarration }}<span class="stream-caret">▍</span></span>
              <span v-else>{{ currentPage?.narration }}</span>
              <div v-if="isLatest && settings.allowRewrite" class="rewrite-hint">双击本页内容可编辑改写</div>
            </template>
          </div>
        </div>
        <button class="nav next" :disabled="!canNext" @click="next">›</button>
        <!-- 紧跟右翻页钮上下的两枚胶囊钮：快速回到顶部 / 底部 -->
        <button class="nav-jump up" :disabled="readerAtTop" title="回到顶部" @click="readerToTop">▲</button>
        <button class="nav-jump down" :disabled="readerAtBottom" title="回到底部" @click="readerToBottom">▼</button>
      </div>

      <div v-if="isLatest" class="controls">
        <AdventureSettings />
        <button
          v-for="(o, i) in currentPage?.options ?? []"
          :key="i"
          class="option"
          :disabled="adventure.loading"
          @click="choose(o)"
        >
          {{ o }}
        </button>
        <div class="input-row">
          <textarea
            ref="actionInputEl"
            v-model="input"
            class="input"
            rows="3"
            placeholder="或输入你自己的行动…（Ctrl+Enter 发送）"
            :disabled="adventure.loading"
            @keydown.ctrl.enter.prevent="submit"
            @keydown.meta.enter.prevent="submit"
          />
          <button class="send" :disabled="adventure.loading || !input.trim()" @click="submit">
            发送
          </button>
        </div>
      </div>
      <button v-else class="to-latest" @click="goLatest">回到最新 →</button>
      </template>
    </template>

    <div v-if="bgmMissing" class="bgm-missing-row">
      <span class="bgm-missing">⚠ 该世界的背景音乐未加载（旧版本导入所致）。请在「世界」页重新导入 DLC，选择「更新现有世界」即可修复。</span>
    </div>
    <div v-if="adventure.error" class="error-row">
      <span class="error">⚠ {{ adventure.error }}</span>
      <button class="retry-btn" @click="adventure.retry()">重试</button>
    </div>

    <!-- 多智能体玩法说明（只在开始时弹一次，非剧情内容） -->
    <MaGuideModal v-if="showMaGuide" @close="showMaGuide = false" />

    <!-- 多智能体：长按发言者 → 回退 / 改写 -->
    <div v-if="maMenuSeq !== null" class="ma-overlay" @click.self="closeMaModals">
      <div class="ma-dialog">
        <h3>{{ maMenuSpeaker }}</h3>
        <p class="ma-dialog-tip">长按这条消息，要如何操作？</p>
        <p v-if="maActionError" class="ma-dialog-error">⚠ {{ maActionError }}</p>
        <div class="ma-dialog-actions">
          <button
            class="ma-dlg-primary"
            :disabled="maBusy || !ma.snapshots.some((s) => s.seq === (maMenuSeq ?? -1) + 1)"
            title="已是最新消息时无需回退"
            @click="maRollbackConfirm = true"
          >
            回退
          </button>
          <button class="ma-dlg-secondary" :disabled="maBusy" @click="openMaRewriteEditor">改写</button>
          <button class="ma-dlg-cancel" @click="closeMaModals">取消</button>
        </div>
      </div>
    </div>
    <div v-if="maRollbackConfirm && maMenuSeq !== null" class="ma-overlay" @click.self="closeMaModals">
      <div class="ma-dialog">
        <h3>是否确认回退</h3>
        <p class="ma-dialog-tip">回退到这条消息完成时，之后的剧情、记忆与状态都会被撤销；你可以重新输入或继续推进。</p>
        <div class="ma-dialog-actions">
          <button class="ma-dlg-primary" :disabled="maBusy" @click="confirmMaRollback">确认</button>
          <button class="ma-dlg-cancel" @click="maRollbackConfirm = false">取消</button>
        </div>
      </div>
    </div>
    <div v-if="maRewriteEditor" class="ma-overlay" @click.self="closeMaModals">
      <div class="ma-dialog ma-dialog-wide">
        <h3>改写消息</h3>
        <textarea v-model="maRewriteText" class="ma-rewrite-input" rows="6" placeholder="编辑这条消息的内容…" />
        <p class="ma-dialog-tip">完成后会回退到这条消息之前，并按新内容同步相关存储（旁白同步世界书/存档，角色同步自身记忆，路人仅改文本）。</p>
        <div class="ma-dialog-actions">
          <button class="ma-dlg-cancel" @click="closeMaModals">取消</button>
          <button class="ma-dlg-primary" :disabled="maBusy || !maRewriteText.trim()" @click="maRewriteConfirm = true">完成</button>
        </div>
      </div>
    </div>
    <div v-if="maRewriteConfirm && maRewriteSeq !== null" class="ma-overlay" @click.self="closeMaModals">
      <div class="ma-dialog">
        <h3>确认改写</h3>
        <p class="ma-dialog-tip">确认后回退到这条消息之前，仅保留你修改后的这条消息并同步相关存储，之后的剧情需要重新推进。</p>
        <p v-if="maActionError" class="ma-dialog-error">⚠ {{ maActionError }}</p>
        <div class="ma-dialog-actions">
          <button class="ma-dlg-primary" :disabled="maBusy" @click="confirmMaRewrite">确认</button>
          <button class="ma-dlg-cancel" @click="maRewriteConfirm = false">取消</button>
        </div>
      </div>
    </div>

  </div>
</template>

<style scoped>
.page {
  padding: 16px;
  min-height: 100%;
  display: flex;
  flex-direction: column;
}
.header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 14px;
}
.header-right {
  display: flex;
  align-items: center;
  gap: 10px;
}
.rollback-btn {
  background: transparent;
  color: var(--active);
  border: 1px solid var(--active);
  border-radius: 8px;
  padding: 4px 12px;
  font-size: 13px;
}
.rollback-btn:disabled {
  opacity: 0.5;
}
.mute-btn {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 4px 10px;
  font-size: 16px;
  line-height: 1;
}
.mute-btn.muted {
  opacity: 0.5;
}
.world-name {
  font-size: 16px;
  font-weight: 700;
}
.page-indicator {
  color: var(--muted);
  font-size: 13px;
}
.start {
  flex: 1;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 14px;
  padding-bottom: 40px;
}
.start h2 {
  font-size: 20px;
}
.start-tip {
  color: var(--muted);
  line-height: 1.6;
}
.textarea {
  width: 100%;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 12px;
  resize: none;
  line-height: 1.6;
}
.start-btn {
  background: var(--yellow);
  color: #000;
  font-weight: 700;
  padding: 14px;
  border-radius: 10px;
  font-size: 16px;
}
.start-btn:disabled {
  opacity: 0.4;
}
.stream-preview {
  white-space: pre-wrap;
  line-height: 1.8;
  font-size: 14px;
  color: var(--text);
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 12px;
  max-height: 40vh;
  overflow-y: auto;
}
.stream-caret {
  color: var(--active);
  animation: streamBlink 1s steps(1) infinite;
}
@keyframes streamBlink {
  50% { opacity: 0; }
}
.mode-row {
  display: flex;
  gap: 16px;
  margin: 12px 0 4px;
  font-size: 13px;
}
.mode-check {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--muted);
  cursor: pointer;
}
.mode-check.no-toggle {
  color: var(--muted);
  cursor: default;
}
.mode-check input {
  accent-color: var(--yellow);
}
.checkbox-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 10px 0;
  font-size: 13px;
  color: var(--muted);
  cursor: pointer;
}
.checkbox-row input {
  width: 16px;
  height: 16px;
  cursor: pointer;
}
.desc-hint {
  color: var(--muted);
  font-size: 11px;
  margin: 4px 0 8px;
  opacity: 0.8;
}
.preset-select-row {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 4px 0;
}
.preset-label {
  color: var(--muted);
  font-size: 13px;
  flex: none;
}
.preset-select {
  flex: 1;
  background: var(--surface);
  border: 1px solid var(--border);
  color: var(--text);
  border-radius: 8px;
  padding: 8px 10px;
  font-size: 14px;
}
.ma-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 2px 2px 8px;
  font-size: 12px;
  color: var(--muted);
}
.ma-stream {
  max-height: 60vh;
  overflow-y: auto;
  /* 右侧留出浮钮宽度（约 0.7cm），正文整体左移，避免被半透明浮钮压住 */
  padding: 6px 28px 6px 2px;
  min-height: 120px;
}
.ma-load-more {
  display: block;
  width: 100%;
  padding: 9px 0;
  margin-bottom: 8px;
  background: transparent;
  border: none;
  color: var(--muted);
  font-size: 12px;
  text-align: center;
}
.ma-load-more:disabled {
  opacity: 0.6;
}
.ma-pad {
  width: 100%;
  pointer-events: none;
}
/* 内层右缘浮钮：fixed 不随内容滚动，半透明不挡阅读 */
.ma-jump {
  position: fixed;
  right: 3px;
  top: 50%;
  transform: translateY(-50%);
  z-index: 70;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ma-jump-btn {
  width: 24px;
  height: 32px;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  font-size: 9px;
  color: rgba(255, 255, 255, 0.72);
  background: rgba(17, 17, 17, 0.55);
  border: 1px solid rgba(255, 255, 255, 0.16);
  border-radius: 8px;
  backdrop-filter: blur(4px);
  -webkit-backdrop-filter: blur(4px);
  opacity: 0.8;
  transition: opacity 0.15s;
}
.ma-jump-btn:active {
  opacity: 1;
}
.ma-jump-btn:disabled {
  opacity: 0.2;
}
.ma-empty {
  color: var(--muted);
  text-align: center;
  padding: 28px 0;
  font-size: 13px;
}
.ma-msg {
  margin-bottom: 14px;
  max-width: 94%;
}
.ma-msg.self {
  margin-left: auto;
  text-align: right;
}
.ma-speaker {
  font-size: 12px;
  color: var(--muted);
  margin-bottom: 3px;
  user-select: none;
  -webkit-user-select: none;
  -webkit-touch-callout: none;
  touch-action: manipulation;
}
.ma-speaker.pressable {
  cursor: pointer;
}
.ma-edited {
  margin-left: 6px;
  font-size: 10px;
  color: var(--active);
  border: 1px solid var(--active);
  border-radius: 4px;
  padding: 0 4px;
}
.ma-overlay {
  position: fixed;
  inset: 0;
  z-index: 200;
  background: rgba(0, 0, 0, 0.55);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
}
.ma-dialog {
  width: 100%;
  max-width: 360px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 18px;
  color: var(--text);
}
.ma-dialog-wide {
  max-width: 520px;
}
.ma-dialog h3 {
  font-size: 16px;
  margin-bottom: 8px;
}
.ma-dialog-tip {
  font-size: 13px;
  color: var(--muted);
  line-height: 1.6;
  margin-bottom: 12px;
}
.ma-dialog-error {
  font-size: 12px;
  color: var(--danger);
  margin-bottom: 10px;
}
.ma-dialog-actions {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
  flex-wrap: wrap;
}
.ma-dialog-actions button {
  border-radius: 8px;
  padding: 8px 16px;
  font-size: 14px;
  cursor: pointer;
}
.ma-dialog-actions button:disabled {
  opacity: 0.45;
}
.ma-dlg-primary {
  background: var(--active);
  color: #fff;
  border: none;
  font-weight: 600;
}
.ma-dlg-secondary {
  background: var(--surface-2);
  color: var(--text);
  border: 1px solid var(--border);
}
.ma-dlg-cancel {
  background: transparent;
  color: var(--muted);
  border: 1px solid var(--border);
}
.ma-rewrite-input {
  width: 100%;
  box-sizing: border-box;
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: 8px;
  color: var(--text);
  padding: 10px;
  font-size: 14px;
  line-height: 1.6;
  resize: vertical;
  margin-bottom: 10px;
}
.ma-text {
  font-size: var(--font-size-narration, 16px);
  line-height: 1.7;
  white-space: pre-wrap;
}
.ma-msg.narrator .ma-text {
  color: #b9b3a3;
}
.ma-msg.self .ma-text {
  color: #d9d2c0;
}
.ma-thinking {
  color: var(--muted);
  font-size: 13px;
  padding: 6px 0;
}
.ma-controls {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 8px;
}
.ma-waiting {
  font-size: 12px;
  color: #c9a227;
}
.ma-blind {
  margin-left: 6px;
  font-size: 10px;
  color: #b07b7b;
  border: 1px solid rgba(200, 120, 120, 0.35);
  border-radius: 4px;
  padding: 0 4px;
}
.ma-secrets {
  border: 1px dashed rgba(255, 255, 255, 0.16);
  border-radius: 8px;
  padding: 8px 10px;
  margin-top: 8px;
  font-size: 12px;
  color: var(--muted);
}
.ma-secrets-title {
  color: #b07b7b;
  margin-bottom: 4px;
}
.ma-secret {
  line-height: 1.6;
}
.ma-hint {
  font-size: 12px;
  color: var(--muted);
  line-height: 1.5;
}
.reader {
  display: flex;
  flex: 1;
  min-height: 0;
}.nav {
  position: fixed;
  top: 50%;
  transform: translateY(-50%);
  z-index: 60;
  width: 34px;
  height: 64px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--surface);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 18px;
  font-size: 22px;
  padding: 0;
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.25);
  opacity: 0.9;
}
.nav.prev {
  left: 6px;
}
.nav.next {
  right: 6px;
}
.nav:disabled {
  opacity: 0.2;
}
/* 右翻页钮上下两枚短胶囊：宽度与翻页钮一致，贴合其上下边缘 */
.nav-jump {
  position: fixed;
  right: 6px;
  z-index: 60;
  width: 34px;
  height: 22px;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  background: var(--active);
  color: #000;
  border-radius: 999px;
  font-size: 9px;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.3);
  opacity: 0.85;
}
.nav-jump.up {
  top: calc(50% - 58px);
}
.nav-jump.down {
  top: calc(50% + 36px);
}
.nav-jump:disabled {
  opacity: 0.2;
}
.reader-body {
  flex: 1;
  min-width: 0;
  padding: 0 42px;
}
.ai-notice {
  color: var(--muted);
  font-size: 11px;
  margin-bottom: 6px;
  opacity: 0.6;
  line-height: 1.4;
}
.player-input {
  color: var(--active);
  font-size: 13px;
  margin-bottom: 10px;
  line-height: 1.5;
}
.rewrite-hint {
  color: var(--muted);
  font-size: 11px;
  margin-top: 8px;
  text-align: center;
  opacity: 0.7;
}
.rewrite-input {
  width: 100%;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px;
  color: var(--text);
  font-size: 14px;
  line-height: 1.6;
  resize: vertical;
  box-sizing: border-box;
}
.rewrite-btns {
  display: flex;
  gap: 8px;
  margin-top: 8px;
  justify-content: flex-end;
}
.rewrite-save {
  background: var(--active);
  color: #fff;
  border: none;
  border-radius: 8px;
  padding: 8px 16px;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
}
.rewrite-cancel {
  background: var(--surface-2);
  color: var(--muted);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 8px 16px;
  font-size: 13px;
  cursor: pointer;
}
.narration {
  font-size: var(--font-size-narration, 16px);
  line-height: 1.9;
  white-space: pre-wrap;
}
.controls {
  margin-top: 20px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding-bottom: 8px;
}
.option {
  text-align: left;
  background: var(--surface);
  border: 1px solid var(--border);
  color: var(--text);
  border-radius: 10px;
  padding: 13px 16px;
  font-size: 15px;
  line-height: 1.5;
}
.option:disabled {
  opacity: 0.5;
}
.input-row {
  display: flex;
  gap: 8px;
  align-items: flex-end;
}
.input {
  flex: 1;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 12px;
  resize: vertical;
  line-height: 1.6;
  font-size: 15px;
  min-height: 60px;
}
.send {
  flex: none;
  background: var(--active);
  color: #fff;
  border-radius: 10px;
  padding: 0 18px;
  font-weight: 600;
}
.send:disabled {
  opacity: 0.4;
}
.to-latest {
  margin-top: 20px;
  background: var(--surface);
  color: var(--active);
  border: 1px solid var(--active);
  border-radius: 10px;
  padding: 12px;
  font-size: 15px;
}
.error-row {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 12px;
}
.bgm-missing-row {
  margin-top: 12px;
}
.bgm-missing {
  color: var(--danger);
  font-size: 13px;
  line-height: 1.5;
}
.error {
  color: var(--danger);
  font-size: 13px;
  line-height: 1.5;
  flex: 1;
  white-space: pre-wrap;
  word-break: break-word;
}
.retry-btn {
  flex: none;
  background: var(--danger);
  color: #fff;
  font-weight: 600;
  border-radius: 8px;
  padding: 6px 16px;
  font-size: 13px;
}

</style>