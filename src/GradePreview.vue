<script setup>
// 分级图的可交互预览：纯 SVG + CSS 过渡，不引入 ECharts/d3。
//
// 这里做三件事：
//   1. 默认就是「归一化、全部性状叠在一张图上」的一屏（需求里的默认视图）；
//   2. 点某个性状按钮，其余曲线淡出，下面换成该性状的数字；
//   3. 每个性状都有「归一化图 / 实数图」两种画法 —— 归一化看形状，实数看真实量级。
//
// 区间那两条虚线可以直接拖：拖动时下面的「区间内 N/M」和百分位实时重算。
// 之所以能在浏览器里算，是因为后端把每个性状的原始值也一起给了；
// 否则每拖一下都要 spawn 一次 python，手感直接废掉。
import { computed, ref, watch } from 'vue'
import { X, LineChart, MoveHorizontal, RotateCcw, Check } from 'lucide-vue-next'
import { t } from './i18n.js'
import { numberOf, percentileOf } from './phenotypeGrade.js'

const props = defineProps({
  payload: { type: Object, default: null },
  open: { type: Boolean, default: false },
})
const emit = defineEmits(['close', 'apply'])

// null = 全部性状；否则是被聚焦的性状名。
const focused = ref(null)
// 'norm' 归一化图 | 'raw' 实数图。只对单个性状有意义：两种单位不能共用一根实数轴。
const mode = ref('norm')
// 区间两端，**始终用主指标的原始单位**保存。归一化视图下画之前再换算。
const bandLower = ref(null)
const bandUpper = ref(null)
const dragging = ref(null)          // 'lower' | 'upper' | null
const svgEl = ref(null)

function resetView() {
  focused.value = null
  mode.value = props.payload?.normalize === false ? 'raw' : 'norm'
  bandLower.value = numberOf(props.payload?.band?.rawMin)
  bandUpper.value = numberOf(props.payload?.band?.rawMax)
}

watch(() => props.open, (isOpen) => { if (isOpen) resetView() })
watch(() => props.payload, resetView, { immediate: true })
// 切到「全部」时一定回到归一化：全部性状共用一根实数轴是没有意义的。
watch(focused, (name) => { if (name === null) mode.value = 'norm' })

const VIEW_W = 1000
const VIEW_H = 560
const PAD = { left: 74, right: 972, top: 34, bottom: 452 }
const plotW = PAD.right - PAD.left
const plotH = PAD.bottom - PAD.top

const traits = computed(() => props.payload?.traits ?? [])
const primaryTrait = computed(() => traits.value.find((trait) => trait.name === props.payload?.primary) ?? traits.value[0] ?? null)
const focusedTrait = computed(() => traits.value.find((trait) => trait.name === focused.value) ?? null)

// 实数图要求「只有一条曲线」，所以必须先聚焦某个性状。
const rawMode = computed(() => mode.value === 'raw' && focusedTrait.value !== null && Boolean(focusedTrait.value.raw))

// 当前视图的坐标范围。归一化图用后端给的共享 0–1 轴；实数图用该性状自己的分箱范围。
const view = computed(() => {
  if (rawMode.value) {
    const raw = focusedTrait.value.raw
    return { xMin: raw.xMin, xMax: raw.xMax, yMax: raw.yMax || 1 }
  }
  return props.payload?.axis ?? { xMin: 0, xMax: 1, yMax: 1 }
})

function toX(value) {
  const { xMin, xMax } = view.value
  const span = xMax - xMin || 1
  return PAD.left + ((value - xMin) / span) * plotW
}
function toY(value) {
  const max = view.value.yMax || 1
  return PAD.bottom - (Math.min(value, max) / max) * plotH
}

// 画哪条曲线：实数图只画聚焦的那条，归一化图画全部（聚焦的仍留全彩，其余淡出）。
const drawn = computed(() => {
  if (rawMode.value) {
    const trait = focusedTrait.value
    return [{ name: trait.name, color: trait.color, points: trait.raw.points, solo: true }]
  }
  return traits.value.map((trait) => ({ name: trait.name, color: trait.color, points: trait.points, solo: false }))
})

const paths = computed(() => drawn.value.map((series) => ({
  name: series.name,
  color: series.color,
  solo: series.solo,
  d: series.points.map(([x, y], index) => `${index === 0 ? 'M' : 'L'}${toX(x).toFixed(2)},${toY(y).toFixed(2)}`).join(' '),
})))

// 每个性状是否醒目：无聚焦时全部醒目；聚焦时只有它。
function isActive(name) {
  if (rawMode.value) return true
  return focused.value === null || focused.value === name
}

const xTicks = computed(() => {
  const { xMin, xMax } = view.value
  const steps = 6
  const span = xMax - xMin
  // 归一化轴只要两位；实数轴按量级决定，否则 1.7449 会写成 1.7
  const digits = rawMode.value ? (span >= 20 ? 0 : span >= 2 ? 1 : span >= 0.2 ? 2 : 3) : 2
  return Array.from({ length: steps + 1 }, (_, i) => {
    const value = xMin + (span / steps) * i
    return { value, x: toX(value), label: value.toFixed(digits) }
  })
})

const yTicks = computed(() => {
  const max = view.value.yMax || 1
  const steps = 5
  return Array.from({ length: steps + 1 }, (_, i) => {
    const value = (max / steps) * i
    return { value, y: toY(value), label: String(Math.round(value)) }
  })
})

// ── 区间映射 ─────────────────────────────────────
// 区间永远属于主指标。归一化视图里主指标被缩到 0–1，所以画之前要再缩一次；
// 实数图里（只有聚焦主指标时才有意义）直接就是轴坐标。
const bandApplies = computed(() => focused.value === null || focused.value === primaryTrait.value?.name)

/** 主指标原始值 → 轴坐标。 */
function primaryAxisValue(value) {
  if (rawMode.value) return value
  if (!props.payload?.normalize) return value
  const stats = primaryTrait.value?.stats
  if (!stats || !(stats.max > stats.min)) return null
  return (value - stats.min) / (stats.max - stats.min)
}

/** 轴坐标 → 主指标原始值（拖动时用）。 */
function primaryRawValue(axisValue) {
  if (rawMode.value) return axisValue
  if (!props.payload?.normalize) return axisValue
  const stats = primaryTrait.value?.stats
  if (!stats || !(stats.max > stats.min)) return null
  return stats.min + axisValue * (stats.max - stats.min)
}

const bandMarks = computed(() => {
  if (!bandApplies.value) return []
  const marks = []
  for (const [key, value, tag] of [['lower', bandLower.value, t('下限')], ['upper', bandUpper.value, t('上限')]]) {
    if (value === null) continue
    const axisValue = primaryAxisValue(value)
    if (axisValue === null) continue
    marks.push({ key, value, tag, x: toX(axisValue) })
  }
  return marks
})

const bandRect = computed(() => {
  const lower = bandMarks.value.find((mark) => mark.key === 'lower')
  const upper = bandMarks.value.find((mark) => mark.key === 'upper')
  if (!lower || !upper) return null
  return { x: Math.min(lower.x, upper.x), width: Math.abs(upper.x - lower.x) }
})

// ── 拖动 ─────────────────────────────────────
const axisSpan = computed(() => {
  const { xMin, xMax } = view.value
  return (xMax - xMin) || 1
})

/** 按轴的量级把拖动结果取整，避免拖出 1.7384000000000001 这种数。 */
function roundToAxis(value) {
  const span = axisSpan.value
  const decimals = span >= 100 ? 0 : span >= 10 ? 1 : span >= 1 ? 2 : 3
  return Math.round(value * 10 ** decimals) / 10 ** decimals
}

function viewXFromEvent(event) {
  const rect = svgEl.value?.getBoundingClientRect()
  if (!rect || !rect.width) return null
  return (event.clientX - rect.left) * (VIEW_W / rect.width)
}

function axisValueFromViewX(x) {
  const { xMin, xMax } = view.value
  const ratio = Math.min(1, Math.max(0, (x - PAD.left) / plotW))
  return xMin + ratio * (xMax - xMin)
}

function commitDrag(which, viewX) {
  const raw = primaryRawValue(axisValueFromViewX(viewX))
  if (raw === null) return
  const next = roundToAxis(raw)
  if (which === 'lower') {
    bandLower.value = bandUpper.value === null ? next : Math.min(next, bandUpper.value)
  } else {
    bandUpper.value = bandLower.value === null ? next : Math.max(next, bandLower.value)
  }
}

function beginDrag(event, which) {
  if (!bandApplies.value) return
  event.preventDefault()
  dragging.value = which
  const move = (moveEvent) => {
    const x = viewXFromEvent(moveEvent)
    if (x !== null) commitDrag(which, x)
  }
  const stop = () => {
    dragging.value = null
    window.removeEventListener('pointermove', move)
    window.removeEventListener('pointerup', stop)
    window.removeEventListener('pointercancel', stop)
  }
  window.addEventListener('pointermove', move)
  window.addEventListener('pointerup', stop)
  window.addEventListener('pointercancel', stop)
  move(event)
}

/** 键盘微调：焦点在把手上时，方向键走轴长的 1%。 */
function nudge(event, which) {
  if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return
  event.preventDefault()
  const current = which === 'lower' ? bandLower.value : bandUpper.value
  if (current === null) return
  const axisValue = primaryAxisValue(current)
  if (axisValue === null) return
  const step = axisSpan.value / 100 * (event.key === 'ArrowRight' ? 1 : -1)
  commitDrag(which, toX(axisValue + step))
}

/** 手填数字：先精确赋值，避免被轴取整改成别的数。 */
function useInput(event, which) {
  const value = numberOf(event.target.value)
  if (value === null) {
    if (which === 'lower') bandLower.value = null
    else bandUpper.value = null
    return
  }
  if (which === 'lower') bandLower.value = bandUpper.value === null ? value : Math.min(value, bandUpper.value)
  else bandUpper.value = bandLower.value === null ? value : Math.max(value, bandLower.value)
}

// ── 实时统计 ─────────────────────────────────────
const primaryValues = computed(() => (primaryTrait.value?.values ?? []).map((value) => numberOf(value)).filter((value) => value !== null))
const sortedPrimary = computed(() => [...primaryValues.value].sort((a, b) => a - b))

// 拖动会改这两个数，所以区间内比例必须在这里算而不是读 payload.band
const liveBand = computed(() => {
  const lower = bandLower.value
  const upper = bandUpper.value
  let inside = 0
  for (const value of primaryValues.value) {
    if (lower !== null && value < lower) continue
    if (upper !== null && value > upper) continue
    inside += 1
  }
  const total = primaryValues.value.length
  return { inside, total, ratio: total ? inside / total : 0 }
})

const livePosition = computed(() => {
  if (!sortedPrimary.value.length) return null
  const low = bandLower.value === null ? 0 : percentileOf(sortedPrimary.value, bandLower.value)
  const high = bandUpper.value === null ? 100 : percentileOf(sortedPrimary.value, bandUpper.value)
  if (low === null || high === null) return null
  return { low, high }
})

const dirty = computed(() => {
  const rawMin = numberOf(props.payload?.band?.rawMin)
  const rawMax = numberOf(props.payload?.band?.rawMax)
  return bandLower.value !== rawMin || bandUpper.value !== rawMax
})

function applyBand() {
  emit('apply', { min: bandLower.value, max: bandUpper.value })
  emit('close')
}

// ── 下方数字 ──────────────────────────────────────
const detail = computed(() => {
  const p = props.payload
  if (!p) return null
  if (focused.value === null) {
    const stats = p.primaryStats ?? {}
    return {
      title: t('全部性状（{n} 个）', { n: p.traits.length }),
      isBandMetric: true,
      rows: [
        [t('区间（{unit}）', { unit: p.band.unit || '' }), bandText()],
        [t('区间内'), `${liveBand.value.inside} / ${liveBand.value.total} (${(liveBand.value.ratio * 100).toFixed(1)}%)`],
        [t('位置'), positionText()],
        [t('指标'), p.band.metricLabel || p.band.metric],
        [t('均值 ± 标准差'), `${fmt(stats.mean)} ± ${fmt(stats.sd)}`],
        [t('中位数 [IQR]'), `${fmt(stats.median)} [${fmt(stats.q1)}–${fmt(stats.q3)}]`],
        [t('全距'), `${fmt(stats.min)} – ${fmt(stats.max)}`],
      ],
      note: p.normalize
        ? t('当前为归一化视图：每条曲线按自身 min–max 缩放到 0–1，只能比形状，不能比绝对幅度。拖动两条虚线可改区间。')
        : t('当前为原始单位视图：区间与统计只针对主指标 {m}。', { m: p.band.metric }),
    }
  }
  const trait = focusedTrait.value
  if (!trait) return null
  const stats = trait.stats
  const isBandMetric = trait.name === p.band.metric
  return {
    title: `${trait.label}${trait.unit ? ` (${trait.unit})` : ''}`,
    isBandMetric,
    rows: [
      [t('字段'), trait.name],
      [t('当前视图'), rawMode.value ? t('实数图（{unit}）', { unit: trait.unit || t('无量纲') }) : t('归一化图（0–1）')],
      [t('实例数'), String(stats.n)],
      ...(isBandMetric
        ? [[t('区间（{unit}）', { unit: p.band.unit || '' }), bandText()],
           [t('区间内'), `${liveBand.value.inside} / ${liveBand.value.total} (${(liveBand.value.ratio * 100).toFixed(1)}%)`],
           [t('位置'), positionText()]]
        : [[t('区间'), t('该区间只适用于 {m}', { m: p.band.metric })]]),
      [t('均值 ± 标准差'), `${fmt(stats.mean)} ± ${fmt(stats.sd)}`],
      [t('中位数 [IQR]'), `${fmt(stats.median)} [${fmt(stats.q1)}–${fmt(stats.q3)}]`],
      [t('全距'), `${fmt(stats.min)} – ${fmt(stats.max)}`],
    ],
    note: isBandMetric
      ? t('这一列就是判定合格与否的主指标。拖动两条虚线，上面的比例会实时跟着变。')
      : t('这一列只作为对照曲线，不参与合格判定。'),
  }
})

function bandText() {
  const low = bandLower.value === null ? '−∞' : String(bandLower.value)
  const high = bandUpper.value === null ? '+∞' : String(bandUpper.value)
  return `${low} – ${high}`
}

function positionText() {
  const position = livePosition.value
  if (!position) return '—'
  return t('区间覆盖第 {low}–{high} 百分位', {
    low: position.low.toFixed(1), high: position.high.toFixed(1),
  })
}

function fmt(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return '—'
  const magnitude = Math.abs(number)
  if (magnitude >= 1000) return number.toFixed(0)
  if (magnitude >= 100) return number.toFixed(1)
  if (magnitude >= 1) return number.toFixed(3)
  return number.toFixed(4)
}
</script>

<template>
  <Teleport to="body">
    <div v-if="open && payload" class="gp-mask" @click.self="emit('close')">
      <div class="gp-card" role="dialog" :aria-label="t('分级图预览')">
        <header class="gp-head">
          <strong><LineChart :size="16" />{{ t('分级图预览') }}</strong>
          <span class="gp-sub">
            {{ payload.band.metricLabel }}{{ payload.band.unit ? ` (${payload.band.unit})` : '' }}
            {{ t('区间') }} {{ bandText() }}
            · <b>{{ (liveBand.ratio * 100).toFixed(1) }}%</b>
          </span>
          <button class="gp-close" type="button" :title="t('关闭')" @click="emit('close')"><X :size="17" /></button>
        </header>

        <div class="gp-chart">
          <svg ref="svgEl" :viewBox="`0 0 ${VIEW_W} ${VIEW_H}`" class="gp-svg" role="img" :aria-label="t('性状分布曲线')">
            <!-- 网格与刻度 -->
            <g class="gp-axis">
              <line v-for="tick in yTicks" :key="`y${tick.value}`"
                    :x1="PAD.left" :x2="PAD.right" :y1="tick.y" :y2="tick.y" class="gp-grid" />
              <text v-for="tick in yTicks" :key="`yl${tick.value}`"
                    :x="PAD.left - 12" :y="tick.y + 4" class="gp-tick" text-anchor="end">{{ tick.label }}</text>
              <text v-for="tick in xTicks" :key="`xl${tick.value}`"
                    :x="tick.x" :y="PAD.bottom + 26" class="gp-tick" text-anchor="middle">{{ tick.label }}</text>
              <line :x1="PAD.left" :x2="PAD.right" :y1="PAD.bottom" :y2="PAD.bottom" class="gp-baseline" />
              <!-- 轴单位：归一化图写 0–1，实数图写真实单位，不然两个视图长得一模一样 -->
              <text :x="PAD.right" :y="PAD.bottom + 46" class="gp-axis-note" text-anchor="end">
                {{ rawMode ? `${focusedTrait?.label} (${focusedTrait?.unit || t('无量纲')})` : t('归一化 0–1') }}
              </text>
            </g>

            <!-- 区间底色 -->
            <rect v-if="bandRect" :x="bandRect.x" :y="PAD.top" :width="bandRect.width" :height="plotH" class="gp-band-fill" />

            <!-- 曲线：聚焦时其余淡出，被选中的加粗 -->
            <g v-for="path in paths" :key="path.name" class="gp-series"
               :class="{ dim: !isActive(path.name), active: focused === path.name || path.solo }">
              <path :d="path.d" :stroke="path.color" class="gp-line" />
            </g>

            <!-- 区间边界：虚线 + 可拖的把手。
                 虚线本身只有 1.6px，直接点很难命中，所以上面叠一条透明的粗线做热区。 -->
            <g v-for="mark in bandMarks" :key="mark.key" class="gp-handle" :class="{ dragging: dragging === mark.key }">
              <line :x1="mark.x" :x2="mark.x" :y1="PAD.top" :y2="PAD.bottom" class="gp-band-line" />
              <line
                :x1="mark.x" :x2="mark.x" :y1="PAD.top" :y2="PAD.bottom"
                class="gp-band-hit" @pointerdown="beginDrag($event, mark.key)"
              />
              <g
                :transform="`translate(${mark.x}, ${PAD.top - 8})`"
                class="gp-grip" role="slider" tabindex="0"
                :aria-label="`${mark.tag} ${mark.value}`"
                :aria-valuenow="mark.value"
                @pointerdown="beginDrag($event, mark.key)"
                @keydown="nudge($event, mark.key)"
              >
                <rect x="-40" y="-18" width="80" height="27" rx="7" class="gp-band-tag" />
                <text x="0" y="1" class="gp-band-tag-text" text-anchor="middle">{{ mark.value }}</text>
                <path d="M-6,9 L0,15 L6,9 Z" class="gp-band-tag-caret" />
              </g>
            </g>

            <!-- 不能拖的时候说清楚为什么，而不是让把手凭空消失 -->
            <text v-if="!bandApplies" :x="PAD.left" :y="PAD.top + 16" class="gp-band-note">
              {{ t('区间只属于主指标 {m}；切换回它可以继续拖动。', { m: payload.band.metricLabel }) }}
            </text>
          </svg>
        </div>

        <!-- 视图切换（只看聚焦的性状）+ 性状按钮 -->
        <div class="gp-controls">
          <div v-if="focusedTrait" class="gp-modes" role="group" :aria-label="t('视图')">
            <button type="button" class="gp-mode" :class="{ on: mode === 'norm' }" @click="mode = 'norm'">
              {{ t('归一化图') }}
            </button>
            <button type="button" class="gp-mode" :class="{ on: mode === 'raw' }" :disabled="!focusedTrait.raw" @click="mode = 'raw'">
              {{ t('实数图') }}
            </button>
          </div>

          <div class="gp-buttons">
            <button type="button" class="gp-btn" :class="{ on: focused === null }" @click="focused = null">
              {{ t('全部（{n}）', { n: traits.length }) }}
            </button>
          <button
            v-for="trait in traits" :key="trait.name" type="button"
            class="gp-btn" :class="{ on: focused === trait.name }"
            :style="{ '--c': trait.color }"
            @click="focused = focused === trait.name ? null : trait.name"
          >
            <i class="gp-dot" />
            {{ trait.label }}
          </button>
          </div>
        </div>

        <!-- 区间：两个数字都能手填，也能拖图上的把手 -->
        <div class="gp-band-bar">
          <MoveHorizontal :size="14" class="gp-drag-icon" />
          <label class="gp-band-input">
            <span>{{ t('下限') }}</span>
            <input type="number" step="any" :value="bandLower ?? ''" :placeholder="t('留空 = 不限')" @change="useInput($event, 'lower')" />
          </label>
          <label class="gp-band-input">
            <span>{{ t('上限') }}</span>
            <input type="number" step="any" :value="bandUpper ?? ''" :placeholder="t('留空 = 不限')" @change="useInput($event, 'upper')" />
          </label>
          <button class="gp-band-action" type="button" :disabled="!dirty" @click="applyBand">
            <Check :size="13" />{{ t('应用为分级区间') }}
          </button>
          <button class="gp-band-action" type="button" :disabled="!dirty" @click="resetView">
            <RotateCcw :size="13" />{{ t('还原') }}
          </button>
          <span class="gp-band-hint">{{ t('拖动虚线或方向键微调，比例实时变化') }}</span>
        </div>

        <!-- 下方数字。key 跟视图与聚焦状态走：切换时整块重新挂载，动画才会重播。 -->
        <div v-if="detail" :key="`${focused ?? 'all'}:${mode}`" class="gp-detail" :class="{ focused: focused !== null }">
          <p class="gp-detail-title">
            {{ detail.title }}
            <em v-if="detail.isBandMetric">{{ t('主指标') }}</em>
          </p>
          <dl class="gp-rows">
            <template v-for="row in detail.rows" :key="row[0]">
              <dt>{{ row[0] }}</dt>
              <dd>{{ row[1] }}</dd>
            </template>
          </dl>
          <p class="gp-note">{{ detail.note }}</p>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.gp-mask {
  position: fixed; inset: 0; z-index: 950; display: grid; place-items: center;
  padding: 20px; background: rgba(8, 14, 24, .82); backdrop-filter: blur(3px);
}
.gp-card {
  display: grid; grid-template-rows: auto minmax(0, 1fr) auto auto auto;
  width: min(1120px, 100%); max-height: 94vh; overflow-y: auto;
  border-radius: 16px; background: #0a1020;
  box-shadow: 0 40px 90px -34px rgba(0, 0, 0, .9);
}
.gp-head {
  display: flex; align-items: center; gap: 12px; flex-wrap: wrap;
  padding: 12px 16px; border-bottom: 1px solid #16233a;
}
.gp-head strong { display: flex; align-items: center; gap: 7px; font-size: 12.5px; color: #e6eef7; }
.gp-head strong svg { color: #00d8ff; }
.gp-sub { font-size: 10.5px; color: #6f819b; }
.gp-sub b { color: #ffb020; font-variant-numeric: tabular-nums; }
.gp-close {
  margin-left: auto; display: grid; place-items: center; width: 28px; height: 28px;
  border: 1px solid #1e3050; border-radius: 8px; background: transparent;
  color: #8fa2bb; cursor: pointer;
}
.gp-close:hover { background: #16233a; color: #e6eef7; }

.gp-chart { min-height: 0; padding: 6px 10px 0; }
/* touch-action: none 才能让触控板/触屏上的拖动不被页面滚动抢走 */
.gp-svg { display: block; width: 100%; height: auto; max-height: 46vh; touch-action: none; }

.gp-grid { stroke: #16233a; stroke-width: 1; }
.gp-baseline { stroke: #1e3050; stroke-width: 1.2; }
.gp-tick { fill: #6f819b; font-size: 13px; font-family: inherit; }
.gp-axis-note { fill: #55677f; font-size: 11.5px; font-family: inherit; }

.gp-band-fill { fill: #ffb020; opacity: .07; transition: opacity .4s ease; }
.gp-band-line { stroke: #ffb020; stroke-width: 1.6; stroke-dasharray: 6 6; opacity: .8; }
.gp-band-tag { fill: #ffb020; opacity: .92; transition: opacity .18s ease, fill .18s ease; }
.gp-band-tag-text { fill: #0a1020; font-size: 12px; font-weight: 700; font-family: inherit; pointer-events: none; }
.gp-band-tag-caret { fill: #ffb020; opacity: .92; }
.gp-band-note { fill: #7a8ca3; font-size: 12px; font-family: inherit; }

/* 热区：透明粗线，让整条虚线都能抓住 */
.gp-band-hit { stroke: transparent; stroke-width: 20; cursor: ew-resize; }
/* 把手：光标 + 悬停变亮，让人知道这里可以拖 */
.gp-grip { cursor: ew-resize; outline: none; }
.gp-grip:hover .gp-band-tag, .gp-grip:focus-visible .gp-band-tag { opacity: 1; }
.gp-grip:focus-visible .gp-band-tag { stroke: #ffffff; stroke-width: 1.4; }
.gp-handle.dragging .gp-band-line { opacity: 1; stroke-dasharray: none; }
.gp-handle.dragging .gp-band-tag { fill: #ffd166; }

/* 动画核心：其余曲线淡出并变细，被选中的加粗。
   opacity/stroke-width 都有过渡，所以切换是连续变化而不是瞬切。 */
.gp-series .gp-line {
  fill: none; stroke-width: 2.2; stroke-linejoin: round; stroke-linecap: round;
  opacity: 1;
  transition: opacity .42s ease, stroke-width .42s ease;
}
.gp-series.dim .gp-line { opacity: .07; stroke-width: 1.4; }
.gp-series.active .gp-line { opacity: 1; stroke-width: 3.4; }

.gp-controls {
  display: flex; align-items: center; flex-wrap: wrap; gap: 8px 14px;
  padding: 10px 16px; border-top: 1px solid #16233a;
}
.gp-modes { display: inline-flex; padding: 2px; border: 1px solid #1e3050; border-radius: 8px; background: #0d1728; }
.gp-mode {
  padding: 4px 11px; border: 0; border-radius: 6px; background: transparent;
  color: #8fa2bb; font-size: 10.5px; font-family: inherit; cursor: pointer;
  transition: background .2s ease, color .2s ease;
}
.gp-mode.on { background: #1b3556; color: #eaf3fb; }
.gp-mode:disabled { opacity: .4; cursor: not-allowed; }

.gp-buttons { display: flex; flex-wrap: wrap; gap: 7px; }
.gp-btn {
  display: inline-flex; align-items: center; gap: 6px; padding: 5px 11px;
  border: 1px solid #1e3050; border-radius: 999px; background: #101a2c;
  color: #a8b8cc; font-size: 10.5px; font-family: inherit; cursor: pointer;
  transition: background .2s ease, color .2s ease, border-color .2s ease;
}
.gp-btn:hover { border-color: #2d4a72; color: #e6eef7; }
.gp-btn.on { border-color: var(--c, #00d8ff); background: #16233a; color: #eaf3fb; }
.gp-dot {
  width: 8px; height: 8px; flex: none; border-radius: 999px;
  background: var(--c, #6f819b); transition: opacity .3s ease, transform .3s ease;
}
.gp-btn:not(.on) .gp-dot { opacity: .45; }

.gp-detail {
  display: grid; gap: 8px; padding: 12px 16px 16px;
  border-top: 1px solid #16233a; background: #0c1425;
  animation: gp-rise .34s ease both;
}
/* 可拖区间那一行：手填输入框 + 应用/还原 */
.gp-band-bar {
  display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px;
  padding: 8px 16px; border-top: 1px solid #16233a; background: #0c1425;
}
.gp-drag-icon { color: #ffb020; flex: none; }
.gp-band-input { display: inline-flex; align-items: center; gap: 5px; font-size: 10px; color: #6f819b; }
.gp-band-input input {
  width: 82px; padding: 3px 6px; border: 1px solid #1e3050; border-radius: 6px;
  background: #101a2c; color: #e6eef7; font-size: 10.5px; font-family: inherit;
  font-variant-numeric: tabular-nums;
}
.gp-band-action {
  display: inline-flex; align-items: center; gap: 4px; padding: 3px 9px;
  border: 1px solid #1e3050; border-radius: 6px; background: #101a2c;
  color: #a8b8cc; font-size: 10px; font-family: inherit; cursor: pointer;
}
.gp-band-action:not(:disabled):hover { border-color: #2d4a72; color: #eaf3fb; }
.gp-band-action:disabled { opacity: .4; cursor: not-allowed; }
.gp-band-hint { font-size: 9.5px; color: #55677f; }
@keyframes gp-rise { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }
.gp-detail-title {
  display: flex; align-items: center; gap: 8px; margin: 0;
  font-size: 11.5px; font-weight: 700; color: #dbe7f3;
}
.gp-detail-title em {
  font-style: normal; padding: 1px 7px; border-radius: 999px;
  background: #1d3a2c; color: #7fe0a6; font-size: 9px; font-weight: 700;
}
.gp-rows {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
  gap: 4px 22px; margin: 0;
}
/* 逐行错开一点点，切换性状时数字是一行行浮出来的（不是整块闪一下）。 */
.gp-rows > * { animation: gp-rise .3s ease both; }
.gp-rows > :nth-child(1) { animation-delay: 0s; }
.gp-rows > :nth-child(2) { animation-delay: .02s; }
.gp-rows > :nth-child(3) { animation-delay: .04s; }
.gp-rows > :nth-child(4) { animation-delay: .06s; }
.gp-rows > :nth-child(5) { animation-delay: .08s; }
.gp-rows > :nth-child(6) { animation-delay: .1s; }
.gp-rows > :nth-child(7) { animation-delay: .12s; }
.gp-rows > :nth-child(8) { animation-delay: .14s; }
.gp-rows > :nth-child(n+9) { animation-delay: .16s; }
.gp-rows dt { font-size: 9.5px; color: #6f819b; }
.gp-rows dd {
  margin: 0 0 4px; font-size: 11.5px; color: #e6eef7;
  font-variant-numeric: tabular-nums;
}
.gp-note { margin: 2px 0 0; font-size: 9.5px; line-height: 1.6; color: #6f819b; }
</style>
