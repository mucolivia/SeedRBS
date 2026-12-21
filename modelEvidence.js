import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { modelWeightsPath } from './modelPaths.js'

const base = '过程结果/CIL_20260910'

export function inspectReport(root, tag, filename = `${tag}_train_report.json`, variant = null) {
  const file = `${base}/${filename}`
  const absolute = resolve(root, file)
  if (!existsSync(absolute)) return { report: null, stages: [], note: '未找到该运行的训练报告' }
  try {
    const record = JSON.parse(readFileSync(absolute, 'utf8'))
    const run = variant ? record.variants?.[variant] ?? (record.variant === variant ? record : null) : record
    if (!run || (!variant && record.tag?.toLowerCase() !== tag.toLowerCase())) return { report: file, stages: [], note: '报告运行标识不一致' }
    const stages = Object.entries(run.stages ?? {}).map(([stage, result]) => {
      const candidate = result.checkpoint
      const path = typeof candidate === 'string' && isAbsolute(candidate) ? relative(root, candidate) : candidate
      const safe = typeof path === 'string' && path !== '' && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path)
      const resolved = safe ? modelWeightsPath(root, path) : null
      return { stage, status: result.status, returnCode: result.return_code, checkpoint: resolved ? path.split(sep).join('/') : null }
    })
    return { report: file, stages, lockedTestUsed: record.locked_test_used ?? null, note: stages.length > 0 && stages.every(({ status, returnCode, checkpoint }) => status === 'done' && returnCode === 0 && checkpoint) ? '报告阶段完成，权重文件存在；尚未加载模型或复算指标' : stages.some(({ status }) => status === 'skipped_existing') ? '存在跳过已有权重的阶段；文件存在不证明本次训练完成' : '部分阶段未完成或权重文件缺失' }
  } catch (error) { return { report: file, stages: [], note: `报告无法解析：${error.message}` } }
}

function filesOnly(root, paths) {
  return paths.map(({ seed, directory }) => ({ seed, report: null, stages: ['GL', 'FQ', 'HL', 'HG'].flatMap((stage) => {
    const checkpoint = `${directory}/${stage}/seed_${seed}/weights/best.pt`
    return modelWeightsPath(root, checkpoint) ? [{ stage, status: 'file only', returnCode: null, checkpoint }] : []
  }), note: '仅核对权重文件存在；无同一运行的阶段训练报告' }))
}

const archiveDirectories = {
  B1: 'SEQUENTIAL_FINETUNING', B2: 'CONV_ADAPTER_ONLY', B3: 'WHOLE_IMAGE_REPLAY_2TO1', B4: 'RANDOM_INSTANCE_REPLAY',
  B5: 'STRATIFIED_INSTANCE_REPLAY', B6: 'FOREGROUND_DISTILLATION', B7: 'SIMILARITY_DISTILLATION', B20: 'GAP_ADAPTIVE_DKD',
}
const headtrainDirectories = {
  B8: 'ORTHOGONAL_ABLATION', B12: 'SPPR', B13: 'FBCD', B17: 'UACD', B18: 'CLS_LOGIT_DISTILLATION', B19: 'PSEUDO_INSTANCE_REPLAY',
}

function runKeys(experiment) {
  const name = experiment.algorithm
  if (name === 'B3FAIR-disk') return ['pircarc_b3fair_disk_s202608281', 'pircarc_b3fair_disk_s202608282', 'pircarc_b3fair_disk_s202608283']
  if (/^PIR(15|20|25)$/.test(name)) return [null, 's202608282', 's202608283'].map((suffix) => `pircil_${name.toLowerCase()}_cil${suffix ? `_${suffix}` : ''}`)
  if (name.startsWith('D7A-train03-') || name.startsWith('D7A-train04-')) {
    const [, run, lambda] = /^D7A-(train03|train04)-l(\d+)$/.exec(name) ?? []
    return run ? [`d7a_${run}_${run === 'train03' ? 'fixed' : 'valpure'}_l${lambda}_e80`] : []
  }
  const simple = {
    'D2-B': ['D2_75_25', 'D2_train_report.json'], 'D2-C': ['D2_50_50', 'D2_train_report.json'], 'D2-D': ['D2_25_75', 'D2_train_report.json'],
    D3: ['d3'], 'D4-EIR': ['d4_eir'], 'D5-C': ['D5-C', 'D5_train_report_C.json'], 'D5-D': ['D5-D', 'D5_train_report_D.json'],
    'D6-D': ['d6d'], 'D8-LwS20': ['d8_lws20'], 'D10-Lite': ['d10'], 'unified-hl12-lr5': ['unified_hl12_1280_s281_lr5'],
  }
  return simple[name] ? [simple[name]] : []
}

export function inspectExperiment(root, experiment) {
  const { algorithm } = experiment
  let runs
  if (archiveDirectories[algorithm] || headtrainDirectories[algorithm]) {
    const directory = archiveDirectories[algorithm] ? `${base}/runs/${algorithm}/${archiveDirectories[algorithm]}` : `../runs/NC4_HEADTRAIN_40EP_SINGLE_SEED_20260908/${algorithm}/${headtrainDirectories[algorithm]}`
    runs = filesOnly(root, [{ seed: '202608281', directory }])
  } else if (algorithm === 'alpha-hl12') {
    runs = filesOnly(root, [281, 282, 283].map((seed) => ({ seed: `202608${seed}`, directory: `${base}/runs_d/alpha_whole_hl12_1280_s${seed}/ALPHA_WHOLE_HL12_1280_S${seed}` })))
  } else if (algorithm === 'D8-LwS20') {
    runs = [inspectReport(root, 'd8_lws20'), ...filesOnly(root, [281, 282, 283].map((seed) => ({ seed: `202608${seed}`, directory: `${base}/runs_d/d8_lws20/D8_LWS20` })))]
  } else {
    runs = runKeys(experiment).map((key) => Array.isArray(key) ? inspectReport(root, key[0], key[1], key.length > 1 ? key[0] : null) : inspectReport(root, key))
  }
  const expected = Object.keys(experiment.stages).flatMap((seed) => Object.keys(experiment.stages[seed]).map((stage) => `${seed}:${stage}`))
  const found = runs.flatMap((run) => run.stages.filter(({ checkpoint, status, returnCode }) => checkpoint && (status === 'file only' || status === 'done' && returnCode === 0 || status === 'skipped_existing')).flatMap(({ stage, checkpoint }) => {
    const match = checkpoint.match(/seed_20260828([1-5])/)
    return match ? [`s28${match[1]}:${stage}`] : []
  }))
  const covered = expected.filter((key) => found.includes(key)).length
  return { runs, expected: expected.length, covered, missing: expected.filter((key) => !found.includes(key)), status: !runs.length || !covered ? '资料待核' : covered === expected.length && runs.every((run) => run.report && run.note.startsWith('报告阶段完成')) ? '报告及权重已核' : '部分资料已核', trainable: false, note: '文件存在不代表模型可加载、NC4 类别头正确或指标已复算；实验记录不自动开放训练。' }
}

export function inspectCatalog(root, catalog) {
  return Object.fromEntries(catalog.map((experiment) => [experiment.algorithm, inspectExperiment(root, experiment)]))
}