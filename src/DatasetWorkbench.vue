<script setup>
// 制作数据集：从一个标注文件夹（默认 data/labeled_dataset）按作物抽样，
// 生成 data/dataset/<名称>/ 的 YOLO 标准结构：
//
//   <名称>/GL/images|labels/{train,val,test}
//   <名称>/GL/GL.yaml
//   <名称>/test/                    顶层占位，可空
//   <名称>/dataset.json
//
// 每个作物单独设总量与 train/val/test 比例，三档之和等于总量。
import { computed, onMounted, ref, watch } from 'vue'
import { AlertTriangle, FolderOpen, Info, Loader2, Plus, RotateCcw, X } from 'lucide-vue-next'
import { fullNameOf } from './datasetTools.js'
import { t, locale } from './i18n.js'

// 「已有数据集」搬到左侧栏（DatasetLibrary）了，所以本组件通过事件把数据上报上去，
// 侧栏的查看/删除/刷新再作为 prop 回传到这里执行 —— 单一数据源仍在本次组件。
// 侧栏的「下载 zip」已移除（见 交付说明 / 制作数据集.md）：它靠 Compress-Archive 打包，
// 目录被并发改动就报「找不到路径」，而且会把 GB 级 zip 读进内存。数据集直接取目录。
const props = defineProps({
  viewing: { type: Object, default: null },
  removeRequest: { type: Object, default: null },
  refreshRequest: { type: Number, default: 0 },
})
const emit = defineEmits(['datasets', 'loading', 'removing', 'view-close', 'consume-remove'])

const DEFAULT_SOURCE = 'data/labeled_dataset'
const loading = ref(false)
const building = ref(false)
const removing = ref('')
const message = ref('')
const error = ref('')
// 建集时被跳过的重复图片明细。单独一项而不是塞进 message，
// 因为它是可逐条核对的清单（哪张跟哪张一样），不是一句话能说完的。
const planWarnings = ref([])

// 作物圆点配色：与标定页 labelColors 同一套，保证两个页面视觉一致。
// 固定四类按固定顺序取色，其它作物（如新增的 YM）按名称哈希取色，保证每次一致。
const LABEL_COLORS = ['#ff6b6b', '#38bdf8', '#facc15', '#c084fc', '#fb923c', '#4ade80', '#f472b6', '#2dd4bf', '#a3e635', '#818cf8']
const BASE_CROPS = ['GL', 'FQ', 'HL', 'HG']
function colorFor(value) {
  const at = BASE_CROPS.indexOf(value)
  if (at >= 0) return LABEL_COLORS[at % LABEL_COLORS.length]
  let hash = 0
  for (const character of String(value)) hash = (hash * 31 + character.charCodeAt(0)) >>> 0
  return LABEL_COLORS[hash % LABEL_COLORS.length]
}

const source = ref(DEFAULT_SOURCE)
const available = ref([])          // [{ crop, available, missing }]
const datasets = ref([])           // [{ id, splits, crops, ... }]

// 表单：每个作物一行
const form = ref({ id: '', seed: 42, note: '', plan: {} })

// 常用比例快捷方案（train:val:test 的权重）
const PRESETS = [
  { label: '8 : 1 : 1', train: 8, val: 1, test: 1 },
  { label: '7 : 2 : 1', train: 7, val: 2, test: 1 },
  { label: '9 : 1 : 0', train: 9, val: 1, test: 0 },
]

const nextId = computed(() => {
  const used = new Set(datasets.value.map((item) => item.id))
  for (let index = 1; index < 1000; index++) {
    const id = `train${String(index).padStart(2, '0')}`
    if (!used.has(id)) return id
  }
  return 'train999'
})

const enabledCount = computed(() => rows.value.filter((row) => row.enabled && row.total > 0).length)
const totalSelected = computed(() => rows.value.filter((row) => row.enabled).reduce((sum, row) => sum + Number(row.total || 0), 0))

// 表格里的作物行完全由后端扫描结果决定（不是写死的四类）：
// 在源目录里新建一个 YM 文件夹，下一轮读取就会多出一行 YM。
const rows = computed(() => available.value.map((info) => {
  const crop = info.crop
  const plan = form.value.plan[crop] ?? {}
  // 作物中文名只是显示用（缩写才是写进 YAML 的键），所以切英文时过 t()。
  // 注意不能写进 form.value.plan 这类要落盘的状态，否则会把英文名存下去。
  const row = {
    crop,
    name: t(fullNameOf(crop)),
    available: info.available ?? 0,
    missing: info.missing ?? 0,
    enabled: Boolean(plan.enabled),
    total: Number(plan.total ?? 0),
    trainRatio: Number(plan.trainRatio ?? 8),
    valRatio: Number(plan.valRatio ?? 2),
    testRatio: Number(plan.testRatio ?? 0),
  }
  // 联动校验：总量必须在 [2, 可用量] 之间，否则该行标红
  row.totalTooBig = row.enabled && row.total > row.available
  row.totalTooSmall = row.enabled && row.total > 0 && row.total < 2
  row.invalid = row.totalTooBig || row.totalTooSmall
  return row
}))

const hasInvalidRow = computed(() => rows.value.some((row) => row.invalid))

// 按比例算出这个作物最终会落多少张，给用户即时反馈
function splitPreview(row) {
  const total = Number(row.total) || 0
  const sum = row.trainRatio + row.valRatio + row.testRatio
  if (total < 2 || sum <= 0) return { train: 0, val: 0, test: 0 }
  const test = row.testRatio > 0 ? Math.min(total, Math.round(total * row.testRatio / sum)) : 0
  const trainval = total - test
  let train = Math.min(trainval, Math.max(1, Math.round(trainval * row.trainRatio / (row.trainRatio + row.valRatio || 1))))
  if (trainval > 1) train = Math.min(train, trainval - 1)
  else train = trainval
  return { train, val: trainval - train, test }
}

// 只允许正整数：输入时先滤掉非数字字符（含小数点、负号、e）
function positiveInt(event, fallback = 0) {
  const raw = String(event.target.value ?? '')
  const cleaned = raw.replace(/[^\d]/g, '')
  if (cleaned !== raw) event.target.value = cleaned
  return cleaned === '' ? fallback : Number(cleaned)
}

function setPlan(crop, patch) {
  form.value.plan = { ...form.value.plan, [crop]: { ...(form.value.plan[crop] ?? {}), ...patch } }
}

// 一键套用统一比例；总量不足 2 张的行跳过
function applyPreset(preset) {
  const plan = { ...form.value.plan }
  for (const row of rows.value) {
    if (!row.enabled) continue
    plan[row.crop] = { ...(plan[row.crop] ?? {}), trainRatio: preset.train, valRatio: preset.val, testRatio: preset.test }
  }
  form.value.plan = plan
}
async function loadAvailable() {
  loading.value = true
  error.value = ''
  try {
    const response = await fetch(`/api/dataset-build?source=${encodeURIComponent(source.value.trim() || DEFAULT_SOURCE)}`)
    if (!response.ok) throw new Error(await response.text())
    const data = await response.json()
    source.value = data.source ?? source.value
    available.value = data.labeled ?? []
    datasets.value = data.datasets ?? []
    // 初始化计划：可用量 > 1 的作物默认启用，取可用量的一半（至少 2）
    const plan = { ...form.value.plan }
    for (const item of available.value) {
      if (plan[item.crop] === undefined) {
        plan[item.crop] = {
          enabled: item.available > 1,
          total: Math.max(2, Math.floor(item.available / 2)),
          trainRatio: 8, valRatio: 2, testRatio: 0,
        }
      }
    }
    form.value.plan = plan
    if (!form.value.id) form.value.id = nextId.value
  } catch (failure) { error.value = t('读取标注文件夹失败：{error}', { error: failure.message }) }
  finally { loading.value = false }
}

// 右上角刷新 = 重置表单 + 重新读取
async function resetForm() {
  message.value = ''
  error.value = ''
  form.value = { id: '', seed: 42, note: '', plan: {} }
  await loadAvailable()
  form.value.id = nextId.value
}

function buildPlan() {
  return rows.value
    .filter((row) => row.enabled && row.total > 0)
    .map((row) => ({ crop: row.crop, total: row.total, trainRatio: row.trainRatio, valRatio: row.valRatio, testRatio: row.testRatio }))
}

async function createDataset() {
  if (building.value) return
  building.value = true
  message.value = ''
  error.value = ''
  try {
    const id = form.value.id.trim()
    if (!id) throw new Error('请填写数据集名称')
    const plan = buildPlan()
    if (!plan.length) throw new Error('请至少启用一个作物并填写总量')
    for (const item of plan) {
      const cap = available.value.find((entry) => entry.crop === item.crop)?.available ?? 0
      if (item.total > cap) throw new Error(`${item.crop} 总量 ${item.total} 超过可用样本数 ${cap}`)
      if (item.total < 2) throw new Error(`${item.crop} 总量至少为 2`)
    }
    const response = await fetch('/api/dataset-build', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, seed: Number(form.value.seed), note: form.value.note, sourceRoot: source.value.trim() || DEFAULT_SOURCE, plan }),
    })
    if (!response.ok) throw new Error(await response.text())
    const done = await response.json()
    const cropList = done.crops.map((item) => `${item.name} ${item.total}（train ${item.train}/val ${item.val}/test ${item.test}）`).join('，')
    // 重复图片现在是「跳过并从池子里补」，不再是整批中止。
    // 但跳过与缺口必须说清楚，否则用户会以为申请 170 张就真拿到了 170 张。
    const notes = []
    if (done.shortfalls?.length) {
      notes.push(t('凑不齐：{list}', {
        list: done.shortfalls.map((row) => `${row.crop} ${row.actual}/${row.wanted}（重复 ${row.duplicatesInCrop} 张）`).join('，'),
      }))
    }
    const skippedCount = done.duplicatesSkipped?.length ?? 0
    if (skippedCount) notes.push(t('已跳过 {n} 张内容重复的图', { n: skippedCount }))
    message.value = [
      t('已创建 {id}：{crops}。总计 train {train} / val {val} / test {test}。', { id: done.id, crops: cropList, train: done.totals.train, val: done.totals.val, test: done.totals.test }),
      ...notes,
    ].join(' ') + (skippedCount ? t('（同一内容只保留一份，不重复计入）') : '')
    planWarnings.value = done.duplicatesSkipped?.map((row) => `${row.crop}/${row.name} 与 ${row.sameAs} 内容相同，已跳过`) ?? []
    form.value = { id: '', seed: Number(form.value.seed), note: '', plan: {} }
    await loadAvailable()
    form.value.id = nextId.value
  } catch (failure) {
    planWarnings.value = []
    error.value = t('创建失败：{error}', { error: failure.message })
  } finally { building.value = false }
}

// ── 已有数据集的查看 / 删除 ────────────────────────────────────
// viewing 由 App.vue 从侧栏传下来（见下方 computed），这里不再单独持有。
function askRemove(item) {
  error.value = ''
  message.value = ''
  if (!window.confirm(t('删除数据集「{id}」？\n这会移除 data/dataset/{id}/ 下的全部文件，不可撤销。', { id: item.id }))) return
  removeDataset(item)
}

async function removeDataset(item) {
  removing.value = item.id
  try {
    const response = await fetch(`/api/dataset-build/${encodeURIComponent(item.id)}`, { method: 'DELETE' })
    if (!response.ok) throw new Error(await response.text())
    message.value = t('已删除数据集 {id}。', { id: item.id })
    await loadAvailable()
  } catch (failure) { error.value = t('删除失败：{error}', { error: failure.message }) }
  finally { removing.value = '' }
}
// removing 状态要同步给侧栏（侧栏按钮要显示 loading）
watch(removing, (value) => emit('removing', value), { immediate: true })
watch(loading, (value) => emit('loading', value), { immediate: true })

const datasetTotal = (item) => item.splits.train + item.splits.val + item.splits.test

// ── 与左侧栏的联动 ────────────────────────────────────────
// 1) 把数据集清单与加载状态上报给侧栏
watch(datasets, (value) => emit('datasets', value), { immediate: true, deep: true })
// 2) 侧栏点「刷新」
watch(() => props.refreshRequest, () => { if (props.refreshRequest) loadAvailable() })
// 3) 侧栏点「删除」
watch(() => props.removeRequest, (item) => { if (item) { askRemove(item); emit('consume-remove') } })

const viewing = computed({
  get: () => props.viewing,
  set: () => emit('view-close'),
})

onMounted(loadAvailable)
</script>

<template>
  <section class="dataset-workbench">
    <div class="section-heading">
      <div>
        <span class="eyebrow">DATASET CREATION</span>
        <h1>{{ t('制作数据集') }}</h1>
      </div>
      <button class="icon-button" type="button" :title="t('重置表单并重新读取源文件夹')" :aria-label="t('重置表单')" @click="resetForm">
        <RotateCcw :size="16" :class="{ spin: loading }" />
      </button>
    </div>

    <p v-if="error" class="build-alert error"><AlertTriangle :size="15" /><span>{{ error }}</span></p>
    <p v-if="message" class="build-alert success"><span>{{ message }}</span></p>
    <!-- 被跳过的重复图片逐条列出：用户需要知道具体哪几张没进数据集 -->
    <details v-if="planWarnings.length" class="build-dedup" open>
      <summary>{{ t('跳过 {n} 张内容重复的图片', { n: planWarnings.length }) }}</summary>
      <ul><li v-for="line in planWarnings" :key="line">{{ line }}</li></ul>
    </details>

    <!-- ① 源文件夹：四项同一行 -->
    <div class="build-card">
      <div class="card-head">
        <h3>{{ t('源文件夹') }}</h3>
      </div>
      <div class="build-fields">
        <label class="compact-input build-source">
          <span class="field-head">
            {{ t('标注文件夹') }}
            <span class="tip" tabindex="0" role="img" :aria-label="t('源文件夹说明')">
              <Info :size="12" />
              <span class="tip-body">{{ t('两种布局都行：① 图片与同名 .json / .txt 平铺在 <作物>/ 下；② <作物>/images/<train|val> 配 <作物>/labels/<train|val>。路径相对工作区根目录。') }}</span>
            </span>
          </span>
          <input v-model.trim="source" type="text" placeholder="data/labeled_dataset" @keydown.enter="loadAvailable" @blur="loadAvailable" />
        </label>
        <button class="outline-button build-read" type="button" :disabled="loading" @click="loadAvailable">
          <FolderOpen :size="15" />{{ loading ? t('读取中…') : t('读取') }}
        </button>
        <label class="compact-input build-name">{{ t('数据集名称') }}<input v-model.trim="form.id" type="text" :placeholder="nextId" /></label>
        <label class="compact-input build-seed">
          <span class="field-head">
            {{ t('随机种子') }}
            <span class="tip" tabindex="0" role="img" :aria-label="t('随机种子说明')">
              <Info :size="12" />
              <span class="tip-body">{{ t('固定随机种子保证抽样可复现，科研实验可重复。') }}</span>
            </span>
          </span>
          <input
            :value="form.seed" type="number" min="0" max="4294967295" step="1" inputmode="numeric"
            @input="form.seed = positiveInt($event, 0)"
          />
        </label>
        <label class="compact-input build-note">{{ t('备注（可选）') }}<input v-model="form.note" type="text" maxlength="120" :placeholder="t('如 三类对比')" /></label>
      </div>
    </div>

    <!-- ② 作物与配置 -->
    <div class="build-card">
      <div class="card-head">
        <h3>{{ t('作物与配置') }}</h3>
        <span class="card-meta">{{ t('已选 {kinds} 类，计划抽取共 {total} 张', { kinds: enabledCount, total: totalSelected }) }}</span>
      </div>

      <div class="plan-tools">
        <span class="tool-label">{{ t('常用比例') }}</span>
        <button v-for="preset in PRESETS" :key="preset.label" class="preset-button" type="button" @click="applyPreset(preset)">
          {{ preset.label }}
        </button>
        <span class="tool-hint">{{ t('train : val : test，点击套用到所有已启用作物') }}</span>
      </div>

      <table class="crop-plan">
        <thead>
          <tr>
            <th class="col-check">{{ t('纳入') }}</th>
            <th class="col-crop">{{ t('作物') }}</th>
            <th class="col-avail" :title="t('原始样本总数')">{{ t('可用') }}
              <small>{{ t('原始总数') }}</small>
            </th>
            <th class="col-total" :title="t('本次抽取上限，不得超过可用数')">{{ t('总量') }}
              <small>{{ t('抽取上限') }}</small>
            </th>
            <th class="col-split" :title="t('划分权重，三者按比例瓜分总量')">train
              <small>{{ t('划分') }}</small>
            </th>
            <th class="col-split" :title="t('划分权重，三者按比例瓜分总量')">val
              <small>{{ t('划分') }}</small>
            </th>
            <th class="col-split" :title="t('划分权重，三者按比例瓜分总量')">test
              <small>{{ t('划分') }}</small>
            </th>
            <th class="col-preview">{{ t('将得到') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in rows" :key="row.crop" :class="{ disabled: !row.available, invalid: row.invalid }">
            <td class="col-check">
              <input type="checkbox" :checked="row.enabled" :disabled="!row.available" @change="setPlan(row.crop, { enabled: $event.target.checked })" />
            </td>
            <td class="crop-cell">
              <span class="crop-dot" :style="{ backgroundColor: colorFor(row.crop) }"></span>
              <strong>{{ row.crop }}</strong>
              <span v-if="row.name" class="crop-name">{{ row.name }}</span>
            </td>
            <td class="num-cell">
              {{ row.available }}
              <span v-if="row.missing" class="warn-text">{{ t('（{n} 缺标注）', { n: row.missing }) }}</span>
            </td>
            <td class="col-total">
              <input
                class="num-input" :class="{ bad: row.totalTooBig || row.totalTooSmall }"
                type="number" min="2" :max="row.available" step="1" inputmode="numeric"
                :value="row.total" :disabled="!row.enabled"
                @input="setPlan(row.crop, { total: positiveInt($event, 0) })"
              />
              <span v-if="row.totalTooBig" class="field-error">{{ t('超出可用 {n}', { n: row.available }) }}</span>
              <span v-else-if="row.totalTooSmall" class="field-error">{{ t('至少 2 张') }}</span>
            </td>
            <td class="col-split">
              <input
                class="num-input split" type="number" min="0" step="1" inputmode="numeric"
                :value="row.trainRatio" :disabled="!row.enabled"
                @input="setPlan(row.crop, { trainRatio: positiveInt($event, 0) })"
              />
            </td>
            <td class="col-split">
              <input
                class="num-input split" type="number" min="0" step="1" inputmode="numeric"
                :value="row.valRatio" :disabled="!row.enabled"
                @input="setPlan(row.crop, { valRatio: positiveInt($event, 0) })"
              />
            </td>
            <td class="col-split">
              <input
                class="num-input split" type="number" min="0" step="1" inputmode="numeric"
                :value="row.testRatio" :disabled="!row.enabled"
                @input="setPlan(row.crop, { testRatio: positiveInt($event, 0) })"
              />
            </td>
            <td class="preview-cell">
              <span v-if="!row.enabled || row.total < 2" class="hint">—</span>
              <span v-else class="preview-line">
                train <strong>{{ splitPreview(row).train }}</strong>
                / val <strong>{{ splitPreview(row).val }}</strong>
                / test <strong>{{ splitPreview(row).test }}</strong>
              </span>
            </td>
          </tr>
        </tbody>
      </table>

      <div class="create-block">
        <strong class="dataset-create-summary">{{ t('已选 {kinds} 类，计划抽取共 {total} 张', { kinds: enabledCount, total: totalSelected }) }}</strong>
        <button class="primary-button" type="button" :disabled="building || !enabledCount || hasInvalidRow" @click="createDataset">
          <Loader2 v-if="building" :size="15" class="spin" />
          <Plus v-else :size="15" />
          {{ building ? t('正在创建…') : t('创建数据集 {name}', { name: form.id || nextId }) }}
        </button>
        <span class="output-path">{{ t('输出 data/dataset/{name}/<作物>/images|labels/{train,val,test}', { name: form.id || nextId }) }}</span>
      </div>
    </div>

    <!-- 「已有数据集」已移到左侧栏（DatasetLibrary），这里只留详情弹窗。
         协议快照（.opencode/<id>/data）也由同一个 listTrees 一并返回，
         所以侧栏会自动列出来，不需要在这里再画一份。 -->

    <!-- 数据集详情弹窗（由侧栏点「查看」触发） -->
    <Teleport to="body">
      <div v-if="viewing" class="detail-mask" @click.self="viewing = null">
        <div class="detail-card" role="dialog" :aria-label="t('数据集详情')">
          <header class="detail-head">
            <div>
              <strong>{{ viewing.id }}</strong>
              <small>{{ viewing.path }}</small>
            </div>
            <button class="detail-close" type="button" :title="t('关闭')" @click="viewing = null"><X :size="16" /></button>
          </header>
          <div class="detail-body">
            <div class="detail-facts">
              <div><span>train</span><strong>{{ viewing.splits.train }}</strong></div>
              <div><span>val</span><strong>{{ viewing.splits.val }}</strong></div>
              <div><span>test</span><strong>{{ viewing.splits.test }}</strong></div>
              <div><span>{{ t('合计') }}</span><strong>{{ datasetTotal(viewing) }}</strong></div>
              <!-- nc 与作物数分开摆：nc 是类别表长度（决定训练时的类别数），
                   作物行是目录里实际有样本的作物，两者不总是相等（缺 val 的作物也算一类）。 -->
              <div><span>{{ t('类别表 nc') }}</span><strong>{{ viewing.nc ?? viewing.crops.length }}</strong></div>
              <div><span>{{ t('缺标注') }}</span><strong :class="{ bad: viewing.missingLabels }">{{ viewing.missingLabels }}</strong></div>
            </div>
            <div class="detail-table-wrap">
              <table class="detail-table">
                <thead><tr><th>{{ t('作物') }}</th><th class="num-cell">train</th><th class="num-cell">val</th><th class="num-cell">test</th></tr></thead>
                <tbody>
                  <tr v-for="crop in viewing.crops" :key="crop.name">
                    <td><span class="crop-dot" :style="{ backgroundColor: colorFor(crop.name) }"></span>{{ crop.name }}</td>
                    <td class="num-cell">{{ crop.counts.train }}</td>
                    <td class="num-cell">{{ crop.counts.val }}</td>
                    <td class="num-cell">{{ crop.counts.test }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <dl class="detail-meta">
              <div v-if="viewing.order?.length"><dt>{{ t('训练顺序') }}</dt><dd>{{ viewing.order.join(' → ') }}</dd></div>
              <!-- 类别表原样列出：nc 对不对，看这里就能核（第 n 个就是类 ID n-1） -->
              <div v-if="viewing.names && Object.keys(viewing.names).length"><dt>{{ t('类别表') }}</dt><dd class="mono-cell">{{ Object.values(viewing.names).map((name, index) => `${index}: ${name}`).join(' · ') }}</dd></div>
              <div v-if="viewing.seed != null"><dt>{{ t('随机种子') }}</dt><dd>{{ viewing.seed }}</dd></div>
              <div v-if="viewing.createdAt"><dt>{{ t('创建时间') }}</dt><dd>{{ viewing.createdAt }}</dd></div>
              <div v-if="viewing.id === 'hb19_paper19_20261109' && viewing.source !== 'built'">
                <dt>{{ t('评测用途') }}</dt>
                <dd>
                  {{ t('这是训练和验证源图的副本。历史成绩使用去重后的 730 张开发验证图，不是独立测试。原冻结评价面板不随安装包提供。') }}
                  <template v-if="viewing.note"><br />{{ viewing.note }}</template>
                </dd>
              </div>
              <div v-else-if="viewing.note"><dt>{{ t('备注') }}</dt><dd>{{ viewing.note }}</dd></div>
              <div v-if="Object.keys(viewing.yaml ?? {}).length"><dt>YAML</dt><dd class="mono-cell">{{ Object.values(viewing.yaml).join(locale === 'en' ? ', ' : '、') }}</dd></div>
            </dl>
          </div>
        </div>
      </div>
    </Teleport>
  </section>
</template>

<style scoped>
.dataset-workbench { display: grid; gap: 16px; }

/* ── 扁平分组：不用白底卡片，只用一条细上边框 + 间距分隔（与标定页观感一致） ── */
.build-card { display: grid; gap: 13px; padding: 18px 0 0; border: 0; border-top: 1px solid #e2ebdb; border-radius: 0; background: none; }
.build-card:first-of-type { padding-top: 0; border-top: 0; }
.card-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.card-head h3 { margin: 0; font-size: 14px; color: var(--forest); }
.card-meta { font-size: 11px; color: #7b8b74; font-variant-numeric: tabular-nums; }

/* ── 顶部四项同一行 ── */
.build-fields { display: grid; grid-template-columns: minmax(220px, 2.2fr) auto minmax(130px, 1fr) minmax(110px, 0.8fr) minmax(150px, 1.2fr); align-items: end; gap: 12px; }
.build-read { flex: none; align-self: end; }
.field-head { display: inline-flex; align-items: center; gap: 5px; }

/* 行内 tooltip：hover / focus 显示，不占布局 */
.tip { position: relative; display: inline-grid; place-items: center; color: #a2b09f; cursor: help; }
.tip:hover, .tip:focus-visible { color: #6f9a6a; }
.tip-body {
  position: absolute; bottom: calc(100% + 8px); left: 50%; transform: translateX(-50%);
  z-index: 40; width: max-content; max-width: 260px;
  padding: 7px 10px; border-radius: 7px;
  background: rgba(33, 51, 40, .95); color: #fff;
  font-size: 10px; font-weight: 500; line-height: 1.55; text-align: left; white-space: normal;
  opacity: 0; pointer-events: none; transition: opacity .14s ease;
}
.tip:hover .tip-body, .tip:focus-visible .tip-body { opacity: 1; }

/* ── 比例快捷按钮 ── */
.plan-tools { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.tool-label { font-size: 11px; font-weight: 700; color: #5f7266; }
.preset-button { padding: 5px 13px; border: 1px solid #dbe5d4; border-radius: 999px; background: #fff; color: #466350; font-size: 11px; font-weight: 700; font-variant-numeric: tabular-nums; cursor: pointer; transition: background .14s ease, border-color .14s ease, color .14s ease; }
.preset-button:hover { background: #eff5e9; border-color: #b9d0ac; color: var(--forest); }
.tool-hint { font-size: 10px; color: #9aa89a; }

/* ── 表格 ── */
.crop-plan, .dataset-table, .detail-table { width: 100%; border-collapse: collapse; font-size: 12px; }
.crop-plan th, .dataset-table th, .detail-table th { padding: 7px 10px; border-bottom: 1px solid #e2ebdb; color: #6f8071; font-size: 10px; font-weight: 700; text-align: left; white-space: nowrap; }
.crop-plan th small, .dataset-table th small { display: block; margin-top: 1px; font-size: 9px; font-weight: 500; color: #a5b2a4; }
.crop-plan td, .dataset-table td, .detail-table td { padding: 8px 10px; border-bottom: 1px solid #eef3e8; color: #45604f; vertical-align: middle; }
.crop-plan tr:last-child td, .dataset-table tbody tr:last-child td, .detail-table tbody tr:last-child td { border-bottom: 0; }
.crop-plan tr.disabled td { opacity: .45; }
.crop-plan tr.invalid { background: #fef8f6; }
.col-check { width: 44px; }
.col-split { width: 78px; }
.col-total { width: 116px; }
.col-ops { width: 200px; text-align: right; }

.crop-cell { display: flex; align-items: center; gap: 7px; }
.crop-cell strong { font-size: 12px; color: var(--forest); }
.crop-name { font-size: 10px; color: #8d9a8b; }
/* 与标定页同一套作物圆点配色 */
.crop-dot { flex: none; width: 9px; height: 9px; border-radius: 50%; border: 1px solid rgba(0, 0, 0, .12); }

.num-cell { font-variant-numeric: tabular-nums; text-align: left; }
.num-input { width: 100%; max-width: 96px; min-height: 30px; padding: 3px 8px; border: 1px solid #dbe5d4; border-radius: 6px; background: #fff; color: #2d4f35; font-size: 12px; font-variant-numeric: tabular-nums; transition: border-color .16s ease, box-shadow .16s ease; }
.num-input.split { max-width: 68px; text-align: center; }
.num-input:hover:not(:disabled) { border-color: #c6d8bc; }
/* 输入框激活态用系统主绿色 */
.num-input:focus { border-color: #6f9a6a; box-shadow: 0 0 0 3px rgba(126, 168, 116, .2); outline: none; }
.num-input:disabled { background: #f4f7f1; color: #9aa79a; }
/* 超限标红 */
.num-input.bad { border-color: #d59a8c; background: #fdf3f0; }
.num-input.bad:focus { border-color: #b4573f; box-shadow: 0 0 0 3px rgba(180, 87, 63, .16); }
.field-error { display: block; margin-top: 3px; font-size: 9px; line-height: 1.4; color: #a8543f; }

.preview-cell { font-size: 11px; color: #5f7a68; white-space: nowrap; }
.preview-line strong { color: #2f5b3c; font-variant-numeric: tabular-nums; }
.warn-text { color: #a97a2a; font-size: 10px; }
.hint { color: #adb8ab; }
.mono-cell { font-family: var(--mono, ui-monospace, monospace); font-size: 11px; }

/* ── 创建区 ── */
.create-block { display: grid; gap: 7px; justify-items: start; padding-top: 4px; }
.output-path { font-size: 10px; line-height: 1.6; color: #a5b2a4; font-family: var(--mono, ui-monospace, monospace); overflow-wrap: anywhere; }

/* ── 已有数据集：hover 行浅底 + 操作列 ── */
.dataset-table tbody tr:hover { background: #f4f9ef; }
.row-action { display: inline-flex; align-items: center; gap: 4px; margin-left: 6px; padding: 4px 9px; border: 1px solid #dbe5d4; border-radius: 999px; background: #fff; color: #466350; font-size: 10px; font-weight: 600; cursor: pointer; transition: background .14s ease, border-color .14s ease, color .14s ease; }
.row-action:first-child { margin-left: 0; }
.row-action:hover:not(:disabled) { background: #eff5e9; border-color: #b9d0ac; color: var(--forest); }
.row-action.danger { color: #a8543f; }
.row-action.danger:hover:not(:disabled) { background: #fbeae5; border-color: #e0c0b6; color: #9c4a35; }
.row-action:disabled { opacity: .5; cursor: not-allowed; }

/* 空状态 */
.empty-row td { padding: 30px 12px !important; text-align: center; }
.empty-row td > * { display: block; }
.empty-mark { display: grid !important; place-items: center; width: 44px; height: 44px; margin: 0 auto 10px; border: 1px dashed #d5e2cb; border-radius: 11px; color: #9cb694; }
.empty-row strong { font-size: 12px; color: #5f7266; }
.empty-row span { margin-top: 4px; font-size: 10.5px; color: #a5b2a4; }

/* 提示条 */
.build-alert { display: flex; align-items: center; gap: 8px; margin: 0; padding: 10px 13px; border-radius: 9px; font-size: 11px; line-height: 1.6; }
.build-alert.error { border: 1px solid #efd4d1; background: #fff4f2; color: #a3483f; }
.build-alert.success { border: 1px solid #cce9dd; background: #f1faf5; color: #1c6a4f; }
/* 去重明细：默认展开（用户就是因为不知道「哪几张被跳过了」才困惑），但可收起。 */
.build-dedup { margin: 0; padding: 9px 12px; border: 1px solid var(--sv-line, #e2e8dc); border-radius: 9px; background: #fdfaf2; font-size: 11px; line-height: 1.6; color: #7a651f; }
.build-dedup summary { cursor: pointer; font-weight: 600; }
.build-dedup ul { max-height: 180px; overflow-y: auto; margin: 6px 0 0; padding-left: 18px; }
.build-dedup li { margin: 2px 0; overflow-wrap: anywhere; }

/* 详情弹窗 */
.detail-mask { position: fixed; inset: 0; z-index: 950; display: grid; place-items: center; padding: 24px; background: rgba(31, 48, 37, .4); backdrop-filter: blur(2px); }
.detail-card { display: grid; grid-template-rows: auto minmax(0, 1fr); width: min(620px, 100%); max-height: min(620px, 86vh); border: 1px solid #dfe8d6; border-radius: 14px; background: #fff; box-shadow: 0 30px 70px -32px rgba(24, 44, 31, .5); overflow: hidden; }
.detail-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 14px 16px; border-bottom: 1px solid #eef2e8; }
.detail-head strong { display: block; font-size: 13px; color: #2f4a38; }
.detail-head small { display: block; margin-top: 2px; font-size: 10px; color: #a5b2a4; font-family: var(--mono, ui-monospace, monospace); }
.detail-close { display: grid; place-items: center; width: 28px; height: 28px; flex: none; border: 0; border-radius: 8px; background: transparent; color: #8a9789; cursor: pointer; }
.detail-close:hover { background: #f1f5ec; color: #34503c; }
.detail-body { min-height: 0; overflow-y: auto; padding: 16px; display: grid; gap: 14px; }
.detail-facts { display: flex; flex-wrap: wrap; gap: 22px; }
.detail-facts > div { display: grid; gap: 3px; }
.detail-facts span { font-size: 10px; color: #7b8b74; }
.detail-facts strong { font-size: 15px; color: var(--forest); font-variant-numeric: tabular-nums; }
.detail-facts strong.bad { color: #a8543f; }
.detail-table-wrap { border: 1px solid #e8eee1; border-radius: 9px; overflow: hidden; }
.detail-table td .crop-dot { display: inline-block; margin-right: 6px; vertical-align: middle; }
.detail-meta { display: grid; gap: 7px; margin: 0; }
.detail-meta > div { display: grid; grid-template-columns: 70px minmax(0, 1fr); gap: 10px; }
.detail-meta dt { font-size: 10px; color: #7b8b74; }
.detail-meta dd { margin: 0; font-size: 11px; color: #3f5747; overflow-wrap: anywhere; }

.spin { animation: spin 1s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }

/* 窄屏：顶部字段折成两列 / 单列 */
@media (max-width: 1240px) {
  .build-fields { grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr); }
  .build-source { grid-column: 1 / 3; }
  .build-note { grid-column: 1 / -1; }
}
@media (max-width: 820px) {
  .build-fields { grid-template-columns: minmax(0, 1fr); }
  .build-source, .build-note { grid-column: auto; }
}


@media (max-width: 820px) {
  .crop-plan, .dataset-table { font-size: 11px; }
  .col-ops { width: auto; }
  .row-action { margin: 2px 4px 2px 0; }
}
</style>
