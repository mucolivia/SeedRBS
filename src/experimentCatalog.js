import train03Metrics from './assets/train03_fixed_lambda_metrics.json' with { type: 'json' }
import train04Metrics from './assets/train04_valpure_lambda_metrics.json' with { type: 'json' }

const summary = '过程结果/过程结果算法精进/12_算法结果总表_各算法逐阶段逐seed_mAP与遗忘.md'
const early = '090819过程文件/D系列_CIL结果汇总_20260911.md'
const details = '过程结果/CIL_20260910/各阶段_mAP50-95_明细_20260912.md'
const bArchive = '过程结果/CIL_20260910/CIL_结果汇总.md'

export function encodeExperiment({ family, algorithm, nc, resolution, crops }) {
  return ['EXP1', family, encodeURIComponent(algorithm), `NC${nc}`, `R${resolution}`, crops.join('-')].join('|')
}

export function decodeExperiment(code) {
  const [version, family, algorithm, nc, resolution, crops, extra] = code.split('|')
  if (version !== 'EXP1' || !['B', 'D'].includes(family) || !algorithm || !/^NC\d+$/.test(nc) || !/^R\d+$/.test(resolution) || !/^[A-Z]+(?:-[A-Z]+)*$/.test(crops) || extra !== undefined) throw new Error('无效实验编码')
  return { family, algorithm: decodeURIComponent(algorithm), nc: Number(nc.slice(2)), resolution: Number(resolution.slice(1)), crops: crops.split('-') }
}

const common640 = { nc: 4, resolution: 640, crops: ['GL', 'FQ', 'HL', 'HG'] }
const common1280 = { ...common640, resolution: 1280 }
const training640 = { epochs: 40, batch: 2, lr0: 0.003, freeze: 10, cache: 'disk' }
const training1280 = { ...training640, imageSize: 1280 }
const seedOrder = ['s281', 's282', 's283']
const mv = 'mixed-val 99 · 已见类均值 · 非 test'

function record(family, algorithm, label, specification, options) {
  return { ...specification, family, algorithm, name: label, code: encodeExperiment({ family, algorithm, ...specification }), ...options }
}

function ricoForgetting(stages) {
  const finalStage = stages.find(({ stage }) => stage === 'HG')
  return ['GL', 'FQ', 'HL'].reduce((total, crop) => {
    const best = Math.max(...stages.map((stage) => stage[crop] ?? 0))
    return total + Math.max(0, best - finalStage[crop])
  }, 0) / 3
}

export const experiments = [
  record('B', 'B1', 'B1 · 顺序微调', common640, {
    method: '无回放顺序微调', source: summary, protocol: mv, seedCount: 1,
    stages: { s281: { GL: 0.3888, FQ: 0.2214, HL: 0.2814, HG: 0.2650 } }, forgetting: { s281: 0.1804 },
  }),
  record('B', 'B2', 'B2 · 逐域 Adapter', common640, {
    method: '逐域 Adapter，当前阶段路由近似', source: bArchive, protocol: 'mixed-val 99 · 当前阶段 Adapter 近似 · 非公平 CIL', seedCount: 1,
    stages: { s281: { GL: 0.3877, FQ: 0.2041, HL: 0.4436, HG: 0.2451 } }, warning: '含阶段 Adapter，非零 Adapter route-free CIL；只作历史对照。',
  }),
  record('B', 'B3FAIR-disk', 'B3FAIR · 整图回放', common640, {
    method: '真实整图回放 · cache=disk', source: summary, protocol: mv, training: training640, seedCount: 3,
    stages: { s281: { FQ: 0.7458, HL: 0.8035, HG: 0.8837 }, s282: { FQ: 0.6286, HL: 0.6893, HG: 0.8658 }, s283: { FQ: 0.7554, HL: 0.7406, HG: 0.8797 } },
    forgetting: { s281: -0.0440, s282: -0.1363, s283: -0.0974 },
    classForgetting: { s281: { GL: 0.0036, FQ: -0.0764, HL: -0.0591 }, s282: { GL: -0.0031, FQ: -0.3331, HL: -0.0728 }, s283: { GL: 0.0047, FQ: -0.2134, HL: -0.0837 } },
  }),
  ...[
    ['B4', '随机实例回放', [0.2412, 0.4745, 0.6267]],
    ['B5', '表型分层实例回放', [0.2899, 0.3894, 0.6424]],
    ['B6', '前景蒸馏', [0.2281, 0.4278, 0.5308]],
    ['B7', '相似度加权蒸馏', [0.2059, 0.3467, 0.5373]],
    ['B8', '正交约束消融', [0.3557, 0.4276, 0.6950]],
    ['B12', 'SPPR', [0.2764, 0.4330, 0.5624]],
    ['B13', 'FBCD 边界蒸馏', [0.2714, 0.3865, 0.5295]],
    ['B17', '不确定性对比蒸馏', [0.3425, 0.4662, 0.6626]],
    ['B18', 'CLS-Logit 蒸馏', [0.3052, 0.4957, 0.5609]],
    ['B19', '伪实例回放', [0.3521, 0.5854, 0.6172]],
    ['B20', 'Gap-Adaptive DKD', [0.3906, 0.5023, 0.6834]],
  ].map(([algorithm, method, values]) => record('B', algorithm, `${algorithm} · ${method}`, common640, {
    method, source: bArchive, protocol: 'mixed-val 99 · 当前阶段 Adapter 近似 · 非公平 CIL', seedCount: 1,
    stages: { s281: { FQ: values[0], HL: values[1], HG: values[2] } },
    warning: '旧 B 系列含阶段 Adapter，评估使用当前阶段 Adapter 近似，不能与严格零 Adapter 主表比较；部分蒸馏 Trainer 曾未生效。',
  })),
  ...[
    ['D2-B', '整图 75% + 实例 25%', [0.3729, 0.6154, 0.7335]],
    ['D2-C', '整图 50% + 实例 50%', [0.2732, 0.5928, 0.7287]],
    ['D2-D', '整图 25% + 实例 75%', [0.2126, 0.4600, 0.6363]],
    ['D3', '质量感知记忆回放', [0.4208, 0.6425, 0.8710]],
    ['D5-C', '原型 KL 蒸馏', [0.4125, 0.6761, 0.8576]],
    ['D5-D', '原型 KL + 边界加权', [0.4120, 0.6075, 0.8689]],
    ['D10-Lite', '质量记忆 + 边界蒸馏', [0.4041, 0.6167, 0.8652]],
  ].map(([algorithm, method, values]) => record('D', algorithm, `${algorithm} · ${method}`, common640, {
    method, source: early, protocol: mv, seedCount: 1, training: training640,
    stages: { s281: { FQ: values[0], HL: values[1], HG: values[2] } },
  })),
  ...[
    ['PIR15', 0.85, [[0.7799, 0.7535, 0.8786], [0.6614, 0.6548, 0.8656], [0.7581, 0.6720, 0.8831]], [-0.0877, -0.1613, -0.0981], [[-0.0030, -0.1304, -0.1295], [-0.0074, -0.3865, -0.0901], [-0.0040, -0.2135, -0.0767]]],
    ['PIR20', 0.80, [[0.7521, 0.7057, 0.8792], [0.6925, 0.6635, 0.8658], [0.7265, 0.6912, 0.8796]], [-0.1165, -0.1431, -0.1152], [[-0.0015, -0.2643, -0.0838], [-0.0036, -0.3396, -0.0861], [-0.0053, -0.2614, -0.0789]]],
    ['PIR25', 0.75, [[0.7572, 0.7485, 0.8822], [0.7159, 0.7320, 0.8607], [0.7552, 0.6665, 0.8843]], [-0.0977, -0.0880, -0.1111], [[0.0010, -0.1088, -0.1854], [-0.0032, -0.1964, -0.0644], [-0.0061, -0.2263, -0.1010]]],
  ].map(([algorithm, wholeRatio, stageRows, forgettingRows, classRows]) => record('D', algorithm, `${algorithm} · 紧凑实例回放`, common640, {
    method: `PIR 实例打包 · 整图占比 ${wholeRatio}`, source: summary, protocol: mv, seedCount: 3,
    training: { ...training640, wholeRatio },
    stages: Object.fromEntries(seedOrder.map((seed, index) => [seed, Object.fromEntries(['FQ', 'HL', 'HG'].map((stage, stageIndex) => [stage, stageRows[index][stageIndex]]))])),
    forgetting: Object.fromEntries(seedOrder.map((seed, index) => [seed, forgettingRows[index]])),
    classForgetting: Object.fromEntries(seedOrder.map((seed, index) => [seed, Object.fromEntries(['GL', 'FQ', 'HL'].map((stage, stageIndex) => [stage, classRows[index][stageIndex]]))])),
  })),
  record('D', 'D6-D', 'D6-D · 实例可靠性门控', common640, {
    method: '教师可靠性 + 水平翻转一致性', source: summary, protocol: mv, seedCount: 1, training: training640,
    stages: { s281: { FQ: 0.7299, HL: 0.7853, HG: 0.8848 } },
  }),
  record('D', 'D4-EIR', 'D4 · 遮挡感知实例回放', common640, {
    method: '可见 mask 监督 · 受控遮挡', source: summary, protocol: mv, seedCount: 1,
    stages: { s281: { FQ: 0.7029, HL: 0.7146, HG: 0.8684 } }, forgetting: { s281: -0.0817 },
  }),
  record('D', 'D8-LwS20', 'D8 · 风格增强 20%', common640, {
    method: '傅里叶历史风格增强 20%', source: summary, protocol: mv, seedCount: 3, training: training640,
    stages: { s281: { FQ: 0.72750, HL: 0.76846, HG: 0.88478 }, s282: { FQ: 0.60437, HL: 0.67469, HG: 0.86626 }, s283: { FQ: 0.69547, HL: 0.71304, HG: 0.88006 } },
    forgetting: { s281: -0.08050, s282: -0.15236, s283: -0.13336 },
  }),
  ...[
    ['train03', '固定预算回放 · val 含旧类', 'train03_fixed_lambda_metrics.json', train03Metrics],
    ['train04', '固定预算回放 · val 纯当前类', 'train04_valpure_lambda_metrics.json', train04Metrics],
  ].flatMap(([run, label, filename, metrics]) => metrics.map(({ lambda, stages }) => record('D', `D7A-${run}-l${lambda}`, `D7A · ${run} · λ=${lambda}`, common1280, {
    method: `实例区域知识蒸馏 · ${label}`,
    source: `new20261001/lambda/${filename}`,
    protocol: `增量评估 · 已见类 seen-mean · ${label} · best.pt 按当前类选点 · 非 TEST`,
    seedCount: 1,
    training: { epochs: 80, imageSize: 1280, batch: 4, lr0: 0.003, freeze: 'FQ/HL=10, HG=6', cache: 'ram', seed: 202608281, lambda },
    stages: { s281: Object.fromEntries(stages.map(({ stage, seen_mean }) => [stage, seen_mean])) },
    forgetting: { s281: ricoForgetting(stages) },
    evaluationNote: '单 seed 202608281；GL→FQ→HL→HG 各阶段只评已见类。表中为该阶段 seen-mean；遗忘为 HG 终态各历史类相对其阶段最高分的正向下降均值（RICO FM）。不与旧 mixed-val 99 或 TEST 拼接。',
  }))),
  record('D', 'alpha-hl12', 'D · 整图回放 HL 配额', common1280, {
    method: '整图回放 · HL 配额 15/15/18', source: summary, protocol: mv, seedCount: 3,
    training: { ...training1280, historyQuota: 'GL15/FQ15/HL18' },
    stages: { s281: { FQ: 0.87355, HL: 0.90149, HG: 0.95418 }, s282: { FQ: 0.81964, HL: 0.90433, HG: 0.93146 }, s283: { FQ: 0.86848, HL: 0.89683, HG: 0.93552 } },
    forgetting: { s281: -0.03290, s282: -0.01565, s283: -0.02279 },
  }),
  record('D', 'unified-hl12-lr5', 'D · 统一协议整图回放', common1280, {
    method: '统一 v1 · 整图回放 HL 权重 1.2', source: summary, protocol: 'TEST 已见类 · 55/105/155 · 已消费，不是盲测', seedCount: 1,
    training: { epochs: 40, batch: 2, imageSize: 1280, lr0: 0.005, freeze: 10, cache: 'disk', currentPerEpoch: 40, replayPerEpoch: 20 },
    stages: { s281: { FQ: 0.91201, HL: 0.85947, HG: 0.85323 } }, forgetting: { s281: 0.07293 },
  }),
]

export function stageMeans(experiment) {
  return Object.fromEntries(['GL', 'FQ', 'HL', 'HG'].map((stage) => {
    const values = Object.values(experiment.stages).map((row) => row[stage]).filter((value) => value !== undefined)
    return [stage, values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null]
  }))
}

export function forgettingMean(experiment) {
  const values = Object.values(experiment.forgetting ?? {})
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null
}