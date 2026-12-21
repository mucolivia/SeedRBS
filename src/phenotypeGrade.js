// 表型分级：把测量 CSV 的某一列按用户手选区间切成「范围内 / 范围外」，
// 给出比例、分布位置（分位数坐标）以及命中实例的位置坐标。
//
// 为什么单独一个模块：界面要「实时」——拖动区间就得立刻出结果，不能每改一个数字
// 就跑一次后端。所以统计放在纯函数里，前端直接算；后端画图时复用同一套定义，
// 保证「界面上的 42.9%」和「图上的 42.9%」永远是一个数。
//
// 指标一律按列名取，不按列位置：measure_prediction.py 的列顺序改过，
// 按位置读会静默错位。

// 界面上优先展示的指标（其余数值列仍然可选，排在后面）。
// 顺序按「作物考种最常看的量」排，不是按 CSV 列序：
// 物理尺寸（Feret 长/短径）是考种第一位的量，所以带单位的排最前。
export const PREFERRED_METRICS = [
  'feret_max_mm', 'feret_min_mm', 'equivalent_diameter_mm', 'area_mm2', 'feret_ratio',
  'feret_max_px', 'feret_min_px', 'equivalent_diameter_px', 'area_px',
  'circularity', 'solidity', 'aspect_ratio', 'eccentricity', 'wrinkle_index',
  'maturity_proxy', 'confidence', 'glcm_contrast', 'glcm_entropy', 'gradient_energy',
]

// 这些列是标识/坐标/定标元数据，不是可分级性状。
// scale_bar_px 与 px_per_mm 是「这张图的放大倍数」，同一张图内恒定，
// 拿它们做分级只会得到「全部 93」这种没有意义的分布。
const NON_METRIC = new Set([
  'instance_id', 'class_id', 'bbox_x', 'bbox_y', 'centroid_x', 'centroid_y',
  'bbox_width_px', 'bbox_height_px', 'image', 'scale_unit',
  'scale_bar_px', 'px_per_mm',
])

/** 从 CSV 表头（或 report.features）挑出可做分级的数值列，按偏好排序。 */
export function metricColumns(features = []) {
  const names = [...new Set(features)].filter((name) => typeof name === 'string' && name && !NON_METRIC.has(name))
  const preferred = PREFERRED_METRICS.filter((name) => names.includes(name))
  const rest = names.filter((name) => !PREFERRED_METRICS.includes(name)).sort()
  return [...preferred, ...rest]
}

/** 把任意值转成有限数字；空串、NA、null 都返回 null（不能当 0）。 */
export function numberOf(value) {
  if (value === null || value === undefined || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

/** 线性插值分位数（与 numpy 默认一致），p 取 0~100。 */
export function quantile(sortedValues, p) {
  const count = sortedValues.length
  if (!count) return null
  if (count === 1) return sortedValues[0]
  const position = (count - 1) * (p / 100)
  const low = Math.floor(position)
  const high = Math.ceil(position)
  if (low === high) return sortedValues[low]
  return sortedValues[low] + (sortedValues[high] - sortedValues[low]) * (position - low)
}

/** 一个值在样本中的百分位（0~100）：小于它的占比 + 半个等值组。 */
export function percentileOf(sortedValues, value) {
  const count = sortedValues.length
  if (!count) return null
  let below = 0
  let equal = 0
  for (const item of sortedValues) {
    if (item < value) below += 1
    else if (item === value) equal += 1
  }
  return ((below + equal / 2) / count) * 100
}

export function describe(sortedValues) {
  const count = sortedValues.length
  if (!count) return { count: 0, min: null, max: null, mean: null, median: null, sd: null, q1: null, q3: null }
  const sum = sortedValues.reduce((total, value) => total + value, 0)
  const mean = sum / count
  const variance = count > 1
    ? sortedValues.reduce((total, value) => total + (value - mean) ** 2, 0) / (count - 1)
    : 0
  return {
    count,
    min: sortedValues[0],
    max: sortedValues[count - 1],
    mean,
    median: quantile(sortedValues, 50),
    sd: Math.sqrt(variance),
    q1: quantile(sortedValues, 25),
    q3: quantile(sortedValues, 75),
  }
}

/**
 * 核心：按 [min, max] 分级。
 *
 * @param rows     features 行（对象数组）
 * @param options  { metric, min, max }
 * @returns 比例、分布位置与命中实例；区间为闭区间 [min, max]。
 *           min/max 传 null 表示该侧不设限（只给最小值 = 「≥ x 占多少」）。
 */
export function gradeRows(rows = [], { metric, min = null, max = null } = {}) {
  const lower = numberOf(min)
  const upper = numberOf(max)
  const all = []
  const matches = []
  let invalid = 0

  for (const row of rows) {
    if (!row || typeof row !== 'object') { invalid += 1; continue }
    const value = numberOf(row[metric])
    if (value === null) { invalid += 1; continue }
    all.push(value)
    if (lower !== null && value < lower) continue
    if (upper !== null && value > upper) continue
    matches.push({
      image: row.image ?? '',
      instance_id: row.instance_id ?? null,
      class_id: row.class_id ?? null,
      value,
      // 位置坐标：点开结果时靠这两个数在图上找到它
      centroid_x: numberOf(row.centroid_x),
      centroid_y: numberOf(row.centroid_y),
      bbox_x: numberOf(row.bbox_x),
      bbox_y: numberOf(row.bbox_y),
      bbox_width_px: numberOf(row.bbox_width_px),
      bbox_height_px: numberOf(row.bbox_height_px),
      // Caliper diameters: real seed length/width, independent of how the seed
      // happens to lie. Carried along so the match table can show shape without
      // the caller having to look the row up again.
      feret_max_px: numberOf(row.feret_max_px),
      feret_min_px: numberOf(row.feret_min_px),
      feret_max_mm: numberOf(row.feret_max_mm),
      feret_min_mm: numberOf(row.feret_min_mm),
      feret_ratio: numberOf(row.feret_ratio),
      feret_angle_deg: numberOf(row.feret_angle_deg),
    })
  }

  const sorted = [...all].sort((left, right) => left - right)
  const total = sorted.length
  const inRange = matches.length
  const stats = describe(sorted)

  // 「位置坐标」——区间在分布坐标轴上的位置：起点/终点各处于第几分位
  const position = {
    lower,
    upper,
    lowerPercentile: lower === null ? 0 : percentileOf(sorted, lower),
    upperPercentile: upper === null ? 100 : percentileOf(sorted, upper),
    medianPercentile: 50,
  }

  return {
    metric,
    min: lower,
    max: upper,
    total,
    invalid,
    inRange,
    outOfRange: total - inRange,
    // 保留原始小数：界面自己决定显示几位，避免这里四舍五入后图/表不一致
    ratio: total ? inRange / total : 0,
    stats,
    position,
    // 命中实例按指标值升序，便于直接看「最小的几个 / 最大的几个」
    matches: matches.sort((left, right) => left.value - right.value),
  }
}

/**
 * 直方图分箱（用于画分布图与确定横轴范围）。
 * 箱宽按 Sturges 规则定箱数，并对「全部值相同」这种退化情况兜底。
 */
export function histogram(values, { bins = 0 } = {}) {
  const clean = values.filter((value) => Number.isFinite(value))
  if (!clean.length) return { bins: [], width: 0, min: null, max: null }
  const min = Math.min(...clean)
  const max = Math.max(...clean)
  const binCount = bins > 0 ? bins : Math.max(1, Math.min(40, Math.ceil(Math.log2(clean.length || 1) + 1)))
  if (max === min) {
    return { bins: [{ from: min, to: max, count: clean.length }], width: 0, min, max }
  }
  const width = (max - min) / binCount
  const buckets = Array.from({ length: binCount }, (_, index) => ({
    from: min + index * width,
    to: index === binCount - 1 ? max : min + (index + 1) * width,
    count: 0,
  }))
  for (const value of clean) {
    const index = value === max ? binCount - 1 : Math.floor((value - min) / width)
    buckets[Math.max(0, Math.min(binCount - 1, index))].count += 1
  }
  return { bins: buckets, width, min, max }
}

/** 比例文本：约定一律同时给「百分比 + 分数」，学术图表必须能看出样本量。 */
export function percentText(inRange, total, digits = 1) {
  if (!total) return '—'
  return `${((inRange / total) * 100).toFixed(digits)}%`
}

/**
 * Band statistics over a plain value array.
 *
 * Used by the interactive preview while the handles are being dragged: the
 * backend cannot answer mid-drag, so the browser recomputes. It must agree with
 * ``plot_phenotype_grade.band_statistics`` exactly — closed interval on both
 * edges, null edges mean unbounded, non-finite values dropped from the
 * denominator rather than counted as outside. ``detail`` keeps the matched
 * values so the caller can overlay them or compute percentiles.
 */
export function bandStats(values = [], { min = null, max = null } = {}) {
  const lower = numberOf(min)
  const upper = numberOf(max)
  let inside = 0
  let total = 0
  let invalid = 0
  const detail = []

  for (const value of values) {
    const number = numberOf(value)
    if (number === null) { invalid += 1; continue }
    total += 1
    if (lower !== null && number < lower) continue
    if (upper !== null && number > upper) continue
    inside += 1
    detail.push(number)
  }

  return {
    inside,
    total,
    invalid,
    outside: total - inside,
    ratio: total ? inside / total : 0,
    detail,
  }
}
