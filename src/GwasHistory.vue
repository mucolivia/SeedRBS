<script setup>
// GWAS 侧栏内容 —— 渲染在 App.vue 的 .sidebar 栅格列里，
// 和「模型资源库」共用同一个列与同一套全局类（.sidebar-heading / .brand-mark /
// .brand-title / .brand-subtitle / .sidebar-section-title / .sidebar-info）。
// 所以这个组件只负责「列里面装什么」，不要再自己画边框、圆角和外边距。
//
// 数据来自 GET /api/gwas/history，三类来源：
//   pipeline —— 本页跑出来的（gwas/runs/<id>/manifest.json）
//   batch    —— 旧批次清单（gwas/**/MANHATTAN_*_MANIFEST.json）
//   figures  —— 只有图片没清单的目录
import { computed, onMounted, ref } from 'vue'
import { ChevronDown, ChevronRight, FlaskConical, Image as ImageIcon, RefreshCw } from 'lucide-vue-next'
import { t } from './i18n.js'

const emit = defineEmits(['preview'])

const runs = ref([])
const loading = ref(false)
const error = ref('')
const expanded = ref(new Set())
const activeRun = ref('')
const activeTrait = ref('')

const SOURCE_TONE = { pipeline: 'mine', batch: 'old', figures: 'loose' }
const sourceLabel = (source) => t({ pipeline: '本页运行', batch: '历史批次', figures: '图片目录' }[source] ?? source)

async function load() {
  loading.value = true
  error.value = ''
  try {
    const response = await fetch('/api/gwas/history')
    if (!response.ok) throw new Error(await response.text())
    const data = await response.json()
    runs.value = data.runs ?? []
    if (runs.value.length && !activeRun.value) {
      activeRun.value = runs.value[0].id
      expanded.value = new Set([runs.value[0].id])
    }
  } catch (failure) { error.value = failure.message }
  finally { loading.value = false }
}

onMounted(load)

function toggle(run) {
  const next = new Set(expanded.value)
  if (next.has(run.id)) next.delete(run.id)
  else next.add(run.id)
  expanded.value = next
  activeRun.value = run.id
}

function pick(run, trait) {
  if (!trait.image) return
  activeRun.value = run.id
  activeTrait.value = `${run.id}:${trait.trait}`
  emit('preview', {
    title: trait.trait,
    runLabel: run.label,
    source: run.source,
    url: trait.image.url,
    path: trait.image.path,
    minP: trait.minP,
    lead: trait.lead,
    validity: trait.validity,
    hits: trait.hits,
    threshold: run.threshold,
    samples: run.samples,
    folder: run.folder,
  })
}

const totalFigures = computed(() => runs.value.reduce((sum, run) => sum + (run.figureCount || 0), 0))

defineExpose({ reload: load })
</script>

<template>
  <!-- 标题块：与模型资源库完全同构 -->
  <div class="sidebar-heading">
    <div class="brand-mark"><FlaskConical :size="19" :stroke-width="1.8" /></div>
    <div class="gwas-brand">
      <span class="brand-title">{{ t('GWAS 结果') }}</span>
      <span class="brand-subtitle">ASSOCIATION RUNS</span>
    </div>
    <button class="gwas-refresh" type="button" :disabled="loading" :title="t('重新扫描')" :aria-label="t('重新扫描')" @click="load">
      <RefreshCw :size="13" :class="{ spin: loading }" />
    </button>
  </div>

  <div class="sidebar-content">
    <div class="sidebar-section-title">
      <span>{{ t('批次') }}</span>
      <span class="count">{{ runs.length }}</span>
    </div>

    <p v-if="error" class="gwas-note error">{{ error }}</p>
    <p v-else-if="loading" class="gwas-note">{{ t('扫描中…') }}</p>
    <p v-else-if="!runs.length" class="gwas-note">{{ t('当前工作区暂无关联结果。选择 VCF 与表型表并运行后，批次会显示在这里。') }}</p>

    <div class="gwas-scroll">
      <section v-for="run in runs" :key="run.id" class="gwas-run" :class="{ active: activeRun === run.id }">
        <button class="run-head" type="button" :aria-expanded="expanded.has(run.id)" @click="toggle(run)">
          <component :is="expanded.has(run.id) ? ChevronDown : ChevronRight" :size="13" class="run-caret" />
          <span class="run-copy">
            <strong>{{ run.label }}</strong>
            <small>
              <em :class="['run-src', SOURCE_TONE[run.source]]">{{ sourceLabel(run.source) }}</em>
              <span v-if="run.samples">{{ t('{n} 样本', { n: run.samples }) }}</span>
              <span v-if="run.figureCount">{{ t('{n} 张图', { n: run.figureCount }) }}</span>
            </small>
          </span>
        </button>

        <div v-if="expanded.has(run.id)" class="run-traits">
          <button
            v-for="trait in run.traits" :key="trait.trait"
            class="trait-row" type="button"
            :class="{ active: activeTrait === `${run.id}:${trait.trait}`, nofig: !trait.image }"
            :disabled="!trait.image"
            :title="trait.image ? trait.image.path : t('这个性状没有对应的曼哈顿图')"
            @click="pick(run, trait)"
          >
            <ImageIcon :size="12" class="trait-icon" />
            <span class="trait-name">{{ trait.trait }}</span>
            <span v-if="trait.validity && trait.validity !== 'valid'" class="trait-flag">{{ trait.validity }}</span>
          </button>
        </div>
      </section>
    </div>

    <div class="sidebar-divider"></div>
    <div class="sidebar-info"><ImageIcon :size="16" /><span>{{ t('共 {n} 张曼哈顿图', { n: totalFigures }) }}</span></div>
  </div>
</template>

<style scoped>
/* 只调整列内部件，不动列本身（列由全局 .sidebar 提供：宽度、贴左、sticky、边框） */
.gwas-brand { display: grid; gap: 3px; flex: 1; min-width: 0; }
.gwas-refresh { display: grid; place-items: center; width: 24px; height: 24px; flex: none; border: 1px solid var(--glass-line); border-radius: 6px; background: rgba(255, 255, 255, .8); color: #5f7a68; cursor: pointer; }
.gwas-refresh:hover:not(:disabled) { border-color: #a9c79c; color: var(--forest); }
.gwas-refresh:disabled { opacity: .5; }

.gwas-note { margin: 0; padding: 16px 6px; font-size: 10px; color: #98a396; text-align: center; line-height: 1.7; }
.gwas-note.error { color: #a3483f; }

/* 列表吃掉剩余高度并内部滚动，和模型列表的 .model-list-scroll 一个思路 */
.gwas-scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; overflow-x: hidden; padding-right: 3px; scrollbar-width: thin; scrollbar-color: #b5c3b1 transparent; }

.gwas-run { border: 1px solid transparent; border-radius: 4px; }
.gwas-run + .gwas-run { margin-top: 2px; }
.gwas-run.active { background: #eaf0e3; border-color: #cad6bd; }

/* 批次行：对齐 .model-item 的排版 */
.run-head { display: flex; align-items: flex-start; gap: 5px; width: 100%; padding: 9px 7px; border: 0; border-radius: 4px; background: transparent; text-align: left; cursor: pointer; }
.run-head:hover { background: #eff3eb; }
.run-caret { flex: none; margin-top: 3px; color: #94a690; }
.run-copy { display: grid; gap: 3px; min-width: 0; }
.run-copy strong { font-size: 12px; font-weight: 700; color: var(--forest); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.run-copy small { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; font-size: 9px; color: #8a9692; }
.run-src { font-style: normal; padding: 0 5px; border-radius: 3px; font-weight: 700; }
.run-src.mine { background: #dff0d8; color: #2f6b4a; }
.run-src.old { background: #ece6d4; color: #8a6a2a; }
.run-src.loose { background: #e6e9f2; color: #4b5b85; }

.run-traits { display: grid; gap: 1px; margin: 1px 0 7px 15px; padding-left: 6px; border-left: 1px solid #dde6d5; }
.trait-row { display: flex; align-items: center; gap: 6px; width: 100%; padding: 6px 7px; border: 1px solid transparent; border-radius: 4px; background: transparent; color: #667a71; font-size: 11px; text-align: left; cursor: pointer; }
.trait-row:hover:not(:disabled) { background: #eff3eb; color: var(--forest); }
.trait-row.active { background: #dcecd0; border-color: #a9c79c; color: var(--forest); font-weight: 700; }
.trait-row.nofig { opacity: .45; cursor: not-allowed; }
.trait-icon { flex: none; opacity: .55; }
.trait-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.trait-flag { flex: none; font-size: 8px; color: #a8543f; }

.spin { animation: spin 1s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }

/* 窄屏（单列）：让侧栏不占满整屏，收起为可滚动的小块 */
@media (max-width: 800px) {
  .gwas-scroll { max-height: 260px; }
}
</style>
