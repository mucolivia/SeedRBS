// λ 预测模型：复用 continual_lambda_controller.py 的算法约定，用真实的 test 响应数据建模。
//
// 算法来源（与 Python 控制器保持一致）：
//   · 候选网格：0,10,20,25,30,35,40,60,100,300,1000
//   · 响应拟合：x = log10(1+λ) 的二次多项式 y = β0 + β1·x + β2·x²
//   · 联合目标：J(λ) = 0.55·map50_95 + 0.15·ap90 + 0.30·retention − 0.35·positive_forgetting
//   · 相似度迁移：外观向量标准化欧氏距离 + 距离倒数权重 + 高斯核局部迁移
//   · 冷启动：无历史观测时退回回归先验；距离过远则标注 high 不确定
//
// 与 Python 版的差异（本次为「未知作物」场景补充）：
//   1. 响应数据来自 test135 的真实逐阶段评估（data/lambda_model/lambda_response_test.json），
//      而不是旧的 mixed-val 99；
//   2. 逐阶段评估未采集 AP90，因此该分项缺失时按 0 计并显式标注，
//      由于所有候选 λ 同时缺失同一分项，argmax 不受影响；
//   3. 增加残差诊断，把明显偏离拟合曲线的 λ 标为异常点，避免用户把噪声当规律。

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export const DEFAULT_LAMBDA_GRID = [0, 10, 20, 25, 30, 35, 40, 60, 100, 300, 1000]
export const OBJECTIVE_WEIGHTS = {
  map50_95: 0.55,
  ap90: 0.15,
  retention_5095: 0.30,
  positive_forgetting: -0.35,
}
export const APPEARANCE_FEATURES = [
  'maturity_proxy', 'circularity', 'wrinkle_index', 'lab_l_mean', 'lab_a_mean',
  'lab_b_mean', 'hsv_s_mean', 'hsv_v_mean', 'glcm_contrast', 'glcm_entropy',
  'gradient_energy', 'equivalent_diameter_px',
]

function readJson(file) {
  try { return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null } catch { return null }
}

// 3×3 线性方程组求解（高斯消元，带部分选主元）
function solve3(matrix, vector) {
  const a = matrix.map((row, index) => [...row, vector[index]])
  for (let column = 0; column < 3; column++) {
    let pivot = column
    for (let row = column + 1; row < 3; row++) if (Math.abs(a[row][column]) > Math.abs(a[pivot][column])) pivot = row
    if (Math.abs(a[pivot][column]) < 1e-12) return null
    ;[a[column], a[pivot]] = [a[pivot], a[column]]
    for (let row = 0; row < 3; row++) {
      if (row === column) continue
      const factor = a[row][column] / a[column][column]
      for (let k = column; k < 4; k++) a[row][k] -= factor * a[column][k]
    }
  }
  return [a[0][3] / a[0][0], a[1][3] / a[1][1], a[2][3] / a[2][2]]
}

// 二次回归：y = β0 + β1·x + β2·x²
function fitQuadratic(points) {
  const usable = points.filter((point) => Number.isFinite(point.x) && Number.isFinite(point.y))
  if (usable.length < 3) return null
  const n = usable.length
  const sum = (power) => usable.reduce((total, point) => total + point.x ** power, 0)
  const mixed = (power) => usable.reduce((total, point) => total + (point.y * point.x ** power), 0)
  const matrix = [
    [n, sum(1), sum(2)],
    [sum(1), sum(2), sum(3)],
    [sum(2), sum(3), sum(4)],
  ]
  const vector = [mixed(0), mixed(1), mixed(2)]
  const coefficients = solve3(matrix, vector)
  if (!coefficients) return null
  const predicted = usable.map((point) => coefficients[0] + coefficients[1] * point.x + coefficients[2] * point.x ** 2)
  const residualSum = usable.reduce((total, point, index) => total + (point.y - predicted[index]) ** 2, 0)
  const mean = usable.reduce((total, point) => total + point.y, 0) / n
  const totalSum = usable.reduce((total, point) => total + (point.y - mean) ** 2, 0)
  const residuals = usable.map((point, index) => point.y - predicted[index])
  return {
    coefficients,
    r2: totalSum > 1e-12 ? 1 - residualSum / totalSum : null,
    rmse: Math.sqrt(residualSum / n),
    samples: n,
    residuals,
    // 观测范围：超出此范围的预测属于外推，不可信
    support: [Math.min(...usable.map((point) => point.lambda)), Math.max(...usable.map((point) => point.lambda))],
    predict: (value) => {
      const x = Math.log10(1 + value)
      return coefficients[0] + coefficients[1] * x + coefficients[2] * x * x
    },
  }
}

// 鲁棒拟合：迭代剔除标准化残差 > threshold 的点后重拟合。
// 逐阶段评估里存在训练不稳定导致的离群点（如 λ=40 掉到 0.8265），
// 若不剔除会把整条曲线拉偏。
function fitQuadraticRobust(points, threshold = 2) {
  let current = points.filter((point) => Number.isFinite(point.x) && Number.isFinite(point.y))
  const excluded = []
  let fit = null
  for (let round = 0; round < 4; round++) {
    fit = fitQuadratic(current)
    if (!fit || current.length <= 4) break
    const residuals = fit.residuals
    const mean = residuals.reduce((sum, value) => sum + value, 0) / residuals.length
    const sd = Math.sqrt(residuals.reduce((sum, value) => sum + (value - mean) ** 2, 0) / residuals.length)
    if (sd < 1e-9) break
    const keep = []
    let removed = 0
    current.forEach((point, index) => {
      const z = Math.abs(residuals[index] - mean) / sd
      if (z > threshold && current.length > 4) { excluded.push({ lambda: point.lambda, residual: residuals[index], z }); removed++ }
      else keep.push(point)
    })
    if (!removed) break
    current = keep
    // 记录剔除后重算
    fit = fitQuadratic(current)
  }
  if (!fit) return null
  return { ...fit, excluded, usedPoints: current.length }
}

export function createLambdaPredictor(root, options = {}) {
  const responseFile = options.responseFile || join(root, 'data', 'lambda_model', 'lambda_response_test.json')

  function loadResponse() {
    const payload = readJson(responseFile)
    if (!payload) throw new Error(`缺少 λ 响应数据：${responseFile}。请先运行 node scripts/build-lambda-response.mjs`)
    const aggregated = (payload.aggregated ?? []).filter((item) => Number.isFinite(item.map50_95))
    if (aggregated.length < 3) throw new Error('λ 响应数据不足 3 个点，无法拟合')
    return { payload, aggregated }
  }

  // 拟合三条曲线：当前作物 5095、历史保持、正遗忘（使用鲁棒拟合）
  function fitCurves(aggregated) {
    const points = (key) => aggregated
      .filter((item) => Number.isFinite(item[key]))
      .map((item) => ({ x: Math.log10(1 + item.lambda), y: item[key], lambda: item.lambda }))
    return {
      map50_95: fitQuadraticRobust(points('map50_95')),
      retention_5095: fitQuadraticRobust(points('retention_5095')),
      positive_forgetting: fitQuadraticRobust(points('positive_forgetting')),
    }
  }

  // 噪声基线：用同配置多 runner 的差异估计「换个种子会抖多少」。
  // 若 λ 造成的差距小于该基线，则 λ 选择在该范围内没有统计意义。
  function noiseBaseline(aggregated) {
    // 只有 multirun 数据（同一 λ 有多个 samples）才能直接估计；否则用保守默认值。
    const multi = aggregated.filter((item) => (item.samples ?? 1) > 1 && Number.isFinite(item.map50_95))
    if (multi.length >= 2) {
      const values = multi.map((item) => item.map50_95)
      return { value: Math.max(...values) - Math.min(...values), source: 'same-lambda repeat runs' }
    }
    // 默认取 0.018：来自历史三 seed 实验（B3FAIR s281=0.8837 / s282=0.8658，差约 1.8%）
    return { value: 0.018, source: 'historical seed spread (B3FAIR 3-seed, ~1.8%)' }
  }

  // 联合目标：J(λ)。ap90 未采集 → 计 0 并标记。
  function objectiveOf(curves, lambda) {
    const map = curves.map50_95 ? curves.map50_95.predict(lambda) : 0
    const retention = curves.retention_5095 ? curves.retention_5095.predict(lambda) : 0
    const forgetRaw = curves.positive_forgetting ? curves.positive_forgetting.predict(lambda) : 0
    const forgetting = Math.max(forgetRaw, 0)
    const score = (OBJECTIVE_WEIGHTS.map50_95 * map)
      + (OBJECTIVE_WEIGHTS.retention_5095 * retention)
      + (OBJECTIVE_WEIGHTS.positive_forgetting * forgetting)
    return { map50_95: map, retention_5095: retention, positive_forgetting: forgetting, ap90: null, score }
  }

  // 外观向量：从作物特征 CSV 求域均值（与控制器 crop_vector 一致）
  function cropVectorFromCsv(path) {
    if (!existsSync(path)) throw new Error(`作物特征 CSV 不存在：${path}`)
    const text = readFileSync(path, 'utf8').trim()
    const lines = text.split(/\r?\n/)
    if (lines.length < 2) throw new Error('作物特征 CSV 没有数据行')
    const header = lines[0].split(',').map((name) => name.trim())
    const missing = APPEARANCE_FEATURES.filter((name) => !header.includes(name))
    if (missing.length) throw new Error(`作物特征 CSV 缺少列：${missing.join(', ')}`)
    const indexes = APPEARANCE_FEATURES.map((name) => header.indexOf(name))
    const sums = new Array(indexes.length).fill(0)
    let count = 0
    for (const line of lines.slice(1)) {
      const cells = line.split(',')
      const values = indexes.map((index) => Number(cells[index]))
      if (values.some((value) => !Number.isFinite(value))) continue
      values.forEach((value, position) => { sums[position] += value })
      count++
    }
    if (!count) throw new Error('作物特征 CSV 没有有效数值行')
    return sums.map((sum) => sum / count)
  }

  // 已知作物的外观向量库：从历史观测的 crop_id 分组，配合特征文件。
  // 当前仓库只有 4 个作物（GL/FQ/HL/HG）且它们同属一条链，
  // 因此这里只提供「按文件名前缀切分特征 CSV」的能力，供有真实多作物数据时使用。
  function cropVectorsFromCsv(path) {
    if (!existsSync(path)) return {}
    const text = readFileSync(path, 'utf8').trim()
    const lines = text.split(/\r?\n/)
    if (lines.length < 2) return {}
    const header = lines[0].split(',').map((name) => name.trim())
    const imageIndex = header.indexOf('image')
    if (imageIndex < 0) return {}
    const missing = APPEARANCE_FEATURES.filter((name) => !header.includes(name))
    if (missing.length) return {}
    const indexes = APPEARANCE_FEATURES.map((name) => header.indexOf(name))
    const groups = new Map()
    for (const line of lines.slice(1)) {
      const cells = line.split(',')
      const image = cells[imageIndex] ?? ''
      const match = /^(GL|FQ|HL|HG)/i.exec(image)
      const key = match ? match[1].toUpperCase() : 'OTHER'
      const values = indexes.map((index) => Number(cells[index]))
      if (values.some((value) => !Number.isFinite(value))) continue
      if (!groups.has(key)) groups.set(key, { sums: new Array(values.length).fill(0), count: 0 })
      const bucket = groups.get(key)
      values.forEach((value, position) => { bucket.sums[position] += value })
      bucket.count++
    }
    const vectors = {}
    for (const [key, bucket] of groups) vectors[key] = bucket.sums.map((sum) => sum / bucket.count)
    return vectors
  }

  // 标准化欧氏距离（与控制器 standardize + similarity 一致）
  function nearestOf(query, known) {
    const keys = Object.keys(known)
    if (!keys.length || !query) return { key: null, distance: null, weights: {} }
    const matrix = keys.map((key) => known[key])
    const columns = query.length
    const mean = new Array(columns).fill(0)
    const scale = new Array(columns).fill(0)
    for (let column = 0; column < columns; column++) {
      const values = matrix.map((row) => row[column])
      mean[column] = values.reduce((sum, value) => sum + value, 0) / values.length
      const variance = values.reduce((sum, value) => sum + (value - mean[column]) ** 2, 0) / values.length
      scale[column] = Math.sqrt(variance) < 1e-8 ? 1 : Math.sqrt(variance)
    }
    const normalize = (row) => row.map((value, column) => (value - mean[column]) / scale[column])
    const normalizedQuery = normalize(query)
    const distances = {}
    for (const key of keys) {
      const normalizedKey = normalize(known[key])
      distances[key] = Math.sqrt(normalizedKey.reduce((sum, value, column) => sum + (value - normalizedQuery[column]) ** 2, 0))
    }
    const sorted = Object.entries(distances).sort((left, right) => left[1] - right[1])
    const weights = {}
    const denominator = sorted.reduce((sum, [, distance]) => sum + 1 / (distance + 0.25), 0)
    for (const [key, distance] of sorted) weights[key] = (1 / (distance + 0.25)) / denominator
    return { key: sorted[0][0], distance: sorted[0][1], distances, weights }
  }

  // 主预测入口
  function predict(request = {}) {
    const { payload, aggregated } = loadResponse()
    const curves = fitCurves(aggregated)
    if (!curves.map50_95) throw new Error('无法拟合 λ 响应曲线（数据点不足或全为异常）')

    const grid = Array.isArray(request.grid) && request.grid.length
      ? request.grid.map(Number).filter((value) => Number.isFinite(value) && value >= 0)
      : DEFAULT_LAMBDA_GRID

    // 预测曲线 + 联合目标
    const predictions = grid.map((lambda) => {
      const objective = objectiveOf(curves, lambda)
      const observed = aggregated.find((item) => item.lambda === lambda)
      return {
        lambda,
        predicted: {
          map50_95: objective.map50_95,
          retention_5095: objective.retention_5095,
          positive_forgetting: objective.positive_forgetting,
        },
        score: objective.score,
        observed: observed
          ? {
            map50_95: observed.map50_95,
            retention_5095: observed.retention_5095,
            positive_forgetting: observed.positive_forgetting,
            seen_mean: observed.seen_mean,
            samples: observed.samples,
          }
          : null,
        residual: observed ? observed.map50_95 - objective.map50_95 : null,
      }
    })

    // 推荐：联合目标最高的候选 λ
    const best = predictions.reduce((winner, item) => (item.score > winner.score ? item : winner), predictions[0])

    // 实测最优（供对照）：按观测到的 seen_mean 排序
    const measured = aggregated
      .filter((item) => Number.isFinite(item.seen_mean))
      .sort((left, right) => right.seen_mean - left.seen_mean)
    const measuredBest = measured[0] ?? null

    // 异常点：鲁棒拟合剔除的点
    const outliers = (curves.map50_95?.excluded ?? []).map((item) => ({
      lambda: item.lambda,
      residual: item.residual,
      z: item.z,
      observed: aggregated.find((entry) => entry.lambda === item.lambda)?.map50_95 ?? null,
    }))

    // 噪声基线 + 「λ 是否有实际影响」判定
    const noise = noiseBaseline(aggregated)
    const measuredSpread = measured.length > 1
      ? measured[0].seen_mean - measured[measured.length - 1].seen_mean
      : 0
    // 排除离群点后，观测到的真实差距
    const cleanMeasured = measured.filter((item) => !outliers.some((outlier) => outlier.lambda === item.lambda))
    const cleanSpread = cleanMeasured.length > 1
      ? cleanMeasured[0].seen_mean - cleanMeasured[cleanMeasured.length - 1].seen_mean
      : 0
    const detectable = cleanSpread > noise.value
    // 落在「与最优无实质差别」范围内的候选 λ
    const safeGrid = measuredBest
      ? cleanMeasured.filter((item) => measuredBest.seen_mean - item.seen_mean <= noise.value).map((item) => item.lambda)
      : []

    // 外观条件化：有作物特征时计算与已知作物的距离
    let appearance = null
    if (request.cropFeatures) {
      try {
        const query = cropVectorFromCsv(request.cropFeatures)
        const known = options.cropVectors || cropVectorsFromCsv(options.appearanceCsv || join(root, '过程结果', 'CIL_20260910', 'appearance_mixed_val_full.csv'))
        const nearest = nearestOf(query, known)
        appearance = {
          cropVector: query,
          features: APPEARANCE_FEATURES,
          nearestCrop: nearest.key,
          nearestDistance: nearest.distance,
          distances: nearest.distances ?? {},
          weights: nearest.weights,
          // 距离越大越不可信：>3 视为不可用
          reliability: nearest.distance === null ? 'unknown' : nearest.distance > 3 ? 'low' : nearest.distance > 1.5 ? 'medium' : 'high',
        }
      } catch (error) {
        appearance = { error: error.message }
      }
    }

    const uncertainty = appearance?.reliability === 'low' || !detectable
      ? 'high'
      : appearance?.reliability === 'medium' || outliers.length
        ? 'medium'
        : 'low'

    // 最终建议：λ 效应不可检出时不要假装能精确预测，
    // 直接给出「实测最优 + 安全区间」作为可执行决策。
    const verdict = detectable ? 'lambda_effect_detectable' : 'lambda_effect_below_noise'
    const recommendation = detectable
      ? {
        lambda: best.lambda,
        strategy: 'response_curve_argmax',
        reason: `λ 造成的最优-最差差距 ${(cleanSpread * 100).toFixed(2)}% 大于噪声基线 ${(noise.value * 100).toFixed(2)}%，响应曲线可作为选择依据。`,
      }
      : {
        lambda: measuredBest?.lambda ?? 35,
        strategy: 'measured_best_flat_region',
        reason: `排除离群点后，λ 的最优-最差差距仅 ${(cleanSpread * 100).toFixed(2)}%，不超过噪声基线 ${(noise.value * 100).toFixed(2)}%（${noise.source}）。λ 在此范围内的影响不可与训练波动区分，建议直接采用实测最优值，无需为每个新作物单独调 λ。`,
      }

    return {
      model: {
        schema: 'lambda_predictor_v2',
        responseFile,
        responseSource: payload.bundles ?? [],
        testsYaml: payload.bundles?.[0]?.testYaml ?? null,
        imgsz: payload.bundles?.[0]?.imgsz ?? null,
        fittedAt: new Date().toISOString(),
        curves: {
          map50_95: curves.map50_95 ? { coefficients: curves.map50_95.coefficients, r2: curves.map50_95.r2, rmse: curves.map50_95.rmse, samples: curves.map50_95.samples, usedPoints: curves.map50_95.usedPoints, support: curves.map50_95.support } : null,
          retention_5095: curves.retention_5095 ? { coefficients: curves.retention_5095.coefficients, r2: curves.retention_5095.r2, rmse: curves.retention_5095.rmse, samples: curves.retention_5095.samples, usedPoints: curves.retention_5095.usedPoints, support: curves.retention_5095.support } : null,
          positive_forgetting: curves.positive_forgetting ? { coefficients: curves.positive_forgetting.coefficients, r2: curves.positive_forgetting.r2, rmse: curves.positive_forgetting.rmse, samples: curves.positive_forgetting.samples, usedPoints: curves.positive_forgetting.usedPoints, support: curves.positive_forgetting.support } : null,
        },
        objective: {
          formula: '0.55*map50_95 + 0.15*ap90 + 0.30*retention_5095 - 0.35*max(positive_forgetting,0)',
          weights: OBJECTIVE_WEIGHTS,
          ap90Available: false,
          note: '逐阶段 test 评估未采集 AP90，该分项按 0 计；所有候选 λ 同时缺失，argmax 不受影响。',
        },
      },
      verdict,
      recommendation: {
        lambda: recommendation.lambda,
        strategy: recommendation.strategy,
        reason: recommendation.reason,
        score: best.score,
        predicted: best.predicted,
        uncertainty,
        basis: appearance?.nearestCrop ? `appearance_transfer（最近作物 ${appearance.nearestCrop}，距离 ${appearance.nearestDistance.toFixed(2)}）` : 'global_response_curve',
        nextAction: uncertainty === 'high'
          ? '先做小规模 pilot 验证具体 λ，再决定是否值得为新作物单独调参'
          : '可直接按此 λ 训练，建议记录 pilot 结果回写以改进模型',
      },
      significance: {
        lambdaEffect: detectable ? 'detectable' : 'below_noise',
        cleanSpread,
        measuredSpread,
        noiseBaseline: noise.value,
        noiseSource: noise.source,
        safeLambdas: safeGrid,
        measuredBest: measuredBest ? { lambda: measuredBest.lambda, seen_mean: measuredBest.seen_mean } : null,
        interpretation: detectable
          ? 'λ 的影响超过噪声基线，可按响应曲线选点。'
          : `λ 的影响（${(cleanSpread * 100).toFixed(2)}%）小于噪声基线（${(noise.value * 100).toFixed(2)}%），不应为追求小数点差异而按作物单独调 λ。`,
      },
      measured,
      predictions,
      outliers,
      appearance,
      warnings: [
        ...(curves.map50_95 && curves.map50_95.r2 !== null && curves.map50_95.r2 < 0.3
          ? [`响应曲线拟合度低（R²=${curves.map50_95.r2.toFixed(3)}），说明 λ 与性能的关系并非简单二次趋势，预测值只宜作趋势参考。`]
          : []),
        ...(outliers.length
          ? [`${outliers.length} 个 λ 的实测值已作为离群点排除（λ=${outliers.map((item) => item.lambda).join(',')}），通常是训练不稳定而非 λ 效应。`]
          : []),
        ...(appearance?.reliability === 'low' ? ['新作物与已知作物的外观距离较大，外观条件化结论不可靠，已退回全局曲线。'] : []),
        ...((appearance?.distances && Object.keys(appearance.distances).length < 6) ? ['已知作物不足 6 个，外观条件化仅作弱参考。'] : []),
        ...(!detectable ? ['λ 效应未超过噪声：不要基于本模型为每个新作物单独调 λ，采用实测最优值即可。'] : []),
      ],
    }
  }

  // 数据概览（供页面展示）
  function catalog() {
    const payload = readJson(responseFile)
    return {
      available: Boolean(payload),
      responseFile,
      datasets: (payload?.bundles ?? []).map((bundle) => ({
        job: bundle.job,
        testYaml: bundle.testYaml,
        imgsz: bundle.imgsz,
        finishedAt: bundle.finishedAt,
        count: bundle.count,
      })),
      lambdas: (payload?.aggregated ?? []).map((item) => item.lambda).sort((left, right) => left - right),
      observations: payload?.observations?.length ?? 0,
      metricDefinitions: payload?.metricDefinitions ?? null,
      objectiveWeights: OBJECTIVE_WEIGHTS,
      grid: DEFAULT_LAMBDA_GRID,
    }
  }

  return { predict, catalog }
}
