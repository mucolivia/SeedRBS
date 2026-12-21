<script setup>
// 后处理：把一份标注「弄干净」再交给下游。两件事：
//   ① 格式互转：同一文件夹内 JSON（LabelMe）↔ TXT（YOLO），不动图片、不删源文件；
//   ② 归档：把一个外来文件夹**审计通过后**放进「样本」（data/labeled_dataset/<作物>/）。
//
// 为什么归档放这里而不是轻标注页：归档是一次性的批量整理，与「逐张画框」是两种节奏；
// 而它在语义上又确实属于「后处理」（把别人的数据整理成我们的格式）。
//
// 审计与写入**分开两步**：审计只读，返回逐项结论；只有 ok=true 才让点归档。
// 一次误点不能把格式不对的数据写进样本 —— 那会让制作数据集页很久之后才报错。
import { computed, onBeforeUnmount, ref } from 'vue'
import { AlertTriangle, Archive, ArrowLeftRight, CheckCircle2, ChevronRight, FolderOpen, FolderUp, Loader2, Play, RefreshCw, Sparkles, X } from 'lucide-vue-next'
import { t } from './i18n.js'
import { pathForServer, pickNativeFolder } from './folderPicker.js'

const emit = defineEmits(['delegate'])

const folder = ref('data/labeled_dataset/GL')
const direction = ref('json2txt')
const overwrite = ref(false)
const busy = ref(false)
const result = ref(null)
const error = ref('')

const directionLabel = computed(() => (direction.value === 'json2txt' ? 'JSON → TXT' : 'TXT → JSON'))

// ── 文件夹定位器（转换与归档共用同一个弹层）──────────────────
// picking 记录「现在是谁在选」：'convert' 填转换目标，'archive' 填归档源。
const picking = ref(null)
const pickLoading = ref(false)
const pickError = ref('')
const browse = ref(null) // { path, parent, self, folders }

async function loadFolder(path) {
  pickLoading.value = true
  pickError.value = ''
  try {
    const response = await fetch(`/api/annotation-folders?path=${encodeURIComponent(path)}`)
    if (!response.ok) throw new Error(await response.text())
    browse.value = await response.json()
  } catch (failure) {
    pickError.value = failure.message
  } finally { pickLoading.value = false }
}

function openPicker(kind = 'convert') {
  picking.value = kind
  // 当前值可能是完整路径也可能为空，取它本身作为起点（归档指源目录、转换指目标目录）
  const current = (kind === 'archive' ? archivePath.value : folder.value || '').trim()
  loadFolder(current || 'data/labeled_dataset')
}

// ── 本机原生选目录 ────────────────────────────────────────
// 上方的「浏览工作区」弹层只能一层层点，而且只能在工作区里；
// 与轻标注的「选择图片文件夹」体验对齐：直接弹系统对话框，任意盘都能选。
const nativePicking = ref(null) // 'convert' | 'archive' | null
const workspaceRoot = ref('')

async function ensureWorkspaceRoot() {
  if (workspaceRoot.value) return workspaceRoot.value
  try {
    const response = await fetch('/api/workspace')
    if (response.ok) workspaceRoot.value = (await response.json()).root ?? ''
  } catch { /* 拿不到就退回绝对路径 */ }
  return workspaceRoot.value
}

async function pickNative(kind) {
  if (nativePicking.value) return
  nativePicking.value = kind
  error.value = ''
  archiveError.value = ''
  try {
    const current = (kind === 'archive' ? archivePath.value : folder.value || '').trim()
    const picked = await pickNativeFolder(current)
    if (picked) {
      const value = pathForServer(picked, await ensureWorkspaceRoot())
      if (kind === 'archive') { archivePath.value = value; archiveReport.value = null }
      else folder.value = value
    }
  } catch (failure) {
    if (kind === 'archive') archiveError.value = failure.message
    else error.value = failure.message
  } finally {
    nativePicking.value = null
  }
}

function closePicker() {
  picking.value = null
  pickError.value = ''
}

function chooseFolder(path) {
  if (picking.value === 'archive') {
    archivePath.value = path
    archiveReport.value = null
    archiveResult.value = null
  } else {
    folder.value = path
    result.value = null
  }
  closePicker()
}

// 面包屑：把 data/labeled_dataset/GL 拆成可点的层级
const crumbs = computed(() => {
  const path = browse.value?.path || ''
  if (!path || path === '.') return [{ label: '工作区', path: '.' }]
  const parts = path.split('/')
  return [{ label: '工作区', path: '.' }, ...parts.map((label, index) => ({ label, path: parts.slice(0, index + 1).join('/') }))]
})

// 当前目录里有没有可转换的标注 —— 决定「选择此文件夹」按钮是否可用
const convertibleHere = computed(() => {
  const self = browse.value?.self
  return Boolean(self && (self.json > 0 || self.txt > 0))
})
const selfCounts = computed(() => {
  const self = browse.value?.self
  if (!self) return ''
  return `${t('{n} 图', { n: self.images })} · ${t('{n} 个 JSON', { n: self.json })} · ${t('{n} 个 TXT', { n: self.txt })}`
})

function onKeydown(event) {
  if (event.key === 'Escape' && picking.value) closePicker()
}
window.addEventListener('keydown', onKeydown)
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown))

// ── 转换 ──────────────────────────────────────────────────────
async function convert() {
  busy.value = true
  error.value = ''
  result.value = null
  try {
    if (!folder.value.trim()) throw new Error(t('请先选择要转换的文件夹'))
    const response = await fetch('/api/annotation-convert', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folder: folder.value.trim(), direction: direction.value, overwrite: overwrite.value }),
    })
    if (!response.ok) throw new Error(await response.text())
    result.value = await response.json()
  } catch (failure) { error.value = t('转换失败：{error}', { error: failure.message }) }
  finally { busy.value = false }
}

// ── 归档：审计 → （可选）交给 Harness 复核 → 写入样本 ──────────────
// 三步刻意分开：
//   1. auditArchive()  只读，返回 { ok, crops[], blockers[], warnings[] }；
//   2. delegateAudit() 把审计结论 + 格式规则交给 Harness 复核（可选，但推荐）；
//   3. applyArchive()  只有 ok=true 才可用，服务端还会再审一遍。
const archivePath = ref('')
const archiveReport = ref(null)
const archiveResult = ref(null)
const archiveError = ref('')
const auditBusy = ref(false)
const applyBusy = ref(false)
const archiveCrop = ref('')          // 整批归档时只归某一类（空 = 全部）

async function auditArchive() {
  auditBusy.value = true
  archiveError.value = ''
  archiveReport.value = null
  archiveResult.value = null
  try {
    if (!archivePath.value.trim()) throw new Error(t('请先选择要归档的文件夹'))
    const response = await fetch('/api/labeled-archive/audit', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: archivePath.value.trim(), crop: archiveCrop.value.trim() || undefined }),
    })
    const payload = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(payload.error ?? t('审计失败'))
    archiveReport.value = payload
  } catch (failure) { archiveError.value = t('审计失败：{error}', { error: failure.message }) }
  finally { auditBusy.value = false }
}

async function applyArchive() {
  if (!archiveReport.value?.ok) return
  applyBusy.value = true
  archiveError.value = ''
  try {
    const response = await fetch('/api/labeled-archive/apply', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: archivePath.value.trim(), crop: archiveCrop.value.trim() || undefined }),
    })
    const payload = await response.json().catch(() => ({}))
    if (!response.ok) {
      // 服务端会重审一遍；不过就把它返回的报告直接顶上来
      if (payload.report) archiveReport.value = payload.report
      throw new Error(payload.error ?? t('归档失败'))
    }
    archiveResult.value = payload
  } catch (failure) { archiveError.value = t('归档失败：{error}', { error: failure.message }) }
  finally { applyBusy.value = false }
}

// 交给 Harness 复核：把审计结论与「什么样的数据才算合规」一起给它。
// 本地审计只能查格式（缺标注、坐标越界、JSON 结构）；语义问题（这批图是不是该作物、
// 标得对不对）只能靠模型看一眼。所以这一步不是多余的重复。
function delegateAudit() {
  const report = archiveReport.value
  if (!report) return
  emit('delegate', [
    '请先读一遍 harness/skills/seeds-annotation/SKILL.md（标定页面的技能说明，后处理是它的子页），再帮我复核这次归档。',
    '',
    `待归档目录：${report.folder}（布局：${report.layout === 'flat' ? '单作物平铺' : '多作物子目录'}）`,
    `目标：${report.target_root}/<作物>/`,
    `本地审计结论：${report.ok ? '通过' : '未通过'}`,
    `共 ${report.summary.crops} 个作物、${report.summary.pairs} 对「图片 + 标注」，其中 ${report.summary.collisions} 张同名会被跳过`,
    '',
    `blockers：${report.blockers.length ? `\n- ${report.blockers.join('\n- ')}` : '（无）'}`,
    `warnings：${report.warnings.length ? `\n- ${report.warnings.join('\n- ')}` : '（无）'}`,
    ...report.crops.map((item) => `  · ${item.crop}：${item.pairs} 对，标签格式 ${item.labelKinds.join('/') || '无'}，类 ID ${item.classIds.length ? item.classIds.join(',') : '—'}，目标${item.targetExists ? '已存在' : '将新建'}`),
    '',
    '我们样本的格式约定（请据此判断，不要自己发明一套）：',
    '1) data/labeled_dataset/<作物>/ 一层平铺：图片 + 同名标注（LabelMe .json 或单类 YOLO .txt）。',
    '2) 「一个作物文件夹 = 一个类」：写入时 YOLO 首列统一改成 0，LabelMe 的类名写在 label 字段里。',
    '3) 同名文件已存在时跳过，绝不覆盖。',
    '',
    '请回答：① 按上面的 blockers/warnings，这批数据能不能归档？② 有没有本地审计抓不到的问题（作物名与实际内容不符、标注明显错位、类别混乱）？③ 如果能归档，有没有必须先修的地方？',
    '拿不准就直说拿不准，不要为了让我满意而说「可以」。',
  ].join('\n'))
}

// 归档区与格式转换共用上面那个 picking 弹层（用 kind 区分是谁在选）
</script>

<template>
  <!-- 不再套外层绿框：与轻标注 / LabelMe 面板一样直接贴在页面上 -->
  <div class="convert-panel">
    <!-- ① 格式互转 -->
    <div class="convert-form">
      <div class="path-field convert-target">
        <span>{{ t('转换文件夹') }}</span>
        <div class="path-row">
          <input
            v-model.trim="folder" class="path-input" type="text"
            :placeholder="t('如 data/labeled_dataset/GL')"
            @keydown.enter="convert"
          />
          <button class="path-browse" type="button" :title="t('选择本机文件夹（任意盘）')" :aria-label="t('选择本机文件夹')" :disabled="nativePicking === 'convert'" @click="pickNative('convert')"><Loader2 v-if="nativePicking === 'convert'" :size="15" class="spin" /><FolderOpen v-else :size="15" /></button>
        </div>
      </div>

      <div class="convert-controls">
        <div class="convert-direction" role="group" :aria-label="t('转换方向')">
          <button type="button" :class="{ active: direction === 'json2txt' }" @click="direction = 'json2txt'">
            <ArrowLeftRight :size="14" />JSON → TXT
          </button>
          <button type="button" :class="{ active: direction === 'txt2json' }" @click="direction = 'txt2json'">
            <ArrowLeftRight :size="14" />TXT → JSON
          </button>
        </div>
        <label class="convert-overwrite"><input v-model="overwrite" type="checkbox" />{{ t('覆盖已存在') }}</label>
        <button class="primary-button" type="button" :disabled="busy || !folder" @click="convert">
          <Play :size="15" />{{ busy ? t('转换中…') : t('转换为 {direction}', { direction: directionLabel }) }}
        </button>
      </div>
    </div>

    <p v-if="error" class="convert-alert error"><AlertTriangle :size="15" />{{ error }}</p>

    <div v-if="result" class="convert-result">
      <p class="convert-summary">
        <CheckCircle2 :size="15" />
        {{ result.folder }} · {{ t('转换 {converted}，跳过 {skipped}，失败 {failed}', { converted: result.summary.converted, skipped: result.summary.skipped, failed: result.summary.failed }) }}
      </p>
      <div v-if="result.failed.length" class="convert-list">
        <strong>{{ t('失败') }}</strong>
        <p v-for="item in result.failed.slice(0, 20)" :key="item.name"><span>{{ item.name }}</span>{{ item.reason }}</p>
      </div>
      <div v-if="result.skipped.length" class="convert-list">
        <strong>{{ t('跳过') }}</strong>
        <p v-for="item in result.skipped.slice(0, 20)" :key="item.name"><span>{{ item.name }}</span>{{ item.reason }}</p>
      </div>
    </div>

    <!-- ② 归档：把外来文件夹审计后放进「样本」 -->
    <section class="archive-block" :aria-label="t('归档')">
      <div class="archive-head">
        <h3><Archive :size="15" />{{ t('归档到样本') }}</h3>
      </div>

      <div class="path-field archive-source">
        <span>{{ t('要归档的文件夹') }}</span>
        <div class="path-row">
          <input
            v-model.trim="archivePath" class="path-input" type="text"
            :placeholder="t('如 raw_batches/20261116_okra')"
            @keydown.enter="auditArchive"
          />
          <button class="path-browse" type="button" :title="t('选择本机文件夹（任意盘）')" :aria-label="t('选择本机文件夹')" :disabled="nativePicking === 'archive'" @click="pickNative('archive')"><Loader2 v-if="nativePicking === 'archive'" :size="15" class="spin" /><FolderOpen v-else :size="15" /></button>
        </div>
      </div>

      <div class="archive-controls">
        <label class="compact-input archive-crop">
          <span>{{ t('只归某一类（可空）') }}</span>
          <input v-model.trim="archiveCrop" type="text" :placeholder="t('单作物平铺时用，如 Okra')" />
        </label>
        <button class="outline-button" type="button" :disabled="auditBusy || !archivePath.trim()" @click="auditArchive">
          <RefreshCw :size="15" :class="{ spin: auditBusy }" />{{ auditBusy ? t('审计中…') : t('审计') }}
        </button>
        <button class="primary-button" type="button" :disabled="applyBusy || !archiveReport?.ok" :title="archiveReport?.ok ? t('写入样本（同名文件跳过）') : t('先审计通过才能归档')" @click="applyArchive">
          <Archive :size="15" />{{ applyBusy ? t('归档中…') : t('归档') }}
        </button>
        <button v-if="archiveReport" class="outline-button" type="button" @click="delegateAudit">
          <Sparkles :size="15" />{{ t('交给 Harness 复核') }}
        </button>
      </div>

      <p v-if="archiveError" class="convert-alert error"><AlertTriangle :size="15" />{{ archiveError }}</p>

      <!-- 审计报告：ok 与不 ok 用不同底色，blockers 逐条列出 -->
      <div v-if="archiveReport" class="archive-report" :class="{ bad: !archiveReport.ok }">
        <p class="archive-summary">
          <CheckCircle2 v-if="archiveReport.ok" :size="15" />
          <AlertTriangle v-else :size="15" />
          {{ archiveReport.ok ? t('审计通过，可以归档') : t('审计未通过，先修好下面列出的问题') }}
          <span class="archive-facts">
            {{ t('{n} 个作物 · {pairs} 对', { n: archiveReport.summary.crops, pairs: archiveReport.summary.pairs }) }}
            <template v-if="archiveReport.summary.collisions"> · {{ t('{n} 张同名会被跳过', { n: archiveReport.summary.collisions }) }}</template>
          </span>
        </p>

        <ul v-if="archiveReport.blockers.length" class="archive-list bad">
          <li v-for="item in archiveReport.blockers" :key="item">{{ item }}</li>
        </ul>
        <ul v-if="archiveReport.warnings.length" class="archive-list warn">
          <li v-for="item in archiveReport.warnings" :key="item">{{ item }}</li>
        </ul>

        <table class="archive-table">
          <thead><tr><th>{{ t('作物') }}</th><th class="num-cell">{{ t('对数') }}</th><th>{{ t('标签') }}</th><th class="num-cell">{{ t('类 ID') }}</th><th>{{ t('目标') }}</th></tr></thead>
          <tbody>
            <tr v-for="item in archiveReport.crops" :key="item.crop" :class="{ bad: item.blockers.length }">
              <th>{{ item.crop }}</th>
              <td class="num-cell">{{ item.pairs }}</td>
              <td>{{ item.labelKinds.join(' / ') || '—' }}</td>
              <td class="num-cell">{{ item.classIds.length ? item.classIds.join(',') : '—' }}</td>
              <td>{{ item.targetExists ? t('已存在（{n} 张同名跳过）', { n: item.collisions }) : t('将新建') }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div v-if="archiveResult" class="archive-result">
        <p class="convert-summary">
          <CheckCircle2 :size="15" />
          {{ t('已归档 {n} 对到样本', { n: archiveResult.archived }) }}
          <template v-if="archiveResult.skipped.length"> · {{ t('跳过 {n} 个同名文件', { n: archiveResult.skipped.length }) }}</template>
        </p>
        <p class="archive-folders">
          <span v-for="item in archiveResult.folders" :key="item.crop"><code>{{ item.target }}</code> {{ t('{n} 对', { n: item.copied }) }}</span>
        </p>
        <p class="converted-hint">{{ t('记账写在 {path}', { path: archiveResult.manifest }) }}</p>
      </div>
    </section>

    <!-- 文件夹选择弹层 -->
    <Teleport to="body">
      <div v-if="picking" class="picker-mask" @click.self="closePicker">
        <div class="picker-card" role="dialog" :aria-label="t('选择文件夹')">
          <header class="picker-head">
            <strong>{{ t('选择文件夹') }}</strong>
            <button class="picker-close" type="button" :title="t('关闭')" @click="closePicker"><X :size="16" /></button>
          </header>

          <div class="picker-bar">
            <button class="picker-up" type="button" :disabled="!browse?.parent" :title="t('上级目录')" @click="loadFolder(browse.parent)">
              <FolderUp :size="15" />
            </button>
            <nav class="picker-crumbs">
              <template v-for="(crumb, index) in crumbs" :key="crumb.path">
                <span v-if="index" class="crumb-sep">/</span>
                <button type="button" :class="{ last: index === crumbs.length - 1 }" @click="loadFolder(crumb.path)">{{ crumb.label }}</button>
              </template>
            </nav>
          </div>

          <div class="picker-body">
            <p v-if="pickError" class="picker-error"><AlertTriangle :size="14" />{{ pickError }}</p>
            <p v-else-if="pickLoading" class="picker-empty"><Loader2 :size="15" class="spin" />{{ t('读取中…') }}</p>
            <p v-else-if="!browse?.folders.length" class="picker-empty">{{ t('这个目录下没有子文件夹') }}</p>
            <button
              v-for="item in browse?.folders || []" :key="item.path"
              class="picker-row" type="button" @click="loadFolder(item.path)"
            >
              <FolderOpen :size="15" />
              <span class="picker-name">{{ item.name }}</span>
              <span class="picker-counts">
                <em v-if="item.images">{{ t('{n} 图', { n: item.images }) }}</em>
                <em v-if="item.json">{{ t('{n} 个 JSON', { n: item.json }) }}</em>
                <em v-if="item.txt">{{ t('{n} 个 TXT', { n: item.txt }) }}</em>
                <em v-if="!item.images && !item.json && !item.txt" class="dim">{{ t('空') }}</em>
              </span>
              <ChevronRight :size="14" class="picker-go" />
            </button>
          </div>

          <footer class="picker-foot">
            <span class="picker-self">
              <code>{{ browse?.path || '—' }}</code>
              <em v-if="selfCounts">{{ selfCounts }}</em>
            </span>
            <button class="primary-button" type="button" :disabled="!browse?.path || browse?.path === '.'" @click="chooseFolder(browse.path)">
              {{ t('选择此文件夹') }}
            </button>
          </footer>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
/* 无外层绿框：和轻标注 / LabelMe 面板一样是「无卡片」内容区 */
.convert-panel { display: grid; gap: 18px; padding: 4px 0 0; border: 0; border-radius: 0; background: none; }

/* 表单：目标文件夹独占一行（用全局 .path-field / .path-input / .path-row），
   操作控件一行，转换按钮靠右 */
.convert-form { display: grid; gap: 16px; }
.convert-target { min-width: 0; }

.convert-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
.convert-controls .primary-button { margin-left: auto; }
.convert-direction { display: inline-flex; gap: 4px; padding: 4px; border-radius: 10px; background: #eaf1e2; }
.convert-direction button { display: inline-flex; align-items: center; gap: 6px; padding: 7px 15px; border: 0; border-radius: 8px; background: transparent; color: #5f7a68; font-size: 12px; font-weight: 700; cursor: pointer; transition: background .16s ease, color .16s ease, box-shadow .16s ease; }
.convert-direction button:hover:not(.active) { color: var(--forest); }
.convert-direction button.active { background: #fff; color: var(--forest); box-shadow: 0 1px 3px rgba(38, 66, 50, .14); }
.convert-overwrite { display: inline-flex; align-items: center; gap: 6px; font-size: 11.5px; color: #466350; white-space: nowrap; cursor: pointer; }

.convert-alert { display: flex; align-items: center; gap: 7px; margin: 0; padding: 10px 12px; border-radius: 8px; font-size: 11px; line-height: 1.6; }
.convert-alert.error { background: #fff4f2; border: 1px solid #efd4d1; color: #a3483f; }
.convert-result { display: grid; gap: 10px; }
.convert-summary { display: flex; align-items: center; gap: 7px; margin: 0; padding: 10px 12px; border: 1px solid #cce9dd; border-radius: 8px; background: #f1faf5; color: #217458; font-size: 11px; line-height: 1.6; }
.convert-list { display: grid; gap: 3px; padding: 10px 12px; border: 1px solid #e8eee1; border-radius: 8px; background: #fff; }
.convert-list strong { font-size: 10px; color: #7b8b74; }
.convert-list p { display: flex; gap: 8px; margin: 0; font-size: 10px; line-height: 1.6; color: #8a9789; }
.convert-list p span { flex: none; color: #5f7a68; }

/* ── 归档 ── */
/* 与上面格式互转分区：一条上边框隔开，不另套卡片（整个后处理页是无卡片布局）。 */
.archive-block { display: grid; gap: 14px; padding-top: 18px; border-top: 1px solid #e6ece0; }
.archive-head { display: flex; align-items: baseline; gap: 12px; }
.archive-head h3 { display: flex; align-items: center; gap: 7px; margin: 0; font-size: 13px; color: #2f4a38; }
.archive-head h3 svg { color: var(--forest); }
.archive-source { min-width: 0; }
.archive-crop { min-width: 0; max-width: 240px; }
.archive-controls { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 12px; }

.archive-report { display: grid; gap: 10px; padding: 12px 14px; border: 1px solid #cce9dd; border-radius: 10px; background: #f5fbf7; }
.archive-report.bad { border-color: #efd4d1; background: #fff8f6; }
.archive-summary { display: flex; align-items: center; gap: 8px; margin: 0; font-size: 11.5px; font-weight: 700; color: #217458; }
.archive-report.bad .archive-summary { color: #a3483f; }
.archive-facts { margin-left: auto; font-weight: 600; color: #7b8b74; font-variant-numeric: tabular-nums; }
.archive-list { display: grid; gap: 3px; margin: 0; padding-left: 18px; font-size: 10.5px; line-height: 1.6; }
.archive-list.bad { color: #a3483f; }
.archive-list.warn { color: #8a6726; }
.archive-table { width: 100%; border-collapse: collapse; font-size: 10.5px; }
.archive-table th, .archive-table td { padding: 5px 8px; border-bottom: 1px solid #eef2e8; text-align: left; }
.archive-table thead th { font-size: 9.5px; font-weight: 700; color: #8a9789; letter-spacing: .03em; }
.archive-table tbody th { color: #2f4a38; }
.archive-table tr.bad th { color: #a3483f; }
.archive-table .num-cell { text-align: right; font-variant-numeric: tabular-nums; }
.archive-result { display: grid; gap: 8px; }
.archive-folders { display: flex; flex-wrap: wrap; gap: 6px 14px; margin: 0; font-size: 10.5px; color: #5f7a68; }
.archive-folders code { color: #3c5f43; }
.converted-hint { margin: 0; font-size: 10px; color: #98a396; }

/* 文件夹选择弹层（teleport 到 body，不能用 scoped 之外的类名依赖） */
.picker-mask { position: fixed; inset: 0; z-index: 900; display: grid; place-items: center; padding: 24px; background: rgba(31, 48, 37, .38); backdrop-filter: blur(2px); }
.picker-card { display: grid; grid-template-rows: auto auto minmax(0, 1fr) auto; width: min(620px, 100%); max-height: min(560px, 84vh); border: 1px solid #dfe8d6; border-radius: 16px; background: #fff; box-shadow: 0 30px 70px -32px rgba(24, 44, 31, .5); overflow: hidden; }
.picker-head { display: flex; align-items: center; justify-content: space-between; padding: 14px 16px; border-bottom: 1px solid #eef2e8; }
.picker-head strong { font-size: 13px; color: #2f4a38; }
.picker-close { display: grid; place-items: center; width: 28px; height: 28px; border: 0; border-radius: 8px; background: transparent; color: #8a9789; cursor: pointer; }
.picker-close:hover { background: #f1f5ec; color: #34503c; }
.picker-bar { display: flex; align-items: center; gap: 8px; padding: 10px 12px; border-bottom: 1px solid #f1f4ec; background: #f8faf5; }
.picker-up { display: grid; place-items: center; width: 30px; height: 30px; flex: none; border: 1px solid #dde6d5; border-radius: 8px; background: #fff; color: #5f7a68; cursor: pointer; }
.picker-up:hover:not(:disabled) { border-color: #a9c79c; color: var(--forest); }
.picker-up:disabled { opacity: .4; cursor: not-allowed; }
.picker-crumbs { display: flex; align-items: center; gap: 2px; flex: 1; min-width: 0; overflow-x: auto; font-size: 11px; }
.picker-crumbs button { padding: 3px 6px; border: 0; border-radius: 6px; background: transparent; color: #5f7a68; font-size: 11px; font-weight: 600; white-space: nowrap; cursor: pointer; }
.picker-crumbs button:hover { background: #eaf1e2; color: var(--forest); }
.picker-crumbs button.last { color: #2f4a38; }
.crumb-sep { color: #c3cfbd; }
.picker-body { min-height: 0; overflow-y: auto; padding: 6px; }
.picker-row { display: flex; align-items: center; gap: 9px; width: 100%; padding: 9px 10px; border: 0; border-radius: 8px; background: transparent; color: #34503c; font-size: 12px; text-align: left; cursor: pointer; }
.picker-row:hover { background: #f2f8ec; }
.picker-row > svg:first-child { flex: none; color: #6f9a6a; }
.picker-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
.picker-counts { display: inline-flex; gap: 8px; flex: none; font-size: 10px; }
.picker-counts em { font-style: normal; color: #7b8b74; }
.picker-counts em.dim { color: #c3cfbd; }
.picker-go { flex: none; color: #c3cfbd; }
.picker-empty, .picker-error { display: flex; align-items: center; gap: 8px; margin: 0; padding: 16px 12px; font-size: 11px; color: #8a9789; }
.picker-error { color: #a3483f; }
.spin { animation: spin 1s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
.picker-foot { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 12px 16px; border-top: 1px solid #eef2e8; background: #fbfdf8; }
.picker-self { display: grid; gap: 2px; min-width: 0; font-size: 10px; color: #8a9789; }
.picker-self code { font-size: 10px; color: #34503c; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.picker-self em { font-style: normal; color: #a8b3a3; }
</style>
