<script setup>
// GWAS 页：只负责「选文件 + 校验 + 交给 Harness」。
//
// 具体跑流程（PLINK 转换 → 亲缘矩阵 → GEMMA LMM → 曼哈顿图）不在页面上做，
// 而是交给右侧的 Harness：页面把选好的 VCF/CSV 路径与三个接口的用法拼成指令，
// Harness 照着调 /api/gwas/validate、/api/gwas/run、/api/gwas/manhattan。
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { AlertTriangle, CheckCircle2, ChevronRight, FolderOpen, FolderUp, Loader2, RefreshCw, Send, Sparkles, X } from 'lucide-vue-next'
import { t } from './i18n.js'

const props = defineProps({
  // 曼哈顿图预览数据由 App.vue 从侧栏接过来（侧栏在 .sidebar 列里，本组件在内容区）
  preview: { type: Object, default: null },
})
const emit = defineEmits(['delegate', 'close-preview', 'finished'])

const vcf = ref('')
const phenotype = ref('')
const checking = ref(false)
const report = ref(null)
const error = ref('')
function closePreview() { emit('close-preview') }

// ── 输入缓存 ──────────────────────────────────────────────────
// 两类输入各有一个固定落点（data/GWAS/VCF 与 data/GWAS/CSV），页面默认就读那里。
// 打开页面先拉一次 /api/gwas/inputs：
//   · 拿到两个目录里已经缓存了什么（显示个数，省得进去才发现是空的）；
//   · 拿到上一次真正跑过的 VCF + 表型表，直接回填 —— 已经跑过的 GWAS 不用再选一遍。
const inputs = ref({ folders: {}, vcf: [], csv: [], last: null })
const inputsLoaded = ref(false)
const inputsError = ref('')
const prefilled = ref(false)

async function loadInputs() {
  inputsError.value = ''
  try {
    const response = await fetch('/api/gwas/inputs')
    if (!response.ok) throw new Error(await response.text())
    inputs.value = await response.json()
    inputsLoaded.value = true
    // 只在用户还没手动选过时回填，不覆盖正在编辑的选择
    const last = inputs.value.last
    if (last) {
      if (!vcf.value.trim() && last.vcf) { vcf.value = last.vcf; prefilled.value = true }
      if (!phenotype.value.trim() && last.phenotype) { phenotype.value = last.phenotype; prefilled.value = true }
    }
  } catch (failure) { inputsError.value = failure.message }
}

const folderHint = computed(() => ({
  vcf: inputs.value.folders?.vcf ?? 'data/GWAS/VCF',
  csv: inputs.value.folders?.csv ?? 'data/GWAS/CSV',
}))

// ── 文件选择器 ────────────────────────────────────────────────
const picking = ref(null) // 'vcf' | 'phenotype' | null
const browsing = ref(null)
const browseLoading = ref(false)
const browseError = ref('')

// 选择器要的 kind：VCF 选器只要 vcf，表型选器只要 table。
// 传给后端的 kind 同时决定「没选过时落到哪个默认目录」。
const pickerKind = computed(() => (picking.value === 'vcf' ? 'vcf' : 'table'))

async function loadFolder(path, kind = '') {
  browseLoading.value = true
  browseError.value = ''
  try {
    const query = path ? `path=${encodeURIComponent(path)}` : `kind=${encodeURIComponent(kind)}`
    const response = await fetch(`/api/gwas/files?${query}`)
    if (!response.ok) throw new Error(await response.text())
    browsing.value = await response.json()
  } catch (failure) { browseError.value = failure.message }
  finally { browseLoading.value = false }
}

function openPicker(kind) {
  picking.value = kind
  const current = kind === 'vcf' ? vcf.value : phenotype.value
  // 没选过 → 该类型自己的缓存目录（两个固定文件夹，而不是一个混合目录）
  if (!current) { loadFolder('', kind === 'vcf' ? 'vcf' : 'table'); return }
  // 选过 → 从文件所在目录继续，方便改选同目录下的另一个
  loadFolder(current.replace(/[\\/][^\\/]+$/, ''))
}

function chooseFile(path) {
  if (picking.value === 'vcf') vcf.value = path
  else phenotype.value = path
  report.value = null
  error.value = ''
  picking.value = null
}

const crumbs = computed(() => {
  const path = browsing.value?.path
  if (!path) return []
  const parts = path.split(/[\\/]/).filter(Boolean)
  return parts.map((label, index) => ({ label, path: parts.slice(0, index + 1).join('\\') }))
})

function closePicker() { picking.value = null; browseError.value = '' }
function onKeydown(event) { if (event.key === 'Escape' && picking.value) closePicker() }
window.addEventListener('keydown', onKeydown)
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown))
onMounted(() => { loadInputs() })

function formatSize(bytes) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${Math.round(bytes / 1024)} KB`
}

// ── 校验 ──────────────────────────────────────────────────────
//
// ⚠ 校验结果必须**绑定到它校验的那两个文件**。
//
// 以前 `report` 只在 check() 开头清空，于是：校验完 A → 换选 B 文件 →
// 页面还挂着 A 的 `ok=true` 与 A 的性状列表，点「交给 Harness 运行」会生成一份
// 「B 的路径 + A 的性状」的委托。Harness 照着 B 跑，却用 A 的性状名去筛 ——
// 轻则「没有选中任何有效性状」，重则把同名列当成 A 的口径报出去。
//
// 现在 report 里记下校验时的输入，`currentReport` 只在输入完全一致时才认。
let checkToken = 0
const validatedInputs = computed(() => ({ vcf: vcf.value.trim(), phenotype: phenotype.value.trim() }))
const currentReport = computed(() => {
  const data = report.value
  if (!data) return null
  const used = data.inputs
  if (!used) return null
  const now = validatedInputs.value
  if (used.vcf !== now.vcf || used.phenotype !== now.phenotype) return null
  return data
})

async function check() {
    if (!vcf.value.trim()) { error.value = t('请先选择基因型 VCF 文件'); return }
    if (!phenotype.value.trim()) { error.value = t('请再选择表型表（CSV / TSV）'); return }
  checking.value = true
  error.value = ''
  report.value = null
  // 并发保护：连续点两次「校验输入」时，先发的可能后返回，
  // 把后发的（对应新文件）结果盖掉。用 token 只认最后一次。
  const token = ++checkToken
  const asked = validatedInputs.value
  try {
    const response = await fetch('/api/gwas/validate', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(asked),
    })
    if (!response.ok) throw new Error(await response.text())
    const data = await response.json()
    if (token !== checkToken) return
    report.value = { ...data, inputs: asked }
  } catch (failure) {
    if (token !== checkToken) return
    error.value = t('校验失败：{error}', { error: failure.message })
  }
  finally { if (token === checkToken) checking.value = false }
}

// 换了文件就把旧校验作废 —— 不给「看起来还通过」的错觉。
watch([vcf, phenotype], () => {
  if (!report.value) return
  const used = report.value.inputs
  const now = validatedInputs.value
  if (!used || used.vcf !== now.vcf || used.phenotype !== now.phenotype) {
    report.value = null
    error.value = ''
  }
})

// ── 交给 Harness ──────────────────────────────────────────────
const canRun = computed(() => currentReport.value?.ok === true)

// 生成给 Harness 的指令：把路径、可用性状、接口用法和技能位置写清楚。
//
// 页面已经没有「本地直接运行」了（按要求删除）：跑关联分析这件事交给 Harness，
// 由它按 validate → run → 轮询 → manhattan 调接口。好处是过程有完整工具调用留痕，
// 中途还能追问「为什么这个性状的 p 值这么怪」。
const briefForHarness = computed(() => {
  // ⚠ 只认**当前输入对应的**那份校验结果（currentReport）。
  // 用 report.value 会把旧文件的性状名拼进新文件的委托里。
  const data = currentReport.value
  if (!data) return ''
  const traits = data.traits.map((trait) => trait.name).join('、')
  return [
    '请先读一遍 harness/skills/seeds-gwas/SKILL.md（GWAS 分析的技能说明），再按里面的约束帮我把这次分析跑完。',
    '',
    `基因型 VCF：${data.inputs.vcf}`,
    `表型表：${data.inputs.phenotype}`,
    `可对齐样本：${data.matched}（VCF ${data.genotype.sampleCount} 个样本）`,
    `可用性状（${data.traits.length}）：${traits}`,
    '',
    '校验已经通过了（ok=true），不必重跑 validate；直接按技能里的流程往下走：',
    '1) POST /api/gwas/run  {"vcf":"<上面的路径>","phenotype":"<上面的路径>","traits":["性状名"...],"name":"<结果目录名，可选>"}',
    '2) GET  /api/gwas 轮询 state（running/done/error）与 results[]',
    '3) POST /api/gwas/manhattan  {"assoc":"<results[].assoc>","title":"<性状名>"} 出图',
    '',
    '性状先问我选哪个，别默认全跑。接口清单也可以 GET /api/gwas/tools 自取。',
  ].join('\n')
})

function delegateToHarness() {
  if (!canRun.value) return
  emit('delegate', briefForHarness.value)
}

// 运行区为什么还不能点：直接把原因写在界面上，省得用户猜。
const blockReason = computed(() => {
  if (!vcf.value.trim()) return t('还没选基因型 VCF')
  if (!phenotype.value.trim()) return t('还没选表型表')
  if (!report.value) return t('还没校验，先点上面的「校验输入」')
  if (!currentReport.value) return t('文件已更换，之前的校验结果作废；请重新点「校验输入」')
  if (!currentReport.value.ok) return t('校验没通过，先按上面列出的问题修好输入')
  return ''
})
</script>

<template>
  <section class="tab-panel gwas-panel">
    <div class="section-heading">
      <div>
        <span class="eyebrow">GENETIC ASSOCIATION</span>
        <h2>{{ t('GWAS 关联分析') }}</h2>
      </div>
    </div>

    <!-- 目录约定：两类输入各一个固定目录，先告诉用户往哪放 -->
    <p class="gwas-folder-hint">
      <FolderOpen :size="14" />
      {{ t('基因型放') }} <code>{{ folderHint.vcf }}</code>{{ t('，表型表放') }} <code>{{ folderHint.csv }}</code>{{ t('；页面默认就读这两处，也可以选别处。') }}
    </p>

    <!-- 两栏：左栏输入与校验结果，右栏运行与结果。宽屏并排，窄屏回落单列。 -->
    <div class="gwas-body">
      <div class="gwas-column">

    <!-- ① 选文件 -->
    <div class="dataset-section">
      <div class="gwas-fields">
        <div class="gwas-field">
          <span class="field-label">{{ t('基因型 VCF') }}<em v-if="inputs.vcf?.length" class="field-cache">{{ t('缓存 {n} 个', { n: inputs.vcf.length }) }}</em></span>
          <button class="file-pick" type="button" @click="openPicker('vcf')">
            <FolderOpen :size="15" />
            <span class="file-path">{{ vcf || t('选择 .vcf / .vcf.gz') }}</span>
            <ChevronRight :size="15" class="file-arrow" />
          </button>
        </div>
        <div class="gwas-field">
          <span class="field-label">{{ t('表型表（CSV / TSV）') }}<em v-if="inputs.csv?.length" class="field-cache">{{ t('缓存 {n} 个', { n: inputs.csv.length }) }}</em></span>
          <button class="file-pick" type="button" @click="openPicker('phenotype')">
            <FolderOpen :size="15" />
            <span class="file-path">{{ phenotype || t('选择 .csv / .tsv') }}</span>
            <ChevronRight :size="15" class="file-arrow" />
          </button>
        </div>
      </div>

      <!-- 回填的是上次真正跑过的输入（来自 runs 的 manifest），不是猜的 -->
      <p v-if="prefilled && inputs.last" class="dataset-hint">{{ t('已回填上次跑过的输入（{run}）；要换就点上面重新选。', { run: inputs.last.run }) }}</p>
      <p v-if="inputsError" class="dataset-hint">{{ t('读输入缓存失败：{error}', { error: inputsError }) }}</p>
      <p v-else-if="inputsLoaded && !inputs.vcf?.length && !vcf" class="dataset-hint">
        {{ t('VCF 缓存为空。安装包未提供基因型，请选择自己的 VCF 和对应的材料级表型表。') }}
      </p>

      <div class="gwas-actions">
        <button class="outline-button" type="button" :disabled="checking || !vcf || !phenotype" @click="check">
          <RefreshCw :size="15" :class="{ spin: checking }" />{{ checking ? t('校验中…') : t('校验输入') }}
        </button>
      </div>
    </div>

    <p v-if="error" class="dataset-warning" role="alert">{{ error }}</p>

    <!-- ② 校验结果 -->
    <!-- 用 currentReport 而不是 report：后者只要校验过就一直挂着，
         换了文件还会显示上一份文件的样本数/性状/结论，看起来像「新文件也通过了」。 -->
    <div v-if="currentReport" class="dataset-section gwas-report">
      <div class="record-heading">
        <h3>
          <CheckCircle2 v-if="currentReport.ok" :size="16" class="ok-icon" />
          <AlertTriangle v-else :size="16" class="warn-icon" />
          {{ currentReport.ok ? t('输入可用，可以交给 Harness') : t('输入有问题，先修好再交给 Harness') }}
        </h3>
        <span>{{ currentReport.genotype.fileformat || 'VCF' }} · {{ t('匹配 {n} 个样本', { n: currentReport.matched }) }}</span>
      </div>

      <div class="gwas-facts">
        <div><span>{{ t('VCF 样本') }}</span><strong>{{ currentReport.genotype.sampleCount }}</strong></div>
        <div><span>{{ t('表型表样本') }}</span><strong>{{ currentReport.phenotype?.samples ?? '—' }}</strong></div>
        <div><span>{{ t('可对齐样本') }}</span><strong>{{ currentReport.matched }}</strong></div>
        <div><span>{{ t('分隔符') }}</span><strong>{{ currentReport.phenotype?.delimiter ?? '—' }}</strong></div>
        <div><span>{{ t('可用性状') }}</span><strong>{{ currentReport.traits.length }}</strong></div>
      </div>

      <ul v-if="currentReport.issues.length" class="gwas-list bad">
        <li v-for="item in currentReport.issues" :key="item">{{ item }}</li>
      </ul>
      <ul v-if="currentReport.warnings.length" class="gwas-list warn">
        <li v-for="item in currentReport.warnings" :key="item">{{ item }}</li>
      </ul>

      <div v-if="currentReport.traits.length" class="gwas-traits">
        <span v-for="trait in currentReport.traits" :key="trait.name" class="gwas-trait">
          {{ trait.name }}<em>{{ trait.observed }}</em>
        </span>
      </div>
    </div>

      </div><!-- /gwas-column -->

    <!-- ③ 运行（三步全部可见；未通过校验时置灰并写明原因）-->
    <div class="dataset-section gwas-delegate">
      <div class="record-heading">
        <h3><Sparkles :size="16" /> {{ t('运行') }}</h3>
        <span>{{ canRun ? t('输入已就绪') : t('等待输入就绪') }}</span>
      </div>

      <div class="gwas-caps">
        <div class="gwas-cap" :class="{ dim: !canRun }">
          <code>POST /api/gwas/validate</code>
          <span>{{ t('检查样本能否对齐、哪些列能当性状') }}</span>
        </div>
        <div class="gwas-cap" :class="{ dim: !canRun }">
          <code>POST /api/gwas/run</code>
          <span>{{ t('PLINK 转 bed → GEMMA LMM 逐性状关联') }}</span>
        </div>
        <div class="gwas-cap" :class="{ dim: !canRun }">
          <code>POST /api/gwas/manhattan</code>
          <span>{{ t('对 assoc 结果出曼哈顿图 PNG') }}</span>
        </div>
      </div>

      <p v-if="blockReason" class="gwas-block"><AlertTriangle :size="14" />{{ blockReason }}</p>

      <!-- 只有一个入口：交给 Harness。页面不再本地跑（原「本地直接运行」已按用户要求删除），
           避免同一件事有两条路径、结果与留痕对不上。 -->
      <div class="gwas-actions">
        <button class="primary-button" type="button" :disabled="!canRun" @click="delegateToHarness">
          <Send :size="15" />{{ t('交给 Harness 运行') }}
        </button>
      </div>

      <p class="dataset-hint">
        {{ t('关联分析由 Harness 调接口完成（技能：') }}<code>harness/skills/seeds-gwas/SKILL.md</code>{{ t('）。跑完的结果会出现在左侧历史里，点性状看曼哈顿图。') }}
      </p>
    </div>
    </div><!-- /gwas-body -->

    <!-- 文件选择弹层 -->
    <Teleport to="body">
      <div v-if="picking" class="picker-mask" @click.self="closePicker">
        <div class="picker-card" role="dialog" :aria-label="t('选择文件')">
          <header class="picker-head">
            <strong>{{ picking === 'vcf' ? t('选择基因型 VCF') : t('选择表型表') }}</strong>
            <button class="picker-close" type="button" :title="t('关闭')" @click="closePicker"><X :size="16" /></button>
          </header>
          <div class="picker-bar">
            <button class="picker-up" type="button" :disabled="!browsing?.parent" :title="t('上级目录')" @click="loadFolder(browsing.parent)"><FolderUp :size="15" /></button>
            <nav class="picker-crumbs">
              <template v-for="(crumb, index) in crumbs" :key="crumb.path">
                <span v-if="index" class="crumb-sep">\</span>
                <button type="button" :class="{ last: index === crumbs.length - 1 }" @click="loadFolder(crumb.path)">{{ crumb.label }}</button>
              </template>
            </nav>
          </div>
          <!-- 快捷入口：两个固定缓存目录 + 旧的 gwas/inputs。
               默认已经落到对应目录，这里是为了「选了别处之后能一步回来」。 -->
          <div v-if="browsing?.shortcuts?.length" class="picker-shortcuts">
            <button
              v-for="item in browsing.shortcuts" :key="item.key" class="picker-chip"
              type="button" :class="{ active: browsing.path === item.path }"
              @click="loadFolder(item.path)"
            >{{ item.key === 'vcf' ? t('VCF 缓存') : item.key === 'csv' ? t('CSV 缓存') : t('gwas/inputs') }}</button>
          </div>
          <div class="picker-body">
            <p v-if="browseError" class="picker-error"><AlertTriangle :size="14" />{{ browseError }}</p>
            <p v-else-if="browseLoading" class="picker-empty"><Loader2 :size="15" class="spin" />{{ t('读取中…') }}</p>
            <template v-else-if="browsing">
              <button v-for="dir in browsing.dirs" :key="dir.path" class="picker-row" type="button" @click="loadFolder(dir.path)">
                <FolderOpen :size="15" /><span class="picker-name">{{ dir.name }}</span><ChevronRight :size="14" class="picker-go" />
              </button>
              <button
                v-for="file in browsing.files" :key="file.path" class="picker-row"
                type="button" :disabled="picking === 'vcf' ? file.kind !== 'vcf' : file.kind !== 'table'"
                @click="chooseFile(file.path)"
              >
                <span class="file-dot" :class="file.kind"></span>
                <span class="picker-name">{{ file.name }}</span>
                <span class="file-size">{{ formatSize(file.size) }}</span>
              </button>
              <p v-if="!browsing.dirs.length && !browsing.files.length" class="picker-empty">{{ t('这个目录下没有可用的文件') }}</p>
            </template>
          </div>
        </div>
      </div>
    </Teleport>

    <!-- 曼哈顿图预览：点侧栏里的性状打开 -->
    <Teleport to="body">
      <div v-if="preview" class="preview-mask" @click.self="closePreview">
        <div class="preview-card" role="dialog" :aria-label="t('曼哈顿图预览')">
          <header class="preview-head">
            <div class="preview-title">
              <strong>{{ preview.title }}</strong>
              <small>{{ preview.runLabel }} · {{ preview.source === 'pipeline' ? t('本页运行') : preview.source === 'batch' ? t('历史批次') : t('图片目录') }}</small>
            </div>
            <button class="preview-close" type="button" :title="t('关闭')" @click="closePreview"><X :size="16" /></button>
          </header>
          <div class="preview-body">
            <img :src="preview.url" :alt="`${preview.title} Manhattan plot`" />
          </div>
          <footer class="preview-foot">
            <div class="preview-facts">
              <span v-if="preview.minP">{{ t('最小 p') }} <strong>{{ preview.minP.toExponential(2) }}</strong></span>
              <span v-if="preview.lead">Lead SNP <strong>{{ preview.lead }}</strong></span>
              <span v-if="preview.hits != null">{{ t('Bonferroni 命中') }} <strong>{{ preview.hits.toLocaleString() }}</strong></span>
              <span v-if="preview.samples">{{ t('样本') }} <strong>{{ preview.samples }}</strong></span>
              <span v-if="preview.validity && preview.validity !== 'valid'" class="preview-warn">{{ preview.validity }}</span>
            </div>
            <code class="preview-path">{{ preview.path }}</code>
          </footer>
        </div>
      </div>
    </Teleport>
  </section>
</template>

<style scoped>
/* 两栏布局已交给 App.vue 的 .workspace 网格（侧栏在 .sidebar 列），这里只排内容区 */
.gwas-panel { min-width: 0; align-content: start; }

/* 内容区两栏：左栏输入与校验结果，右栏运行与结果。
   原来单列通铺时，每块都被拉成整行宽的长条、按钮被挤到首屏之外，所以这里并排。
   ≤1080px 回落单列（与全局断点一致）。 */
.gwas-body { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.05fr); gap: 0 30px; align-items: start; }
.gwas-column { display: grid; gap: 0; min-width: 0; }
.gwas-body > .dataset-section { min-width: 0; }
@media (max-width: 1080px) {
  .gwas-body { grid-template-columns: minmax(0, 1fr); gap: 0; }
}

/* 目录约定提示 */
.gwas-folder-hint { display: flex; align-items: center; gap: 7px; margin: 0 0 4px; padding: 9px 12px; border: 1px dashed #cfdcc4; border-radius: 8px; background: rgba(247, 250, 243, .8); font-size: 11px; line-height: 1.6; color: #6b7b65; }
.gwas-folder-hint > svg { flex: none; color: #8fb884; }
.gwas-folder-hint code { padding: 1px 5px; border-radius: 3px; background: #eaf0e2; color: #3c5f43; font-size: 10px; }

.gwas-fields { display: grid; gap: 14px; }
.gwas-field { display: grid; gap: 6px; min-width: 0; }
.field-label { font-size: 10px; font-weight: 700; letter-spacing: .04em; color: #7b8b74; }
/* 字段旁的缓存计数：直接告诉用户那个固定目录里已经有什么，不用进去才知道是空的 */
.field-cache { margin-left: 6px; font-style: normal; font-weight: 600; color: #98a396; }
.file-pick { display: flex; align-items: center; gap: 9px; width: 100%; min-height: 44px; padding: 0 13px; border: 1px solid #d7e1d0; border-radius: 10px; background: #fff; color: #34503c; font-size: 12px; font-weight: 600; text-align: left; cursor: pointer; transition: border-color .16s ease, background .16s ease; }
.file-pick:hover { border-color: #a9c79c; background: #fbfdf8; }
.file-pick > svg:first-child { flex: none; color: #6f9a6a; }
.file-path { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.file-arrow { flex: none; color: #b3c2ad; }
.gwas-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; margin-top: 14px; }

.gwas-report .record-heading h3 { display: flex; align-items: center; gap: 7px; }
.ok-icon { color: #2f8a5f; }
.warn-icon { color: #a8543f; }
.gwas-facts { display: flex; flex-wrap: wrap; gap: 26px; padding: 14px 0; border-bottom: 1px solid #e8eee1; }
.gwas-facts > div { display: grid; gap: 4px; }
.gwas-facts span { font-size: 10px; color: #7b8b74; }
.gwas-facts strong { font-size: 16px; color: var(--forest); font-variant-numeric: tabular-nums; }
.gwas-list { display: grid; gap: 4px; margin: 12px 0 0; padding: 10px 12px; border-radius: 8px; list-style: none; font-size: 11px; line-height: 1.7; }
.gwas-list.bad { background: #fff4f2; border: 1px solid #efd4d1; color: #a3483f; }
.gwas-list.warn { background: #fdf8ec; border: 1px solid #eddfc2; color: #8a6a2a; }

.gwas-traits { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 14px; }
.gwas-trait { display: inline-flex; align-items: center; gap: 6px; padding: 5px 10px; border: 1px solid #e1ead9; border-radius: 999px; background: #fbfdf8; font-size: 11px; color: #34503c; }
.gwas-trait em { font-style: normal; font-size: 10px; color: #98a396; }

.gwas-delegate .record-heading h3 { display: flex; align-items: center; gap: 7px; }
.gwas-caps { display: grid; gap: 8px; margin-top: 12px; }
.gwas-cap { display: flex; flex-wrap: wrap; align-items: baseline; gap: 10px; padding: 9px 12px; border: 1px solid #e8eee1; border-radius: 8px; background: #fbfdf8; }
.gwas-cap.dim { opacity: .55; }
.gwas-cap code { font-size: 11px; font-weight: 700; color: #2f6b4a; }
.gwas-cap span { font-size: 11px; color: #7b8b74; }
/* 运行按钮为什么还不能点：直接把原因写出来 */
.gwas-block { display: flex; align-items: center; gap: 7px; margin: 12px 0 0; padding: 9px 12px; border: 1px solid #eddfc2; border-radius: 8px; background: #fdf8ec; color: #8a6a2a; font-size: 11px; }

.spin { animation: spin 1s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }

/* 文件选择弹层 */
.picker-mask { position: fixed; inset: 0; z-index: 900; display: grid; place-items: center; padding: 24px; background: rgba(31, 48, 37, .38); backdrop-filter: blur(2px); }
.picker-card { display: grid; grid-template-rows: auto auto minmax(0, 1fr); width: min(680px, 100%); max-height: min(600px, 84vh); border: 1px solid #dfe8d6; border-radius: 16px; background: #fff; box-shadow: 0 30px 70px -32px rgba(24, 44, 31, .5); overflow: hidden; }
.picker-head { display: flex; align-items: center; justify-content: space-between; padding: 14px 16px; border-bottom: 1px solid #eef2e8; }
.picker-head strong { font-size: 13px; color: #2f4a38; }
.picker-close { display: grid; place-items: center; width: 28px; height: 28px; border: 0; border-radius: 8px; background: transparent; color: #8a9789; cursor: pointer; }
.picker-close:hover { background: #f1f5ec; color: #34503c; }
.picker-bar { display: flex; align-items: center; gap: 8px; padding: 10px 12px; border-bottom: 1px solid #f1f4ec; background: #f8faf5; }
.picker-up { display: grid; place-items: center; width: 30px; height: 30px; flex: none; border: 1px solid #dde6d5; border-radius: 8px; background: #fff; color: #5f7a68; cursor: pointer; }
.picker-up:hover:not(:disabled) { border-color: #a9c79c; color: var(--forest); }
.picker-up:disabled { opacity: .4; cursor: not-allowed; }
.picker-crumbs { display: flex; align-items: center; gap: 2px; flex: 1; min-width: 0; overflow-x: auto; }
.picker-crumbs button { padding: 3px 6px; border: 0; border-radius: 6px; background: transparent; color: #5f7a68; font-size: 11px; font-weight: 600; white-space: nowrap; cursor: pointer; }
.picker-crumbs button:hover { background: #eaf1e2; color: var(--forest); }
.picker-crumbs button.last { color: #2f4a38; }
/* 快捷目录：两个固定缓存目录 + 旧 gwas/inputs。选到别处后能一步回来。 */
.picker-shortcuts { display: flex; flex-wrap: wrap; gap: 6px; padding: 8px 12px; border-bottom: 1px solid #f1f4ec; background: #fbfdf8; }
.picker-chip { padding: 4px 10px; border: 1px solid #dde6d5; border-radius: 999px; background: #fff; color: #5f7a68; font-size: 11px; font-weight: 600; cursor: pointer; }
.picker-chip:hover { border-color: #a9c79c; color: var(--forest); }
.picker-chip.active { border-color: #4c7048; background: #eaf1e2; color: #2f4a38; }
.crumb-sep { color: #c3cfbd; }
.picker-body { min-height: 0; overflow-y: auto; padding: 6px; }
.picker-row { display: flex; align-items: center; gap: 9px; width: 100%; padding: 9px 10px; border: 0; border-radius: 8px; background: transparent; color: #34503c; font-size: 12px; text-align: left; cursor: pointer; }
.picker-row:hover:not(:disabled) { background: #f2f8ec; }
.picker-row:disabled { opacity: .4; cursor: not-allowed; }
.picker-row > svg:first-child { flex: none; color: #6f9a6a; }
.picker-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
.picker-go { flex: none; color: #c3cfbd; }
.file-dot { flex: none; width: 9px; height: 9px; border-radius: 50%; background: #c3cfbd; }
.file-dot.vcf { background: #6f9a6a; }
.file-dot.table { background: #c9a353; }
.file-dot.plink { background: #9aa7c9; }
.file-size { flex: none; font-size: 10px; color: #98a396; font-variant-numeric: tabular-nums; }
.picker-empty, .picker-error { display: flex; align-items: center; gap: 8px; margin: 0; padding: 16px 12px; font-size: 11px; color: #8a9789; }
.picker-error { color: #a3483f; }

/* 曼哈顿图预览 */
.preview-mask { position: fixed; inset: 0; z-index: 950; display: grid; place-items: center; padding: 22px; background: rgba(20, 34, 26, .55); backdrop-filter: blur(3px); }
.preview-card { display: grid; grid-template-rows: auto minmax(0, 1fr) auto; width: min(1240px, 100%); max-height: calc(100vh - 44px); border: 1px solid #dfe8d6; border-radius: 14px; background: #fff; box-shadow: 0 30px 80px -30px rgba(16, 32, 22, .6); overflow: hidden; }
.preview-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 12px 16px; border-bottom: 1px solid #eef2e8; }
.preview-title { display: grid; gap: 2px; min-width: 0; }
.preview-title strong { font-size: 13px; color: #2f4a38; }
.preview-title small { font-size: 10px; color: #8a9789; }
.preview-close { display: grid; place-items: center; width: 28px; height: 28px; flex: none; border: 0; border-radius: 8px; background: transparent; color: #8a9789; cursor: pointer; }
.preview-close:hover { background: #f1f5ec; color: #34503c; }
/* 图片按宽度铺满，超高时自身滚动，不裁切脚注 */
.preview-body { min-height: 0; overflow: auto; background: #fbfdf8; padding: 10px; }
.preview-body img { display: block; width: 100%; height: auto; border-radius: 6px; }
.preview-foot { display: flex; flex-wrap: wrap; align-items: center; gap: 14px; padding: 10px 16px; border-top: 1px solid #eef2e8; background: #fbfdf8; }
.preview-facts { display: flex; flex-wrap: wrap; gap: 14px; font-size: 10px; color: #8a9789; }
.preview-facts strong { color: #34503c; }
.preview-warn { color: #a8543f; font-weight: 700; }
.preview-path { margin-left: auto; font-size: 10px; color: #a8b3a3; overflow-wrap: anywhere; }
</style>
