<script setup lang="ts">
import { computed, ref } from 'vue'
import { useSettingsStore } from '@/stores/settings'
import { useWorldStore } from '@/stores/world'
import { useMaStore } from '@/stores/multiagent'
import { useAdventureStore } from '@/stores/adventure'

const settings = useSettingsStore()
const worldStore = useWorldStore()
const ma = useMaStore()
const adventure = useAdventureStore()

const isMultiAgent = computed(() => worldStore.currentWorld?.multiAgent === true)
const open = ref(false) // 冒险设置折叠栏
const commandsOpen = ref(false) // 特殊指令折叠栏

const difficultyOrder = ['easy', 'normal', 'hard', 'nightmare'] as const
const difficultyLabels = ['简单', '正常', '困难', '噩梦']
const difficultyIndex = computed(() => {
  const i = difficultyOrder.indexOf(settings.difficulty)
  return i >= 0 ? i : 1
})
function onDifficultyInput(e: Event) {
  const i = Number((e.target as HTMLInputElement).value)
  void settings.setDifficulty(difficultyOrder[i] ?? 'normal')
}

const narrativeSpeedOrder = ['fine', 'normal', 'fast', 'rapid'] as const
const narrativeSpeedLabels = ['精细', '正常', '快速', '极速']
const narrativeSpeedIndex = computed(() => {
  const i = narrativeSpeedOrder.indexOf(settings.narrativeSpeed)
  return i >= 0 ? i : 1
})
function onNarrativeSpeedInput(e: Event) {
  const i = Number((e.target as HTMLInputElement).value)
  void settings.setNarrativeSpeed(narrativeSpeedOrder[i] ?? 'normal')
}

const eventFreqOrder = ['none', 'normal', 'frequent', 'doom'] as const
const eventFreqLabels = ['无', '正常', '频繁', '厄运']
const eventFreqIndex = computed(() => {
  const i = eventFreqOrder.indexOf(settings.eventFrequency)
  return i >= 0 ? i : 1
})
function onEventFreqInput(e: Event) {
  const i = Number((e.target as HTMLInputElement).value)
  void settings.setEventFrequency(eventFreqOrder[i] ?? 'normal')
}

const narrativeDetailOrder = ['brief', 'normal', 'detailed', 'extreme'] as const
const narrativeDetailLabels = ['简洁', '常规', '精细', '极致']
const narrativeDetailIndex = computed(() => {
  const i = narrativeDetailOrder.indexOf(settings.narrativeDetail)
  return i >= 0 ? i : 1
})
function onNarrativeDetailInput(e: Event) {
  const i = Number((e.target as HTMLInputElement).value)
  void settings.setNarrativeDetail(narrativeDetailOrder[i] ?? 'normal')
}

// ===== 多智能体专属设置 =====
const maAutoAdvance = computed(() => ma.ma?.autoAdvance ?? settings.maAutoAdvance)
const maHeartbeat = computed(() => ma.ma?.heartbeatInterval ?? settings.maNarratorHeartbeat)
async function ensureMa() {
  const id = worldStore.currentWorldId
  if (id) await ma.open(id)
}
async function onMaAutoAdvanceInput(e: Event) {
  const n = Math.round(Number((e.target as HTMLInputElement).value))
  if (!Number.isFinite(n)) return
  await ensureMa()
  await ma.patchMa({ autoAdvance: Math.max(1, Math.min(10, n)) })
}
async function onMaHeartbeatInput(e: Event) {
  const n = Math.round(Number((e.target as HTMLInputElement).value))
  if (!Number.isFinite(n)) return
  await ensureMa()
  await ma.patchMa({ heartbeatInterval: Math.max(1, Math.min(10, n)) })
}

// 特殊指令：当前生效的禁令（多智能体存 maState，普通模式存 WorldState）
const activeBans = computed(() =>
  isMultiAgent.value ? (ma.ma?.bannedEvents ?? []) : (adventure.bannedEvents ?? []),
)
function removeBan(text: string) {
  if (isMultiAgent.value) void ma.removeBanned(text)
  else void adventure.removeBanEvent(text)
}
</script>

<template>
  <div class="adventure-settings">
    <button class="settings-toggle" @click="open = !open">
      <span>冒险设置</span>
      <span class="settings-arrow">{{ open ? '▾' : '▸' }}</span>
    </button>
    <template v-if="open">
      <div class="setting-row">
        <span class="setting-label">叙事推进速度</span>
        <input
          type="range"
          class="difficulty-range"
          min="0"
          max="3"
          step="1"
          :value="narrativeSpeedIndex"
          @input="onNarrativeSpeedInput"
        />
        <span class="difficulty-value">{{ narrativeSpeedLabels[narrativeSpeedIndex] }}</span>
      </div>
      <div class="setting-row">
        <span class="setting-label">突发事件频率</span>
        <input
          type="range"
          class="difficulty-range"
          min="0"
          max="3"
          step="1"
          :value="eventFreqIndex"
          @input="onEventFreqInput"
        />
        <span class="difficulty-value">{{ eventFreqLabels[eventFreqIndex] }}</span>
      </div>
      <div class="setting-row">
        <span class="setting-label">描写细致程度</span>
        <input
          type="range"
          class="difficulty-range"
          min="0"
          max="3"
          step="1"
          :value="narrativeDetailIndex"
          @input="onNarrativeDetailInput"
        />
        <span class="difficulty-value">{{ narrativeDetailLabels[narrativeDetailIndex] }}</span>
      </div>
      <div v-if="narrativeDetailIndex >= 2" class="setting-hint">
        建议选择较大的允许模型输出的文本长度
      </div>
      <div class="setting-row">
        <span class="setting-label">游戏难度调整</span>
        <input
          type="range"
          class="difficulty-range"
          min="0"
          max="3"
          step="1"
          :value="difficultyIndex"
          @input="onDifficultyInput"
        />
        <span class="difficulty-value">{{ difficultyLabels[difficultyIndex] }}</span>
      </div>
      <!-- 允许改写只作用于普通模式的分页正文（双击最新页），多智能体消息流不适用 -->
      <label v-if="!isMultiAgent" class="setting-row">
        <span class="setting-label">允许改写</span>
        <input
          type="checkbox"
          :checked="settings.allowRewrite"
          @change="settings.setAllowRewrite(($event.target as HTMLInputElement).checked)"
        />
      </label>
      <template v-if="isMultiAgent">
        <div class="setting-row">
          <span class="setting-label">自动推进</span>
          <input
            type="range"
            class="difficulty-range"
            min="1"
            max="10"
            step="1"
            :value="maAutoAdvance"
            @input="onMaAutoAdvanceInput"
          />
          <span class="difficulty-value">{{ maAutoAdvance }} 拍</span>
        </div>
        <div class="setting-row">
          <span class="setting-label">旁白心跳</span>
          <input
            type="range"
            class="difficulty-range"
            min="1"
            max="10"
            step="1"
            :value="maHeartbeat"
            @input="onMaHeartbeatInput"
          />
          <span class="difficulty-value">{{ maHeartbeat }} 拍</span>
        </div>
        <div class="setting-hint">
          自动推进：每轮最多连续推进几拍（1 = 每次都由你发送）；轮到你的角色时立即暂停并重新计数。
          旁白心跳：连续多少拍没有旁白就强制插入一次，避免场景与伏笔过时。
        </div>
        <label class="setting-row">
          <span class="setting-label">上帝视角</span>
          <input
            type="checkbox"
            :checked="settings.maGodView"
            @change="settings.setMaGodView(($event.target as HTMLInputElement).checked)"
          />
        </label>
        <div v-if="settings.maGodView" class="setting-hint">
          标出你的角色不知情的消息，并显示旁白的伏笔清单。仅供复盘与排查，不影响剧情推进。
        </div>
      </template>
      <div class="commands-help">
        <button class="settings-toggle" @click="commandsOpen = !commandsOpen">
          <span>特殊指令</span>
          <span class="settings-arrow">{{ commandsOpen ? '▾' : '▸' }}</span>
        </button>
        <template v-if="commandsOpen">
          <p class="setting-hint">在输入框里写指令，可与其他文字混用；指令本身不会进入剧情。</p>
          <ul class="cmd-list">
            <li><code>（指令：终止事件，旧城门的火灾）</code>不再提及该事件并清理相关记录（10 回合）</li>
            <li><code>（指令：跳过，打斗过程）</code>用一句话带过，不展开</li>
            <li><code>（指令：换场，第二天清晨的城门口）</code>直接跳到下一个场景</li>
            <li><code>（指令：回顾，与铁匠的约定）</code>先简要回顾已知信息</li>
          </ul>
          <p class="setting-hint">括号与冒号全角/半角均可；只有带「指令：」前缀才会生效。</p>
          <div v-if="activeBans.length" class="ban-list">
            <p class="ban-title">生效中的禁令</p>
            <div v-for="b in activeBans" :key="b.text" class="ban-item">
              <span>{{ b.text }}（剩 {{ b.roundsLeft }} 回合）</span>
              <button class="ban-remove" @click="removeBan(b.text)">解除</button>
            </div>
          </div>
        </template>
      </div>
    </template>
  </div>
</template>

<style scoped>
.adventure-settings {
  border: 1px solid var(--border);
  border-radius: 10px;
  overflow: hidden;
}
.settings-toggle {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  background: var(--surface);
  border: none;
  color: var(--text);
  padding: 12px 14px;
  font-size: 14px;
  font-weight: 600;
  cursor: pointer;
}
.settings-arrow {
  color: var(--muted);
  font-size: 13px;
}
.setting-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 14px;
  border-top: 1px solid var(--border);
  background: var(--surface-2);
  cursor: pointer;
}
.setting-label {
  font-size: 13px;
  color: var(--text);
}
.setting-row input[type='checkbox'] {
  width: 16px;
  height: 16px;
  cursor: pointer;
  flex: none;
}
.difficulty-range {
  flex: 1;
  min-width: 0;
  accent-color: var(--active);
}
.difficulty-value {
  flex: none;
  font-size: 13px;
  color: var(--active);
  font-weight: 600;
  min-width: 44px;
  text-align: right;
}
.setting-hint {
  font-size: 12px;
  color: var(--muted);
  padding-left: 8px;
  margin-top: -4px;
  margin-bottom: 4px;
  line-height: 1.5;
}
.cmd-list {
  margin: 6px 0 4px;
  padding-left: 16px;
  font-size: 12px;
  line-height: 1.8;
  color: var(--muted);
}
.cmd-list code {
  color: #c9a227;
  font-size: 12px;
}
.ban-list {
  margin-top: 8px;
  font-size: 12px;
}
.ban-title {
  color: var(--muted);
  margin-bottom: 4px;
}
.ban-item {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  padding: 2px 0;
}
.ban-remove {
  background: none;
  border: 1px solid rgba(255, 255, 255, 0.16);
  border-radius: 6px;
  color: var(--muted);
  font-size: 11px;
  padding: 1px 8px;
  cursor: pointer;
}
</style>
