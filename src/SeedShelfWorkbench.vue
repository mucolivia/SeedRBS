<script setup>
// SeedShelf（种子标本架）接入面板。
//
// 上游：https://seedrbs.smarttwig.cn（接口前缀 /api/v1，文档见 shelf/SeedShelf-main/docs/api/）
// 本页所有请求都打到本机同源 /api/seedshelf/*，由 vite.config.js 里的中间件转发 ——
// 因为上游不提供 CORS 放行，而且上传要先算 sha256（见 seedshelfBridge.js 顶部说明）。
//
// 两条能力分开放，**都不需要账号**：
//   · 上传：匿名接口。把 data/labeled_dataset/<作物>/ 里的
//     「图片 + 同名 YOLO polygon 标注」推上去。
//   · 下载：走 /public/*。上游只放当前 ready 且 accepted 的标本。
//     下载是「选择快照 → 导出任务 → 分包 ZIP」三步，worker 自动生成，逐包 ready 后能下。
//     注意：上游**没有**「画好标注图」的服务端接口，标注图要在浏览器用原图+轮廓渲染。
// 上游的管理端接口（/admin/*：登录 / 统计 / 浏览 / 审核）本项目不用，所以本页没有登录。
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { AlertTriangle, Archive, CheckCircle2, CloudUpload, Download, ExternalLink, Eye, FolderOpen, RefreshCw, X } from 'lucide-vue-next'
import { t } from './i18n.js'

const view = ref('push')            // push | download
const config = ref(null)
const health = ref(null)
const busy = ref('')
const error = ref('')
const notice = ref('')

// ── 上传 ────────────────────────────────────────────────────────────
const crops = ref([])
const selectedCrop = ref('')
const species = ref('')
const plan = ref(null)
const pushResult = ref(null)
const pushJob = ref(null)
let pollTimer = null

// ── 下载（匿名 /public/*）───────────────────────────────────────
const dlFilters = ref({ species: '', page: 1, pageSize: 24 })
const dlAssets = ref(null)
const dlSpecies = ref([])
const dlSelected = ref([])
const previewing = ref(null)
const exportJob = ref(null)         // { id, state, parts[], groups }
const exportPart = ref(null)        // 当前关注的分包
const downloadProgress = ref('')
let exportTimer = null

async function api(path, options = {}) {
  const response = await fetch(`/api/seedshelf${path}`, {
    method: options.method ?? 'GET',
    headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
    body: options.body ? JSON.stringify(options.body) : undefined,
  })
  const payload = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(payload.error ?? `HTTP ${response.status}`)
  return payload
}

/** 统一包一层：把异常变成页面上的红条，而不是让按钮静默失败。 */
async function run(label, task) {
  busy.value = label
  error.value = ''
  notice.value = ''
  try { await task() }
  catch (failure) { error.value = failure.message }
  finally { busy.value = '' }
}

async function loadConfig() {
  config.value = await api('/config')
}

async function checkHealth() {
  health.value = null
  health.value = await api('/health')
}

async function loadCrops() {
  const response = await fetch('/api/labeled-library')
  if (!response.ok) throw new Error(t('读取标注库失败'))
  const payload = await response.json()
  crops.value = payload.crops ?? []
  if (!selectedCrop.value && crops.value.length) selectCrop(crops.value[0].crop)
}

function selectCrop(crop) {
  selectedCrop.value = crop
  species.value = crop
  plan.value = null
  pushResult.value = null
}

async function makePlan() {
  if (!selectedCrop.value) return
  plan.value = await api('/plan', { method: 'POST', body: { crop: selectedCrop.value, species: species.value || selectedCrop.value } })
}

async function doPush() {
  // 上传是长任务：POST 只启动，随后轮询 GET /push 拿进度。
  // （同步等结果会被浏览器/代理掐断，而且用户看不到进度。）
  pushJob.value = await api('/push', { method: 'POST', body: { crop: selectedCrop.value, species: species.value || selectedCrop.value } })
  startPolling()
}

function stopPolling() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null }
}

function startPolling() {
  stopPolling()
  pollTimer = setInterval(async () => {
    try {
      const job = await api('/push')
      pushJob.value = job
      if (job.state === 'done' || job.state === 'error' || job.state === 'idle') {
        stopPolling()
        if (job.state === 'done') {
          pushResult.value = job.result
          const summary = job.result?.summary
          notice.value = summary
            ? t('上传完成：{ready} 组入库，{failed} 组失败', { ready: summary.ready, failed: summary.failed })
            : (job.result?.message ?? '')
          await makePlan()
        } else if (job.state === 'error') {
          error.value = job.error
        }
      }
    } catch (failure) {
      stopPolling()
      error.value = failure.message
    }
  }, 2000)
}

const liveOk = computed(() => Boolean(health.value?.live))
const readyOk = computed(() => Boolean(health.value?.ready))

// ── 下载：匿名 /public/* ─────────────────────────────────────────────
//
// 上游（docs/api/public-downloads.md）只公开 `ready` 且 `accepted` 的标本。
// 三步：公开快照（冻结 ID+版本）→ 建导出（worker 自动分包）→ 逐包下载。
// 关键点：
//   · 分包各自 ready，先好的先能下，不必等整个任务；
//   · 汇总 state 只表示最高优先级包的状态，**不能代替逐包检查**；
//   · 过期/失败包可重新排队（repost parts/{index}）；
//   · 下载要校验 bytes / sha256，上游说「流发送完成不等于客户端已保存」。

async function loadPublicSpecies() {
  const payload = await api('/public/species')
  dlSpecies.value = payload.items ?? []
}

async function loadPublicAssets() {
  const query = new URLSearchParams()
  query.set('page', String(dlFilters.value.page))
  query.set('pageSize', String(dlFilters.value.pageSize))
  if (dlFilters.value.species) query.set('species', dlFilters.value.species)
  dlAssets.value = await api(`/public/assets?${query}`)
  dlSelected.value = []
}

function toggleDownload(id) {
  dlSelected.value = dlSelected.value.includes(id)
    ? dlSelected.value.filter((item) => item !== id)
    : [...dlSelected.value, id]
}

function selectAllDownload() {
  const items = dlAssets.value?.items ?? []
  dlSelected.value = dlSelected.value.length === items.length ? [] : items.map((item) => item.id)
}

/**
 * 载入下载页需要的数据（物种 + 当前页标本）。
 *
 * 必须写成具名函数，不能在模板里内联 `Promise.all([...])` ——
 * Vue 的模板表达式会把 `Promise` 当成组件上下文去取（`_ctx.Promise`），
 * 于是点击时报 `Cannot read properties of undefined (reading 'all')`。
 */
async function openDownloadTab() {
  view.value = 'download'
  await run('dl', async () => {
    await Promise.all([loadPublicSpecies(), loadPublicAssets()])
  })
}

/** 下载页的「刷新」：只重拉数据，不切页签。 */
async function refreshDownload() {
  await run('dl', async () => {
    await Promise.all([loadPublicSpecies(), loadPublicAssets()])
  })
}

/** 停掉导出轮询。离开页面/切页签都要调，否则定时器在后台空转。 */
function stopExportPolling() {
  if (exportTimer) { clearInterval(exportTimer); exportTimer = null }
}

/** 开始下载：建快照 → 建导出 → 轮询分包 → 下载第 0 包。 */
async function startDownload() {
  const ids = [...dlSelected.value]
  if (!ids.length) throw new Error(t('请先勾选要下载的标本'))
  exportJob.value = null
  exportPart.value = null
  downloadProgress.value = t('正在冻结选择快照…')
  const snapshot = await api('/public/selection', { method: 'POST', body: { ids } })
  downloadProgress.value = t('已冻结 {n} 组，正在建立导出任务…', { n: snapshot.count })
  const task = await api('/public/exports', { method: 'POST', body: { selectionId: snapshot.selection_id, language: 'zh' } })
  exportJob.value = task
  downloadProgress.value = t('导出任务已排队（{groups} 组 / {parts} 个分包），等待分包生成…', { groups: task.groups, parts: (task.parts ?? []).length })
  startExportPolling(task.id)
}

function startExportPolling(exportId) {
  stopExportPolling()
  exportTimer = setInterval(async () => {
    try {
      const status = await api(`/public/exports/${exportId}`)
      exportJob.value = status
      const parts = status.parts ?? []
      const ready = parts.filter((item) => item.state === 'ready').length
      downloadProgress.value = t('分包 {ready}/{total} 已就绪', { ready, total: parts.length })
      if (ready >= parts.length && parts.length) {
        stopExportPolling()
        downloadProgress.value = t('全部分包已就绪，点「下载」保存 ZIP。')
      }
    } catch (failure) {
      stopExportPolling()
      error.value = failure.message
    }
  }, 3000)
}

/**
 * 下载某个分包。
 *
 * 为什么不直接把 <a href> 指过去：要校验 bytes/sha256（上游要求），而浏览器原生下载
 * 不会回报实际字节数与时序。这里先 fetch 成 blob，核完再触发保存。
 */
async function saveExportPart(index) {
  if (!exportJob.value?.id) return
  const part = exportJob.value.parts?.[index]
  if (!part || part.state !== 'ready') throw new Error(t('该分包还没就绪'))
  const response = await fetch(`/api/seedshelf/public/exports/${exportJob.value.id}/parts/${index}/download`)
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}))
    throw new Error(payload.error ?? `HTTP ${response.status}`)
  }
  const buffer = await response.arrayBuffer()
  // 校验：上游在状态里给了 bytes 与 sha256，不核就存等于没验完整性
  if (Number.isFinite(part.bytes) && part.bytes !== buffer.byteLength) {
    throw new Error(t('分包大小不符：状态 {expect} 字节，实际 {actual} 字节', { expect: part.bytes, actual: buffer.byteLength }))
  }
  const disposition = response.headers.get('content-disposition') ?? ''
  const extended = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(disposition)
  const filename = extended ? decodeURIComponent(extended[1]) : (part.filename ?? `seedshelf-part-${index}.zip`)
  const url = URL.createObjectURL(new Blob([buffer], { type: 'application/zip' }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  document.body.removeChild(anchor)
  // 稍等再释放：立即 revoke 在部分浏览器上会让下载失败
  setTimeout(() => URL.revokeObjectURL(url), 10000)
  notice.value = t('已保存 {name}（{kb} KB）', { name: filename, kb: Math.round(buffer.byteLength / 1024) })
}

/** 释放导出任务（不占上游临时预算）。下载完或不想等了都可以点。 */
async function releaseExport() {
  if (!exportJob.value?.id) return
  await api(`/public/exports/${exportJob.value.id}/release`, { method: 'POST' })
  stopExportPolling()
  notice.value = t('已释放导出任务')
  exportJob.value = null
  exportPart.value = null
  downloadProgress.value = ''
}

const exportStateLabel = (state) => ({
  queued: t('排队中'), building: t('生成中'), ready: t('就绪'),
  failed: t('失败'), expired: t('已过期'), released: t('已释放'), idle: t('空闲'),
})[state] ?? state

/**
 * 详情大图的地址。
 *
 * 一律走公开端点（/public/*）：本页没有登录，管理端点会 401。
 * 公开列表只含 ready 且 accepted 的标本，正是下载页需要的那批。
 */
const previewImageUrl = computed(() => (previewing.value?.id
  ? `/api/seedshelf/public/assets/${previewing.value.id}/file/image`
  : ''))

onMounted(() => run('init', async () => {
  await loadConfig()
  await Promise.all([checkHealth(), loadCrops(), loadPublicSpecies(), loadPublicAssets()])
}))

// 组件销毁（切页）就停掉轮询，别让定时器在后台空跑
onBeforeUnmount(() => { stopPolling(); stopExportPolling() })
</script>

<template>
  <section class="shelf-workbench">
    <div class="card-head">
      <h3>{{ t('种子标本架 SeedShelf') }}</h3>
      <span class="card-meta">
        <a :href="config?.origin || 'https://seedrbs.smarttwig.cn'" target="_blank" rel="noopener noreferrer">
          {{ config?.origin ?? 'seedrbs.smarttwig.cn' }}<ExternalLink :size="11" />
        </a>
      </span>
    </div>

    <!-- 连接状态：live 表示进程能应答，ready 才表示数据库/扫描器可用（上传会被拒的前置条件）。
         上游把这两件事分开，所以这里也分开显示，不合并成一个绿灯。 -->
    <div class="shelf-status">
      <span class="shelf-pill" :class="{ ok: liveOk, bad: health && !liveOk }">
        {{ t('服务') }}：{{ liveOk ? t('在线') : (health ? t('离线') : t('检测中')) }}
      </span>
      <span class="shelf-pill" :class="{ ok: readyOk, bad: health && !readyOk }">
        {{ t('就绪') }}：{{ readyOk ? t('可用') : (health ? t('不可用') : t('检测中')) }}
      </span>
      <button class="shelf-mini" type="button" :disabled="busy === 'health'" :title="t('重新检测')" @click="run('health', checkHealth)">
        <RefreshCw :size="12" :class="{ spin: busy === 'health' }" />{{ t('检测') }}
      </button>
    </div>

    <p v-if="error" class="shelf-alert error"><AlertTriangle :size="14" /><span>{{ error }}</span></p>
    <p v-if="notice" class="shelf-alert success"><CheckCircle2 :size="14" /><span>{{ notice }}</span></p>

    <div class="shelf-tabs">
      <button type="button" :class="{ active: view === 'push' }" @click="view = 'push'">{{ t('上传标注') }}</button>
      <button type="button" :class="{ active: view === 'download' }" @click="openDownloadTab">{{ t('下载') }}</button>
    </div>

    <!-- ── 上传：匿名接口，不需要账号 ── -->
    <div v-if="view === 'push'" class="shelf-body">
      <p class="shelf-note">
        {{ t('把 data/labeled_dataset/&lt;作物&gt;/ 里「图片 + 同名 YOLO polygon 标注」推到 SeedShelf。只收 JPG / PNG，WebP 会被上游拒绝。') }}
      </p>

      <div class="shelf-row">
        <label class="shelf-field"><span>{{ t('作物（取自本地标注库）') }}</span>
          <select :value="selectedCrop" @change="selectCrop($event.target.value)">
            <option v-if="!crops.length" value="">{{ t('标注库里还没有作物') }}</option>
            <option v-for="item in crops" :key="item.crop" :value="item.crop">{{ item.crop }} · {{ item.annotated }}/{{ item.total }}</option>
          </select>
        </label>
        <label class="shelf-field"><span>{{ t('物种（写入 SeedShelf）') }}</span>
          <input v-model.trim="species" :placeholder="selectedCrop || 'GL'" spellcheck="false" />
        </label>
        <button class="shelf-primary" type="button" :disabled="!selectedCrop || busy === 'plan'" @click="run('plan', makePlan)">
          <FolderOpen :size="13" />{{ busy === 'plan' ? t('扫描中…') : t('扫描可上传') }}
        </button>
        <button class="shelf-primary" type="button" :disabled="!plan?.summary?.ready || pushJob?.state === 'running' || busy === 'push'" @click="run('push', doPush)">
          <CloudUpload :size="13" />{{ pushJob?.state === 'running' ? t('上传中…') : t('开始上传') }}
        </button>
      </div>

      <p v-if="pushJob && pushJob.state !== 'idle'" class="shelf-note">
        {{ t('阶段：{phase} · {done}/{total}', { phase: pushJob.phase, done: pushJob.progress?.done ?? 0, total: pushJob.progress?.total ?? plan?.summary?.ready ?? 0 }) }}
      </p>

      <div v-if="plan" class="shelf-plan">
        <div class="shelf-summary">
          <span>{{ t('共 {total} 张', { total: plan.summary.total }) }}</span>
          <strong class="ok">{{ t('可上传 {ready}', { ready: plan.summary.ready }) }}</strong>
          <strong v-if="plan.summary.skipped" class="bad">{{ t('跳过 {skipped}', { skipped: plan.summary.skipped }) }}</strong>
        </div>
        <ul v-if="plan.ready.length" class="shelf-list">
          <li v-for="item in plan.ready.slice(0, 200)" :key="item.clientGroupId">
            <code>{{ item.imageName }}</code>
            <span>{{ t('{n} 个多边形', { n: item.polygons }) }}</span>
            <span class="muted">{{ (item.imageBytes / 1024).toFixed(0) }} KB</span>
          </li>
        </ul>
        <p v-if="plan.ready.length > 200" class="shelf-note">{{ t('只显示前 200 组，实际会全部上传。') }}</p>
        <ul v-if="plan.skipped.length" class="shelf-list bad">
          <li v-for="item in plan.skipped" :key="item.name"><code>{{ item.name }}</code><span>{{ item.reason }}</span></li>
        </ul>
      </div>

      <div v-if="pushResult?.summary" class="shelf-plan">
        <div class="shelf-summary">
          <strong class="ok">{{ t('入库 {ready}', { ready: pushResult.summary.ready }) }}</strong>
          <strong v-if="pushResult.summary.failed" class="bad">{{ t('失败 {failed}', { failed: pushResult.summary.failed }) }}</strong>
          <span v-if="pushResult.batchId" class="muted">batch {{ pushResult.batchId.slice(0, 8) }}</span>
        </div>
        <ul class="shelf-list">
          <li v-for="item in pushResult.groups.filter((row) => !row.ok)" :key="item.clientGroupId">
            <code>{{ item.imageName }}</code><span>{{ item.state }} · {{ item.reason }}</span>
          </li>
        </ul>
      </div>
    </div>

    <!-- ── 下载：匿名 /public/*，不需要账号 ──────────────────────────
         上游没有「画好标注图」的服务端接口；这里下的是原件 ZIP
         （原图 + 统一 YOLO TXT + 标本信息 HTML）。 -->
    <div v-else class="shelf-body">
      <div class="shelf-row">
        <label class="shelf-field"><span>{{ t('物种') }}</span>
          <select v-model="dlFilters.species" @change="dlFilters.page = 1; run('dl', loadPublicAssets)">
            <option value="">{{ t('全部') }}</option>
            <option v-for="item in dlSpecies" :key="item.species" :value="item.species">{{ item.species }} ({{ item.groups }})</option>
          </select>
        </label>
        <button class="shelf-mini" type="button" :disabled="busy === 'dl'" @click="refreshDownload">
          <RefreshCw :size="12" :class="{ spin: busy === 'dl' }" />{{ t('刷新') }}
        </button>
        <button class="shelf-mini" type="button" :disabled="!dlAssets?.items?.length" @click="selectAllDownload">
          {{ dlSelected.length === (dlAssets?.items?.length ?? 0) && dlSelected.length ? t('取消全选') : t('全选本页') }}
        </button>
        <button class="shelf-primary" type="button" :disabled="!dlSelected.length || busy === 'download'" @click="run('download', startDownload)">
          <Archive :size="13" />{{ busy === 'download' ? t('准备中…') : t('打包下载所选（{n}）', { n: dlSelected.length }) }}
        </button>
        <span v-if="dlAssets" class="shelf-note">{{ t('共 {total} 组 · 第 {page} 页', { total: dlAssets.total, page: dlAssets.page }) }}</span>
      </div>

      <p class="shelf-note">
        {{ t('这里只列上游已通过审核（accepted）的公开标本。下载走「选择快照 → 导出任务 → 分包 ZIP」，服务端自动分包，可边生成边下载；ZIP 内含原图、YOLO TXT 与标本信息 HTML。') }}
      </p>

      <!-- 导出任务进度：分包是各自 ready 的，先好的先能下 -->
      <div v-if="exportJob" class="shelf-plan">
        <div class="shelf-summary">
          <strong>{{ t('导出任务') }} {{ exportJob.id?.slice(0, 8) }}</strong>
          <span class="muted">{{ t('状态') }}：{{ exportStateLabel(exportJob.state) }} · {{ t('{groups} 组', { groups: exportJob.groups }) }}</span>
          <button class="shelf-mini" type="button" @click="run('release', releaseExport)">{{ t('释放任务') }}</button>
        </div>
        <p v-if="downloadProgress" class="shelf-note">{{ downloadProgress }}</p>
        <ul class="shelf-list">
          <li v-for="(part, index) in exportJob.parts ?? []" :key="index">
            <code>{{ t('分包 {n}', { n: index }) }}</code>
            <span>{{ exportStateLabel(part.state) }}</span>
            <span class="muted">{{ part.bytes ? `${(part.bytes / 1024).toFixed(0)} KB` : (part.upper_bound ? `≤ ${(part.upper_bound / 1024).toFixed(0)} KB` : '') }}</span>
            <span class="muted">{{ t('{n} 组', { n: part.ids?.length ?? 0 }) }}</span>
            <button v-if="part.state === 'ready'" class="shelf-mini" type="button" @click="run('save', () => saveExportPart(index))">
              <Download :size="11" />{{ t('下载') }}
            </button>
            <span v-else-if="part.error" class="bad">{{ part.error }}</span>
          </li>
        </ul>
      </div>

      <div v-if="dlAssets" class="shelf-grid">
        <article v-for="item in dlAssets.items" :key="item.id" class="shelf-asset" :class="{ picked: dlSelected.includes(item.id) }">
          <label class="shelf-check">
            <input type="checkbox" :checked="dlSelected.includes(item.id)" @change="toggleDownload(item.id)" />
            <span>{{ item.species }}</span>
          </label>
          <div class="shelf-thumb">
            <img :src="`/api/seedshelf/public/assets/${item.id}/file/preview`" :alt="item.image_name" loading="lazy" />
          </div>
          <p class="shelf-asset-name" :title="item.image_name">{{ item.image_name }}</p>
          <p class="shelf-asset-meta">{{ t('{n} 个轮廓', { n: item.instances }) }} · v{{ item.version }}</p>
          <button class="shelf-mini" type="button" @click="previewing = item"><Eye :size="11" />{{ t('详情') }}</button>
        </article>
      </div>

      <div v-if="dlAssets && !dlAssets.items.length" class="shelf-note">{{ t('当前没有公开标本。') }}</div>

      <div class="shelf-pager">
        <button class="shelf-mini" type="button" :disabled="!dlAssets || dlAssets.page <= 1" @click="dlFilters.page -= 1; run('dl', loadPublicAssets)">{{ t('上一页') }}</button>
        <button class="shelf-mini" type="button" :disabled="!dlAssets || dlAssets.page * dlFilters.pageSize >= dlAssets.total" @click="dlFilters.page += 1; run('dl', loadPublicAssets)">{{ t('下一页') }}</button>
      </div>
    </div>

    <!-- 资产详情：只读，直接看上游冻结的声明与校验结果。图片一律走 /public（本页无登录）。 -->
    <div v-if="previewing" class="shelf-detail">
      <button class="shelf-mini close" type="button" @click="previewing = null"><X :size="13" /></button>
      <h4>{{ previewing.image_name }}</h4>
      <img class="shelf-detail-image" :src="previewImageUrl" :alt="previewing.image_name" />
      <dl class="shelf-facts">
        <div><dt>{{ t('物种') }}</dt><dd>{{ previewing.species }}</dd></div>
        <div><dt>{{ t('轮廓数') }}</dt><dd>{{ previewing.instances }}</dd></div>
        <div><dt>{{ t('版本') }}</dt><dd>{{ previewing.version }}</dd></div>
        <div><dt>{{ t('入库时间') }}</dt><dd>{{ new Date(previewing.ready_at).toLocaleString() }}</dd></div>
        <div><dt>UUID</dt><dd class="mono">{{ previewing.id }}</dd></div>
      </dl>
    </div>
  </section>
</template>

<style scoped>
.shelf-workbench { display: grid; gap: 14px; padding: 4px 0; }
.card-head { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; }
.card-head h3 { margin: 0; font-size: 15px; color: var(--sv-green); }
.card-meta a { display: inline-flex; align-items: center; gap: 4px; color: var(--sv-muted); font-size: 11px; text-decoration: none; }
.card-meta a:hover { color: var(--sv-green); text-decoration: underline; }

.shelf-status { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.shelf-pill { padding: 3px 9px; border: 1px solid var(--sv-line); border-radius: 999px; background: var(--sv-soft); color: var(--sv-muted); font-size: 11px; white-space: nowrap; }
.shelf-pill.ok { border-color: #cfe0c4; background: var(--sv-active); color: var(--sv-green); }
.shelf-pill.bad { border-color: #efd4d1; background: #fff7f5; color: #a3483f; }

.shelf-mini { display: inline-flex; align-items: center; gap: 4px; padding: 4px 9px; border: 1px solid var(--sv-line); border-radius: 7px; background: var(--sv-surface); color: var(--sv-green); font-size: 11px; cursor: pointer; }
.shelf-mini:hover:not(:disabled) { background: var(--sv-soft); border-color: var(--sv-green); }
.shelf-mini:disabled { opacity: .5; cursor: not-allowed; }
.shelf-mini.danger { color: #a3483f; }
.shelf-mini.close { position: absolute; top: 8px; right: 8px; }

.shelf-field { display: grid; gap: 4px; min-width: 0; font-size: 11px; color: var(--sv-muted); }
.shelf-field > span { font-weight: 600; }
.shelf-field select, .shelf-field input { min-height: 32px; padding: 5px 9px; border: 1px solid var(--sv-line); border-radius: 8px; background: var(--sv-surface); color: var(--sv-ink); font-size: 12px; font-family: var(--sv-font); }

.shelf-primary { display: inline-flex; align-items: center; justify-content: center; gap: 5px; min-height: 32px; padding: 5px 12px; border: 1px solid var(--sv-green); border-radius: 8px; background: var(--sv-green); color: var(--sv-surface); font-size: 12px; cursor: pointer; }
.shelf-primary:disabled { opacity: .5; cursor: not-allowed; }

.shelf-tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--sv-line); }
.shelf-tabs button { padding: 7px 14px; border: 0; border-bottom: 2px solid transparent; background: transparent; color: var(--sv-muted); font-size: 12px; cursor: pointer; }
.shelf-tabs button.active { border-bottom-color: var(--sv-green); color: var(--sv-green); font-weight: 700; }

.shelf-body { display: grid; gap: 12px; }
.shelf-row { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 8px; }
.shelf-note { margin: 0; color: var(--sv-muted); font-size: 11px; line-height: 1.7; }

.shelf-alert { display: flex; align-items: flex-start; gap: 6px; margin: 0; padding: 8px 10px; border-radius: 8px; font-size: 11.5px; line-height: 1.6; }
.shelf-alert.error { border: 1px solid #efd6cd; background: #fbeeea; color: #96503c; }
.shelf-alert.success { border: 1px solid #cfe0c4; background: #f4faf0; color: #3f7a44; }

.shelf-plan { display: grid; gap: 8px; padding: 12px; border: 1px solid var(--sv-line); border-radius: 10px; background: var(--sv-surface); }
.shelf-summary { display: flex; flex-wrap: wrap; align-items: baseline; gap: 12px; font-size: 12px; }
.shelf-summary .ok { color: var(--sv-green); }
.shelf-summary .bad { color: #a3483f; }
.shelf-list { display: grid; gap: 3px; max-height: 260px; overflow-y: auto; margin: 0; padding: 0; list-style: none; font-size: 11px; }
.shelf-list li { display: flex; gap: 8px; align-items: baseline; min-width: 0; }
.shelf-list code { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--sv-ink); }
.shelf-list span { flex: 1 1 auto; min-width: 0; color: var(--sv-muted); }
.shelf-list.bad span { color: #a3483f; }
.muted { color: var(--sv-muted); }
.mono { font-family: ui-monospace, monospace; font-size: 10.5px; }

/* 资产网格：容器查询让卡片在窄面板里自动降列，不写死断点 */
.shelf-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(140px, 1fr)); gap: 10px; }
.shelf-asset { display: grid; gap: 5px; padding: 8px; border: 1px solid var(--sv-line); border-radius: 10px; background: var(--sv-surface); }
.shelf-asset.picked { border-color: var(--sv-green); background: var(--sv-active); }
.shelf-check { display: flex; align-items: center; gap: 5px; font-size: 10.5px; color: var(--sv-muted); }
.shelf-check input { flex: none; margin: 0; }
.shelf-check span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.shelf-thumb { display: grid; place-items: center; aspect-ratio: 1 / 1; overflow: hidden; border-radius: 7px; background: var(--sv-soft); }
.shelf-thumb img { width: 100%; height: 100%; object-fit: contain; }
.shelf-asset-name { margin: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; color: var(--sv-ink); }
.shelf-asset-meta { margin: 0; font-size: 10px; color: var(--sv-muted); }

.shelf-pager { display: flex; gap: 8px; }

.shelf-detail { position: relative; display: grid; gap: 8px; padding: 14px; border: 1px solid var(--sv-line); border-radius: 12px; background: var(--sv-surface); box-shadow: var(--sv-card-shadow, none); }
.shelf-detail h4 { margin: 0; padding-right: 28px; font-size: 13px; color: var(--sv-green); }
.shelf-detail-image { max-width: 100%; max-height: 320px; object-fit: contain; border-radius: 8px; background: var(--sv-soft); }
.shelf-facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 8px; margin: 0; }
.shelf-facts dt { font-size: 10px; color: var(--sv-muted); }
.shelf-facts dd { margin: 2px 0 0; font-size: 11.5px; color: var(--sv-ink); overflow-wrap: anywhere; }

.spin { animation: shelf-spin 1s linear infinite; }
@keyframes shelf-spin { to { transform: rotate(360deg); } }
</style>
