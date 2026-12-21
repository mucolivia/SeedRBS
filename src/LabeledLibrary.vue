<script setup>
// 标定页左侧的「历史标注库」侧栏：只读浏览 data/labeled_dataset/<作物>/。
//
// 与右侧的标注器互不影响：这里显示的是磁盘上已有标注的历史样本，
// 右侧正在标注的图片来自用户自己选的文件夹，不会混进来。
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { ChevronDown, ChevronRight, Database, RefreshCw, Search, X } from 'lucide-vue-next'
import { fullNameOf } from './datasetTools.js'
import { t } from './i18n.js'

const loading = ref(false)
const error = ref('')
const groups = ref([])
const search = ref('')
const collapsed = ref(new Set())
// 已经给过折叠初值的作物：刷新时只折叠新出现的，不覆盖用户手动展开的状态。
const seen = new Set()

const total = computed(() => groups.value.reduce((sum, group) => sum + group.total, 0))
const annotatedTotal = computed(() => groups.value.reduce((sum, group) => sum + group.annotated, 0))

// 搜索时只在已展开的作物里过滤文件名；作物本身始终可见，避免结果突然消失。
const visibleGroups = computed(() => {
  const keyword = search.value.trim().toLowerCase()
  return groups.value.map((group) => ({
    ...group,
    images: keyword ? group.images.filter((image) => image.name.toLowerCase().includes(keyword)) : group.images,
    hit: keyword ? group.images.some((image) => image.name.toLowerCase().includes(keyword)) || group.crop.toLowerCase().includes(keyword) : true,
  })).filter((group) => group.hit)
})

function labelOf(crop) {
  // "GL · 甘蓝" → "GL · Cabbage"。缩写是数据里的真实键，不翻译；
  // 后面那个中文名只是显示，所以要过 t()。
  const name = fullNameOf(crop)
  return name ? `${crop} · ${t(name)}` : crop
}

function toggle(crop) {
  const next = new Set(collapsed.value)
  if (next.has(crop)) next.delete(crop)
  else next.add(crop)
  collapsed.value = next
}

async function load() {
  loading.value = true
  error.value = ''
  try {
    const response = await fetch('/api/labeled-library')
    if (!response.ok) throw new Error(await response.text())
    const data = await response.json()
    groups.value = data.crops ?? []
    // 全部作物默认不展开：一个作物就有 200 张，20 个作物全展开会让侧栏卡住。
    // 只对「第一次见到的作物」给折叠初值，所以在页内手动展开过的分组，
    // 点刷新后不会被重新合上。
    const next = new Set(collapsed.value)
    for (const group of groups.value) {
      if (seen.has(group.crop)) continue
      seen.add(group.crop)
      next.add(group.crop)
    }
    collapsed.value = next
  } catch (failure) { error.value = t('读取标注库失败：{error}', { error: failure.message }) }
  finally { loading.value = false }
}

// 点缩略图看大图（只读预览，不进入标注流程）。
//
// 注意：预览层用 <Teleport to="body"> 挂到 body。
// 原来它直接写在本组件模板里，就成了 .sidebar 的后代 ——
// 标定页的侧栏与主内容是同级的 grid 列，主内容那一列（标注工作台卡片）
// 会盖在侧栏上面渲染，于是 z-index 再高也只在侧栏自己的层里管用，
// 图片看起来就是“置底”了。teleport 到 body 才是真正的顶层。
const preview = ref(null)
function openPreview(image) { preview.value = image }
function closePreview() { preview.value = null }

// Esc 关闭：弹层里没有输入框，直接监听 window 最稳（焦点可能还在侧栏的按钮上）。
function onKeydown(event) {
  if (event.key === 'Escape' && preview.value) closePreview()
}

onMounted(() => {
  load()
  window.addEventListener('keydown', onKeydown)
})
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown))
</script>

<template>
  <!-- 渲染在 App.vue 的 .sidebar 栅格列里，与「模型库」「GWAS 结果」共用同一条列。
       所以这里只排列内部件，不自己画边框 / 圆角 / 外边距。 -->
  <div class="sidebar-heading">
    <div class="brand-mark"><Database :size="19" :stroke-width="1.8" /></div>
    <div class="library-brand">
      <span class="brand-title">{{ t('历史标注库') }}</span>
      <span class="brand-subtitle">LABELED DATASET</span>
    </div>
    <button class="library-refresh" type="button" :title="t('重新读取')" :aria-label="t('重新读取')" :disabled="loading" @click="load">
      <RefreshCw :size="13" :class="{ spin: loading }" />
    </button>
  </div>

  <div class="sidebar-content">
    <div class="sidebar-section-title">
      <span>{{ t('样本') }}</span>
      <span class="count">{{ annotatedTotal }} / {{ total }}</span>
    </div>

    <label class="search-box">
      <Search :size="14" />
      <input v-model="search" type="search" :placeholder="t('按文件名筛选')" />
    </label>

    <p v-if="error" class="library-error">{{ error }}</p>
    <p v-else-if="loading" class="library-hint">{{ t('正在读取…') }}</p>
<p v-else-if="!groups.length" class="library-hint">{{ t('data/labeled_dataset/ 与 data/datasets/ 下都还没有作物样本') }}</p>

    <div class="library-tree">
      <section v-for="group in visibleGroups" :key="group.crop" class="crop-folder">
        <button class="crop-head" type="button" :class="{ folded: collapsed.has(group.crop) }" @click="toggle(group.crop)">
          <component :is="collapsed.has(group.crop) ? ChevronRight : ChevronDown" :size="13" class="crop-chev" />
          <span class="crop-name">{{ labelOf(group.crop) }}</span>
          <span class="crop-count">{{ group.annotated }}/{{ group.total }}</span>
        </button>
        <div v-if="!collapsed.has(group.crop)" class="crop-images">
          <button
            v-for="image in group.images"
            :key="image.name"
            type="button"
            class="crop-image"
            :title="`${group.crop}/${image.name}`"
            @click="openPreview(image)"
          >
            <span class="image-dot" :class="{ missing: !image.annotated }"></span>
            <span class="image-name">{{ image.name }}</span>
          </button>
          <p v-if="!group.images.length" class="library-hint">{{ t('没有匹配的文件') }}</p>
        </div>
      </section>
    </div>
  </div>

  <!-- 只读预览大图：teleport 到 body 才能盖住整页（详见 script 里那段注释）。
       三个关闭入口：右上角 X、底部「关闭」、Esc；点遮罩空白处也关。 -->
  <Teleport to="body">
    <div v-if="preview" class="preview-backdrop" role="presentation" @click.self="closePreview">
      <figure class="preview-box" role="dialog" aria-modal="true" :aria-label="preview.name">
        <!-- figcaption 必须是 figure 的**直接子元素**（套在 header 里会被判非法，
             Vite 会报 "<figcaption> cannot be child of <header>"）。
             所以让它自己承担这一行：里面放文件名和关闭按钮，布局靠 .preview-head 的 flex。 -->
        <figcaption class="preview-head">
          <span class="preview-name">{{ preview.name }}</span>
          <button class="preview-x" type="button" :title="t('关闭')" :aria-label="t('关闭')" @click="closePreview"><X :size="17" /></button>
        </figcaption>
        <img :src="preview.src" :alt="preview.name" />
        <button class="preview-close" type="button" @click="closePreview">{{ t('关闭') }}</button>
      </figure>
    </div>
  </Teleport>
</template>

<style scoped>
/* 列本身的宽度 / 贴左 / sticky / 右边框由全局 .sidebar 提供，这里只做列内部件 */
.library-brand { display: grid; gap: 3px; flex: 1; min-width: 0; }
.library-refresh { display: grid; place-items: center; width: 24px; height: 24px; flex: none; border: 1px solid #d7e1d0; border-radius: 6px; background: #fff; color: #5f7a68; cursor: pointer; }
.library-refresh:hover:not(:disabled) { background: #eff6ea; border-color: #a9c79c; }
.library-refresh:disabled { opacity: .45; cursor: not-allowed; }

.library-hint { margin: 0; padding: 12px 6px; font-size: 10px; line-height: 1.7; color: #98a396; text-align: center; }
.library-error { margin: 0; padding: 12px 6px; font-size: 10px; line-height: 1.7; color: #a3483f; text-align: center; }

/* 列表吃掉剩余高度并内部滚动，和模型的 .model-list-scroll 同一思路 */
.library-tree { flex: 1 1 auto; min-height: 0; min-width: 0; overflow-y: auto; overflow-x: hidden; scrollbar-width: thin; scrollbar-color: #b5c3b1 transparent; }
.crop-folder, .crop-images { min-width: 0; }
.crop-folder + .crop-folder { margin-top: 2px; }
.crop-head { display: flex; align-items: center; gap: 6px; width: 100%; padding: 8px 7px; border: 1px solid transparent; border-radius: 4px; background: transparent; color: var(--forest); font-size: 12px; font-weight: 700; text-align: left; cursor: pointer; }
.crop-head:hover { background: #eff3eb; }
.crop-chev { flex: none; color: #8d9a8b; }
.crop-name { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.crop-count { flex: none; padding: 0 6px; border-radius: 999px; background: #eaf1e2; color: #4c7048; font-size: 10px; font-weight: 600; font-variant-numeric: tabular-nums; }
.crop-images { display: grid; gap: 1px; padding: 2px 0 5px 16px; }
.crop-image { display: flex; align-items: center; gap: 6px; width: 100%; min-width: 0; padding: 5px 7px; border: 0; border-radius: 4px; background: transparent; color: #667a71; font-size: 11px; text-align: left; cursor: pointer; }
.crop-image:hover { background: #eff3eb; color: var(--forest); }
.image-dot { flex: none; width: 5px; height: 5px; border-radius: 50%; background: #6c9563; }
.image-dot.missing { background: #d3b06a; }
.image-name { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* 预览层：fixed 全屏 + 高 z-index。teleport 到 body 后 z-index 是在根层算的，
   1400 高于标注页的文件夹选择弹层（950）与标注弹窗（1000），不会被压住。 */
.preview-backdrop { position: fixed; inset: 0; z-index: 1400; display: grid; place-items: center; padding: 24px; background: rgba(12, 28, 22, .55); backdrop-filter: blur(2px); }
.preview-box { display: grid; gap: 10px; margin: 0; max-width: min(1100px, 92vw); max-height: 90vh; padding: 16px; border-radius: 14px; background: var(--sv-surface, #fff); box-shadow: 0 24px 64px rgba(20, 40, 28, .34); }
/* 头部一行：文件名 + 右上角 X。文件名可能很长，所以让它自己省略，不把 X 挤走。
   figcaption 是 figure 的直接子元素，这里给它 display:flex 来承担整行的排版。 */
.preview-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-width: 0; }
.preview-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; color: var(--sv-muted, #5f7266); }
.preview-x { flex: none; display: grid; place-items: center; width: 30px; height: 30px; padding: 0; border: 1px solid transparent; border-radius: 999px; background: transparent; color: var(--sv-muted, #5f7266); cursor: pointer; transition: background-color .16s ease, color .16s ease, border-color .16s ease; }
.preview-x:hover { background: var(--sv-soft, #eff6ea); border-color: var(--sv-line, #d7e1d0); color: var(--sv-green, #2f5f3c); }
.preview-box img { max-width: 100%; max-height: calc(90vh - 110px); object-fit: contain; border-radius: 8px; background: #f2f6ef; }
.preview-close { justify-self: end; padding: 7px 16px; border: 1px solid var(--sv-line, #d7e1d0); border-radius: 999px; background: var(--sv-surface, #fff); color: var(--sv-green, #4d6a57); font-size: 11px; font-weight: 600; cursor: pointer; }
.preview-close:hover { background: var(--sv-soft, #eff6ea); }

.spin { animation: spin 1s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }

/* 窄屏（单列）：列表收成可滚动的小块，不占满整屏 */
@media (max-width: 800px) {
  .library-tree { max-height: 260px; }
}
</style>
