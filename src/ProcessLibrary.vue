<script setup>
// 侧栏的「过程目录」：把训练产物（data/run/runNN/<阶段>/<seed>/）列出来，
// 逐个阶段归档进模型库（data/model/）。
//
// 为什么放在侧栏而不是训练页底部：它和「模型库」是同一件事的两个入口 ——
// 一个看"有哪些权重能用"，一个看"有哪些刚训完还没归档的"。摆在一起、
// 一格切换比藏在训练页最下面好找（用户要求「与模型库并列，两者之间切换」）。
//
// 两条只读约束：
//   · 归档是复制，过程目录原样保留；
//   · 已归档的阶段不再显示按钮，只写「已在模型库」，避免重复点。
import { computed, onMounted, ref } from 'vue'
import { Archive, AlertTriangle, ChevronDown, ChevronRight, Loader2, RefreshCw } from 'lucide-vue-next'
import { t } from './i18n.js'

const emit = defineEmits(['refresh'])

const loading = ref(false)
const error = ref('')
const data = ref({ processRoot: 'data/run', libraryRoot: 'data/model', runs: [], summary: null })
const keyword = ref('')
const expanded = ref(new Set())
const archiving = ref('')

// 过程目录可能有几百个批次（实测 637）。默认只列最近 30 个，搜索时全量过滤 ——
// 侧栏只有 250px 宽，铺 600 行既滚不动也找不到。
const RECENT = 30

const rows = computed(() => {
  const needle = keyword.value.trim().toLowerCase()
  const all = (data.value.runs ?? []).filter((run) => run.stages.length)
  const matched = needle ? all.filter((run) => run.id.toLowerCase().includes(needle)) : all
  return matched.slice(0, needle ? 60 : RECENT)
})

const summary = computed(() => data.value.summary ?? { runs: 0, pending: 0, archived: 0 })
// 标题右侧的计数用「已归档 / 全部阶段包」。
// 不能直接写 pending/runs —— 阶段包总比批次多，1061/637 会被读成"进度超过 100%"。
const stageTotals = computed(() => {
  const archived = summary.value.archived ?? 0
  const pending = summary.value.pending ?? 0
  return { archived, total: archived + pending }
})
const totalMatched = computed(() => (data.value.runs ?? []).filter((run) => run.stages.length).length)

async function load() {
  loading.value = true
  error.value = ''
  try {
    const response = await fetch('/api/model-library')
    if (!response.ok) throw new Error(await response.text())
    data.value = await response.json()
  } catch (value) { error.value = value.message } finally { loading.value = false }
}

function toggle(runId) {
  const next = new Set(expanded.value)
  if (next.has(runId)) next.delete(runId)
  else next.add(runId)
  expanded.value = next
}

// 归档一个阶段：复制进模型库 → 重读本列表（状态要立刻变）+ 通知父级重读模型库清单。
async function archive(runId, stage) {
  const key = `${runId}/${stage}`
  if (archiving.value) return
  archiving.value = key
  error.value = ''
  try {
    const response = await fetch('/api/model-library/archive', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ runId, stage }),
    })
    if (!response.ok) throw new Error(await response.text())
    await load()
    emit('refresh')
  } catch (value) { error.value = t('归档失败：{error}', { error: value.message }) } finally { archiving.value = '' }
}

onMounted(load)
</script>

<template>
  <div class="sidebar-content process-library">
    <div class="sidebar-section-title">
      <span>{{ t('过程目录') }}</span>
      <span class="count">{{ stageTotals.archived }}/{{ stageTotals.total }}</span>
      <button class="process-refresh" type="button" :title="t('重新读取过程目录')" :aria-label="t('重新读取过程目录')" :disabled="loading" @click="load">
        <RefreshCw :size="12" :class="{ spin: loading }" />
      </button>
    </div>

    <p class="process-hint">{{ t('训练产物先落这里，归档（复制）进模型库后才能当下一轮起点。') }}</p>
    <label class="search-box">
      <input v-model="keyword" type="search" :placeholder="t('按批次号筛选')" :aria-label="t('按批次号筛选')" />
    </label>

    <p v-if="error" class="process-error">{{ error }}</p>
    <p v-else-if="loading && !rows.length" class="process-hint">{{ t('正在读取…') }}</p>
    <p v-else-if="!rows.length" class="process-hint">{{ t('过程目录里还没有训练批次。') }}</p>

    <div class="process-scroll">
      <section v-for="run in rows" :key="run.id" class="process-run">
        <button class="process-run-head" type="button" :aria-expanded="expanded.has(run.id)" @click="toggle(run.id)">
          <component :is="expanded.has(run.id) ? ChevronDown : ChevronRight" :size="12" class="process-chev" />
          <strong>{{ run.id }}</strong>
          <em>{{ run.archivedCount }}/{{ run.stages.length }}</em>
        </button>
        <div v-if="expanded.has(run.id)" class="process-stages">
          <div v-for="stage in run.stages" :key="`${run.id}-${stage.stage}-${stage.seed ?? 'x'}`" class="process-stage">
            <span class="process-stage-name">{{ stage.stage ?? '?' }}<em v-if="stage.seed">{{ stage.seed }}</em></span>
            <span class="process-stage-facts">nc={{ stage.classCount ?? '—' }}</span>
            <span v-if="stage.archived" class="process-done">{{ t('已在模型库') }}</span>
            <button
              v-else-if="stage.hasWeights"
              class="process-archive"
              type="button"
              :disabled="Boolean(archiving)"
              :title="t('归档到模型库')"
              @click="archive(run.id, stage.stage)"
            >
              <Loader2 v-if="archiving === `${run.id}/${stage.stage}`" :size="11" class="spin" />
              <Archive v-else :size="11" />
              {{ t('归档') }}
            </button>
            <span v-else class="process-done">{{ t('没有权重文件') }}</span>
          </div>
        </div>
      </section>
    </div>

    <p v-if="!keyword && totalMatched > rows.length" class="process-hint">{{ t('只列最近 {n} 个批次，用上面的搜索找更早的。', { n: RECENT }) }}</p>
    <p class="process-hint"><AlertTriangle :size="11" />{{ t('归档只复制，过程目录保持原样。') }}</p>
  </div>
</template>

<style scoped>
.process-library { min-width: 0; }
.sidebar-section-title { display: flex; align-items: center; gap: 6px; }
.sidebar-section-title .count { margin-left: auto; }
.process-refresh { display: grid; place-items: center; width: 20px; height: 20px; flex: none; border: 1px solid #d7e1d0; border-radius: 6px; background: #fff; color: #5f7a68; cursor: pointer; }
.process-refresh:disabled { opacity: .45; cursor: not-allowed; }
.process-hint { display: flex; align-items: flex-start; gap: 4px; margin: 0 0 6px; color: #98a396; font-size: 10px; line-height: 1.6; }
.process-hint svg { flex: none; margin-top: 2px; }
.process-error { margin: 0 0 6px; color: #a3483f; font-size: 10px; line-height: 1.6; }
.search-box { margin-bottom: 8px; }
.process-scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; scrollbar-width: thin; }
.process-run + .process-run { margin-top: 2px; }
.process-run-head { display: flex; align-items: center; gap: 5px; width: 100%; padding: 5px 6px; border: 0; border-radius: 5px; background: transparent; color: #3c5f43; font-family: inherit; font-size: 11px; text-align: left; cursor: pointer; }
.process-run-head:hover { background: #eff3eb; }
.process-run-head strong { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.process-run-head em { margin-left: auto; flex: none; font-style: normal; font-size: 9.5px; color: #8d9a8b; font-variant-numeric: tabular-nums; }
.process-chev { flex: none; color: #8d9a8b; }
.process-stages { display: grid; gap: 2px; padding: 2px 0 5px 14px; }
.process-stage { display: flex; align-items: center; gap: 6px; padding: 3px 5px; border-radius: 4px; font-size: 10px; }
.process-stage:hover { background: #f4f8ef; }
.process-stage-name { flex: none; min-width: 58px; color: #2f4a38; font-weight: 700; }
.process-stage-name em { margin-left: 4px; color: #98a396; font-style: normal; font-weight: 400; }
.process-stage-facts { flex: 1 1 auto; min-width: 0; color: #8d9a8b; font-variant-numeric: tabular-nums; }
.process-archive { display: inline-flex; align-items: center; gap: 3px; flex: none; padding: 2px 7px; border: 1px solid #a9c79c; border-radius: 999px; background: #fff; color: #3f7a44; font-family: inherit; font-size: 9.5px; cursor: pointer; }
.process-archive:hover:not(:disabled) { background: #eaf4e2; }
.process-archive:disabled { opacity: .5; cursor: progress; }
.process-done { flex: none; color: #98a396; font-size: 9.5px; }
.spin { animation: spin 1s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
</style>
