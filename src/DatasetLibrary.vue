<script setup>
// 制作数据集页的左侧栏：列已有数据集（data/dataset/）。
// 渲染在 App.vue 的 .sidebar 栅格列里，与「模型库」「历史标注库」「GWAS 结果」
// 共用同一条列与同一套全局类（.sidebar-heading / .sidebar-content / .sidebar-section-title）。
// 所以这里只排「列里面装什么」，不自己画边框 / 圆角 / 外边距。
import { computed, ref } from 'vue'
import { ChevronDown, ChevronRight, Database, FolderOpen, Layers, Loader2, RefreshCw, Search, Trash2 } from 'lucide-vue-next'
import { t } from './i18n.js'

const props = defineProps({
  datasets: { type: Array, default: () => [] },
  loading: { type: Boolean, default: false },
  removing: { type: String, default: '' },
})
const emit = defineEmits(['view', 'remove', 'refresh'])

const search = ref('')
const collapsed = ref(new Set())

const keyword = computed(() => search.value.trim().toLowerCase())

const visible = computed(() => props.datasets.filter((item) => {
  if (!keyword.value) return true
  const haystack = `${item.id} ${(item.crops ?? []).map((crop) => crop.name).join(' ')} ${item.note ?? ''}`.toLowerCase()
  return haystack.includes(keyword.value)
}))

const totalSamples = computed(() => props.datasets.reduce((sum, item) => sum + item.splits.train + item.splits.val + item.splits.test, 0))

function toggle(id) {
  const next = new Set(collapsed.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  collapsed.value = next
}

const datasetTotal = (item) => item.splits.train + item.splits.val + item.splits.test
</script>

<template>
  <div class="sidebar-heading">
    <div class="brand-mark"><Database :size="19" :stroke-width="1.8" /></div>
    <div class="dataset-brand">
      <span class="brand-title">{{ t('已有数据集') }}</span>
      <span class="brand-subtitle">DATASET COLLECTION</span>
    </div>
    <button class="dataset-refresh" type="button" :disabled="loading" :title="t('重新读取')" :aria-label="t('重新读取')" @click="emit('refresh')">
      <RefreshCw :size="13" :class="{ spin: loading }" />
    </button>
  </div>

  <div class="sidebar-content">
    <div class="sidebar-section-title">
      <span>{{ t('数据集') }}</span>
      <span class="count">{{ datasets.length }}</span>
    </div>

    <label class="search-box">
      <Search :size="14" />
      <input v-model="search" type="search" :placeholder="t('按名称筛选')" :aria-label="t('按数据集名称筛选')" />
    </label>

    <p v-if="loading" class="dataset-note">{{ t('读取中…') }}</p>
    <p v-else-if="!datasets.length" class="dataset-note">{{ t('还没有数据集') }}</p>
    <p v-else-if="!visible.length" class="dataset-note">{{ t('没有匹配的数据集') }}</p>

    <div class="dataset-list">
      <section v-for="item in visible" :key="item.id" class="dataset-row" :class="{ folded: collapsed.has(item.id) }">
        <div class="dataset-row-head">
          <button class="dataset-toggle" type="button" :aria-expanded="!collapsed.has(item.id)" :title="collapsed.has(item.id) ? t('展开') : t('收起')" @click="toggle(item.id)">
            <component :is="collapsed.has(item.id) ? ChevronRight : ChevronDown" :size="13" />
          </button>
          <!-- 图标方块：与模型卡的 .model-icon 同一个尺寸 / 圆角 / 软绿底，
               让两类侧栏卡片并排看是同一套排版。 -->
          <span class="dataset-icon" aria-hidden="true"><Layers :size="16" :stroke-width="1.8" /></span>
          <button class="dataset-name" type="button" :title="item.path" @click="emit('view', item)">
            <strong>{{ item.id }}</strong>
            <small>
              <span class="dataset-kind" :class="item.readOnly ? 'archive' : 'owned'">{{ item.readOnly ? t('归档') : t('自建') }}</span>
              nc={{ item.nc }} · {{ t('{total} 张 · train {train} / val {val} / test {test}', { total: datasetTotal(item), train: item.splits.train, val: item.splits.val, test: item.splits.test }) }}
            </small>
          </button>
        </div>

        <div v-if="!collapsed.has(item.id)" class="dataset-actions">
          <span class="dataset-crops">
            <em v-for="crop in item.crops ?? []" :key="crop.name">{{ crop.name }}</em>
          </span>
          <button class="dataset-action" type="button" :title="t('查看详情')" @click="emit('view', item)"><FolderOpen :size="12" />{{ t('查看') }}</button>
          <!-- 只有「删除」对自建数据集有意义：归档数据集是外部产物，按钮不给。
               曾经这里还有一个「下载 zip」，已移除 —— 它靠 Compress-Archive 打包，
               目录一旦被并发改动（手动删除 / 重建）就报「找不到路径」，
               而且会把 GB 级 zip 读进服务进程内存。数据集直接取磁盘目录更方便。 -->
          <template v-if="!item.readOnly">
            <button class="dataset-action danger" type="button" :disabled="removing === item.id" :title="t('删除整个数据集目录')" @click="emit('remove', item)">
              <Loader2 v-if="removing === item.id" :size="12" class="spin" />
              <Trash2 v-else :size="12" />{{ t('删除') }}
            </button>
          </template>
          <span v-else class="dataset-readonly">{{ t('只读') }}</span>
        </div>
      </section>
    </div>

    <div class="sidebar-divider"></div>
    <div class="sidebar-info"><Database :size="16" /><span>{{ t('共 {n} 张样本', { n: totalSamples }) }}</span></div>
  </div>
</template>

<style scoped>
/* 列本身（宽度 / 贴左 / sticky / 右边框）由全局 .sidebar 提供，这里只做列内部件。
   卡片的「外观」（描边 / 圆角 / 悬浮底 / 图标方块 / 两行文案字号）写在
   visual-refresh.css 的 `.sidebar .dataset-*` 里，与模型卡共用同一套数值，
   这里不再重复一份 —— 两处写同一个圆角迟早会打架。 */
.dataset-brand { display: grid; gap: 3px; flex: 1; min-width: 0; }
.dataset-refresh { display: grid; place-items: center; width: 26px; height: 26px; flex: none; border: 1px solid var(--sv-line); border-radius: 8px; background: var(--sv-surface); color: var(--sv-muted); cursor: pointer; transition: background-color .14s ease, color .14s ease; }
.dataset-refresh:hover:not(:disabled) { background: var(--sv-soft); color: var(--sv-green); }
.dataset-refresh:disabled { opacity: .45; cursor: not-allowed; }

.dataset-note { margin: 0; padding: 14px 6px; font-size: 11px; color: var(--sv-muted); text-align: center; line-height: 1.7; }

/* 列表吃掉剩余高度并内部滚动，与模型库的 .model-list-scroll 同一思路 */
.dataset-list { flex: 1 1 auto; min-height: 0; overflow-y: auto; overflow-x: hidden; padding-right: 4px; scrollbar-width: thin; scrollbar-color: var(--sv-line) transparent; }

/* 卡片内部排版。display:block 是为了压掉全局 style.css 里 `.dataset-row` 的
   flex + space-between（那是另一页的旧标记），否则卡片会被拆成左右两块、窄得挤成一团。 */
.dataset-row { display: block; }
.dataset-row-head { display: flex; align-items: flex-start; gap: 9px; }
.dataset-toggle { display: grid; place-items: center; flex: none; width: 20px; height: 36px; padding: 0; border: 0; background: transparent; color: var(--sv-muted); cursor: pointer; transition: color .14s ease; }
.dataset-toggle:hover { color: var(--sv-green); }
.dataset-name { display: grid; gap: 3px; flex: 1; min-width: 0; padding: 0; border: 0; background: transparent; text-align: left; cursor: pointer; }
.dataset-name strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; transition: color .14s ease; }
.dataset-name small { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-variant-numeric: tabular-nums; }
.dataset-name:hover strong { color: var(--sv-green); }

/* 来源标签：自建（可写，data/dataset）vs 快照（只读，.opencode）。
   这两个字必须显眼一点 —— 快照用的是冻结协议数据，不能下载/删除，
   而且它的类别表可能与本应用固定的 GL/FQ/HL/HG 完全不同（所以旁边跟 nc）。 */
.dataset-kind { display: inline-block; margin-right: 4px; padding: 0 4px; border-radius: 3px; font-size: 9px; line-height: 14px; vertical-align: 1px; }
.dataset-kind.owned { background: var(--sv-soft, #eef2e9); color: var(--sv-muted, #7b8b76); }
.dataset-kind.snapshot { background: #fdf3e0; color: #8a6a24; }
/* 归档池（datasets/clean_source）：与快照同样只读，但来源不同，用另一色区分 */
.dataset-kind.archive { background: #e8eef6; color: #3c5a7a; }
.dataset-readonly { align-self: center; margin-left: auto; font-size: 9.5px; color: var(--sv-muted, #7b8b76); }

/* 操作行占满卡片内宽（不跟着图标缩进）：缩进 43px 后三个胶囊只能排到 2 行，
   卡片被撑到 190px 而侧栏只有 252px 宽 —— 卡片应该「横向满、纵向紧」。 */
.dataset-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; padding: 8px 0 0; }
.dataset-crops { display: flex; flex-wrap: wrap; gap: 4px; width: 100%; margin-bottom: 2px; }
/* 胶囊的颜色 / 描边 / 圆角 / 字号统一在 visual-refresh.css 的 `.sidebar .dataset-*` 里，
   这里只留排版尺寸，避免同一个圆角在两处各写一个值。 */
.dataset-crops em { font-style: normal; padding: 1px 7px; border-radius: 999px; font-weight: 700; }
.dataset-action { display: inline-flex; align-items: center; gap: 4px; padding: 4px 9px; border-width: 1px; border-style: solid; font-weight: 600; white-space: nowrap; cursor: pointer; transition: background-color .14s ease, color .14s ease; }
.dataset-action:disabled { opacity: .5; cursor: not-allowed; }

.spin { animation: spin 1s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
</style>
