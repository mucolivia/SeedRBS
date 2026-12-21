<script setup>
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { Activity, Download, Play } from 'lucide-vue-next'
import { t } from './i18n.js'

const source = ref('')
const job = ref(null)
const error = ref('')
let timer

// ── 实尺显示 ────────────────────────────────────────────────
// _mm / mm² 列由测量脚本按每张图右下角的 1000μm 比例尺换算得到。
// 找不到比例尺的图上这些列是空字符串（不是 0），这里统一显示成「—」，
// 避免把「没定标」误读成「测出来是 0」。
function mm(value, digits = 2) {
  const number = Number(value)
  return value === '' || value === null || value === undefined || !Number.isFinite(number)
    ? '—'
    : number.toFixed(digits)
}

const scaleReport = computed(() => job.value?.report?.scale_bar ?? null)
const scaleMissing = computed(() => scaleReport.value?.images_without_bar ?? 0)
const scaleSummary = computed(() => {
  const report = scaleReport.value
  if (!report || !report.images_with_bar) return t('未找到比例尺（仅像素值）')
  const median = report.px_per_mm_median
  const range = report.px_per_mm_range
  const spread = Array.isArray(range) && range[0] !== range[1]
    ? t('（{min}–{max} px/mm，逐图不同）', { min: range[0].toFixed(1), max: range[1].toFixed(1) })
    : ''
  return t('{n} 张已定标 · {px} px/mm{spread}', {
    n: report.images_with_bar, px: Number(median).toFixed(1), spread,
  })
})

async function refresh() {
  try {
    const response = await fetch('/api/gl-measurement/')
    if (!response.ok) throw new Error(await response.text())
    job.value = await response.json()
    if (job.value?.state === 'running') timer = setTimeout(refresh, 1200)
  } catch (failure) { error.value = failure.message }
}

async function run() {
  error.value = ''
  clearTimeout(timer)
  try {
    const response = await fetch('/api/gl-measurement/', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ source: source.value.trim() }) })
    if (!response.ok) throw new Error(await response.text())
    job.value = await response.json()
    timer = setTimeout(refresh, 1200)
  } catch (failure) { error.value = failure.message }
}

onMounted(refresh)
onUnmounted(() => clearTimeout(timer))
</script>

<template>
  <section class="tab-panel gl-measurement">
    <div class="section-heading"><div><span class="eyebrow">GL / PHENOTYPE</span><h2>{{ t('GL 实例测量') }}</h2></div><span class="dataset-label"><Activity :size="15" /> GL · 1280</span></div>
    <div class="dataset-section">
      <div class="measure-row">
        <label class="compact-input measure-source">{{ t('图片目录（工作区相对路径，JPG / PNG）') }}<input v-model="source" type="text" :placeholder="t('例如：待测量/GL/images')" autocomplete="off" /></label>
        <button class="primary-button measure-run" type="button" :disabled="job?.state === 'running' || !source.trim()" @click="run"><Play :size="16" /> {{ job?.state === 'running' ? t('测量中') : t('开始测量') }}</button>
      </div>
      <p class="dataset-hint measure-hint">{{ t('固定 GL-1280 权重与 0.25 置信度；每次输出到 gl_measurements 下独立目录，不修改输入图片或标注。仅统计检出的实例。') }}</p>
    </div>
    <p v-if="error || job?.state === 'error'" class="dataset-warning" role="alert">{{ error || job.error }}</p>
    <div v-if="job" class="gl-measure-results" aria-live="polite">
      <div class="record-heading"><h3>{{ job.state === 'running' ? t('正在推理与提取特征') : job.state === 'done' ? t('测量完成') : t('测量中断') }}</h3><span>{{ t('{source} · {n} 张输入图片', { source: job.source, n: job.imagesCount }) }}</span></div>
      <template v-if="job.state === 'done'">
        <div class="details-grid"><div class="detail-block"><span>{{ t('检出实例') }}</span><strong>{{ job.report.instances }}</strong></div><div class="detail-block"><span>{{ t('有检出的图片') }}</span><strong>{{ job.report.images }} / {{ job.imagesCount }}</strong></div><div class="detail-block"><span>{{ t('比例尺定标') }}</span><strong>{{ scaleSummary }}</strong></div><div class="detail-block"><span>{{ t('输出位置') }}</span><strong>gl_measurements/{{ job.id }}/features.csv</strong></div><div class="detail-block"><span>{{ t('测量参数') }}</span><strong>GL-1280 · imgsz {{ job.report.imgsz }} · conf {{ job.report.conf }}</strong></div></div>
        <div class="dataset-actions"><a class="outline-button" :href="`/api/gl-measurement/${job.id}/features.csv`" download><Download :size="15" /> {{ t('下载逐实例 CSV') }}</a></div>
        <p v-if="scaleMissing" class="dataset-warning">{{ t('{n} 张图未找到右下角比例尺，这些实例只有像素值（_mm 列为空），不能与其他图直接比较。', { n: scaleMissing }) }}</p>
        <div v-if="job.report.preview?.length" class="stage-table-wrap gl-preview-table"><table class="stage-table"><thead><tr><th>{{ t('图片 / 实例') }}</th><th>{{ t('类别') }}</th><th>{{ t('置信度') }}</th><th>{{ t('长径 mm') }}</th><th>{{ t('短径 mm') }}</th><th>{{ t('面积 mm²') }}</th><th>{{ t('直径 mm') }}</th><th>{{ t('圆度') }}</th><th>{{ t('边界复杂度') }}</th><th>{{ t('GLCM 对比度') }}</th><th>{{ t('梯度能量') }}</th><th>{{ t('成熟度代理') }}</th></tr></thead><tbody><tr v-for="row in job.report.preview" :key="`${row.image}-${row.instance_id}`"><th>{{ row.image }} / {{ row.instance_id }}</th><td>{{ row.class_id }}</td><td>{{ row.confidence.toFixed(3) }}</td><td>{{ mm(row.feret_max_mm, 2) }}</td><td>{{ mm(row.feret_min_mm, 2) }}</td><td>{{ mm(row.area_mm2, 2) }}</td><td>{{ mm(row.equivalent_diameter_mm, 2) }}</td><td>{{ row.circularity.toFixed(3) }}</td><td>{{ row.wrinkle_index.toFixed(3) }}</td><td>{{ row.glcm_contrast.toFixed(3) }}</td><td>{{ row.gradient_energy.toFixed(2) }}</td><td>{{ row.maturity_proxy.toFixed(3) }}</td></tr></tbody></table></div>
        <p v-if="job.report.instances > 20" class="dataset-hint">{{ t('此处显示前 20 个实例；完整结果请下载 CSV。') }}</p>
        <p class="dataset-hint">{{ t('长径 / 短径为 Feret 卡尺直径（旋转不变），不受种子摆放角度影响；bbox 宽高是正外接框，倾斜时会偏大。') }}</p>
        <p class="dataset-warning">{{ t('成熟度仅为未校准外观代理（maturity_proxy），不可作为真实成熟度预测；wrinkle_index 为边界复杂度代理，并非表面皱缩评分。_mm / mm² 由每张图右下角的 1000μm 比例尺单独换算。') }}</p>
        <p v-if="!job.report.instances" class="empty-state">{{ t('未检出实例。CSV 仅包含表头，可检查图片与置信度后重试。') }}</p>
      </template>
    </div>
  </section>
</template>

<style scoped>
/* 输入框原来是 797×38 的细白条，与 95px 的小按钮并置时主次失衡、页面显得空荡。
   这里把它加高加重，并与按钮排在同一行：宽度仍占满（长），高度提到 52px（大）。 */
.gl-measurement .dataset-section { padding: 26px 26px 22px; }
.measure-row { display: flex; align-items: flex-end; gap: 14px; }
.measure-source { flex: 1 1 auto; min-width: 0; font-size: 12px; }
.measure-source input { height: 52px; min-height: 52px; padding: 0 18px; font-size: 13px; border-radius: 10px; }
.measure-run { flex: none; height: 52px; min-height: 52px; padding: 0 26px; font-size: 13px; border-radius: 10px; gap: 9px; }
.measure-hint { margin-top: 16px; line-height: 1.7; }
@media (max-width: 700px) {
  .measure-row { flex-wrap: wrap; }
  .measure-run { width: 100%; }
}
</style>