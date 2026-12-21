import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vite'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { createSet, inside, listSets } from './datasetSets.js'
import { launchLabelme, launchPredictionLabelme } from './labelmeLauncher.js'
import { createGlMeasurement } from './glMeasurement.js'
import { createTrainingRunner } from './trainingRunner.js'
import { experiments } from './src/experimentCatalog.js'
import { inspectCatalog } from './modelEvidence.js'
import { createPredictionRunner } from './predictionRunner.js'
import { finalStagesOnly, paperModelCatalog } from './paperModels.js'
import { createDatasetWorkspace } from './datasetWorkspace.js'
import { datasetRootOf, hasDatasetManifest, isValidDatasetId, listTrees, readTreeRecords, resolveTreeImage } from './datasetTree.js'
import { describeRun, listRuns } from './runStore.js'
import { archiveToLibrary, libraryEntries, listProcess, summarize as summarizeLibrary, usableModelEntry } from './modelLibrary.js'
import { buildDataset, scanLabeled, sourceClassNames, sourceRootOf } from './datasetBuilder.js'
import { archiveFolder, auditFolder, listSamples } from './labeledArchive.js'
import { convertFolder } from './annotationConverter.js'
import { openImageStream, spotCheckFolder } from './labelSpotCheck.js'
import { createTestEvalRunner } from './testEvalRunner.js'
import { createModelTestRunner } from './modelTestRunner.js'
import { createReproRunner } from './reproRunner.js'
import { createLambdaPredictor } from './lambdaPredictor.js'
import { createGwasPipeline, validateInputs } from './gwasPipeline.js'
import { createHarnessBridge, harnessApi } from './harnessBridge.js'
import { createSeedShelfBridge, createPushJobRunner, planUpload } from './seedshelfBridge.js'
import { pickFileWithDialog, pickFolderWithDialog } from './folderPicker.js'
import { listSnapshots } from './datasetSnapshots.js'
import { inspectEnvironment, loadConfig, PROJECT_ROOT, writeConfigFile } from './serverConfig.js'
import { datasetsRootOf, gwasCsvRootOf, gwasInputsRootOf, gwasRootOf, gwasRunRootOf, gwasVcfRootOf, labeledRootOf } from './dataLayout.js'
// test 相关接口暂时下线，见 src/featureFlags.js 与 TEST_INTERFACES_已下线_20261202.md
import { FEATURES } from './src/featureFlags.js'

// 机器相关路径（数据目录 / Python 解释器）全部来自 config.json，见 serverConfig.js。
// 环境变量依旧优先，所以原来用 SEEDS_WORKSPACE_ROOT 等变量启动的方式不受影响。
const runtimeConfig = loadConfig()
const workspaceRoot = runtimeConfig.workspaceRoot
// 旧协议（dataset_manifest.json）与 datasets/default/ 已随布局迁移下线：
// 两者都是 `data/datasets/` 之前的历史产物，路径已不存在，留着只会抛 500。
const generatedRoot = resolve(workspaceRoot, 'generated_datasets')
const datasetWorkspace = createDatasetWorkspace(workspaceRoot)
datasetWorkspace.initialize()
const glMeasurement = createGlMeasurement(workspaceRoot, { python: runtimeConfig.python.measure })
const gwasPipeline = createGwasPipeline(workspaceRoot, { python: runtimeConfig.python.gwas })
const evidence = inspectCatalog(workspaceRoot, experiments)
// 模型库 = 论文当前实际使用的权重（见 paperModels.js 与
// final/方法与实验结果/论文算法PT文件路径汇总.md）。
// B/D 系列已删除，原先扫描 data/model 的清单逻辑一并下线；模型库改为按
// A1—A4 / BASE / A0 / GL 五档 / EverSeedNet / 表型源模型 / 辅助权重 分组组织。
function checkpointCatalog(root) {
  // 模型库只列「训练到底」的权重：累计阶梯臂（A1—A4）每臂只留一个。
  // s01—s17 是同一次训练里的中间检查点，选模型时属于噪音；
  // 逐阶段数值到 final/模型工作台5095汇总_20261113.md 查。
  //
  // 后面追加「本地训练归档」：训练页把过程目录（data/model/process）里的阶段归档进
  // 模型库（data/model/library）之后，它必须出现在左侧模型库并且能选作下一轮的起始权重
  // —— 否则训练链到一轮就断了。归档条目自带 isLibraryEntry，进库后落在「完整模型」文件夹。
  //
  // 最后过一道 `usableModelEntry`：nc 读不到、或者多类条目说不出「见过哪些类」的，
  // 一律不进库。它们只会在页面上写成「NC 不适用 / 已见 0/19 类」这种自相矛盾的条目，
  // 选了也判定不了它的能力。判据本身在 modelLibrary.js 里有逐条说明。
  return [...finalStagesOnly(paperModelCatalog(root)), ...libraryEntries(root)].filter(usableModelEntry)
}

const checkpoints = () => checkpointCatalog(workspaceRoot)
// 传函数而不是数组：归档进模型库后，不用重启服务就能拿来当起始权重。
const trainingRunner = createTrainingRunner(workspaceRoot, { checkpoints, python: runtimeConfig.python.train })
// 预测页也用同一份清单（传函数：归档完成后不用重启就能选新权重）
const predictionCatalog = checkpoints
const predictionRunner = createPredictionRunner(workspaceRoot, predictionCatalog, evidence, { python: runtimeConfig.python.predict })
// ── test 接口：2026-12-02 起暂时下线 ──
// 见 src/featureFlags.js 与 TEST_INTERFACES_已下线_20261202.md。
// 关闭时既**不创建 runner**（省掉启动时的扫盘），也**不挂路由**（请求直接 404）；
// 训练完全不读 test，所以训练页与产物不受影响。
const testEvalRunner = FEATURES.testEval ? createTestEvalRunner(workspaceRoot, { python: runtimeConfig.python.test }) : null
// 「模型测试」：模型库里某一个权重 × 一个登记过的 test 集。
// ultralytics 源码路径优先读环境变量，因为打包分发的机器未必把源码放在同一位置。
const modelTestRunner = FEATURES.modelTest ? createModelTestRunner(workspaceRoot, {
  python: runtimeConfig.python.test,
  ultralyticsPath: process.env.YOLO_ULTRALYTICS_PATH || '',
  // 与训练页、预测页同一份模型清单：左边选中的 paper 阶段/过程 run 也要能直接测。
  checkpoints,
}) : null
const reproRunner = createReproRunner(workspaceRoot, { python: runtimeConfig.python.train })
const lambdaPredictor = createLambdaPredictor(workspaceRoot)

function localOrigin(request) {
  try {
    const host = request.headers.host
    if (!host || !/^(localhost|127\.0\.0\.1|\[::1\]):\d+$/.test(host)
      || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress)) return false
    if (request.method === 'GET' && request.headers['sec-fetch-site'] === 'same-origin') return true
    const origin = new URL(request.headers.origin)
    return ['http:', 'https:'].includes(origin.protocol) && origin.host === host
  } catch { return false }
}

function glMeasurementApi(server) {
  server.middlewares.use('/api/gl-measurement', async (request, response) => {
    if (!localOrigin(request)) { response.writeHead(403).end('仅允许本机同源测量'); return }
    const url = new URL(request.url, 'http://localhost')
    try {
      if (request.method === 'GET' && url.pathname === '/') { sendJson(response, glMeasurement.current()); return }
      if (request.method === 'POST' && url.pathname === '/') {
        let body = ''
        for await (const chunk of request) {
          body += chunk
          if (body.length > 4096) throw new Error('请求过大')
        }
        const { source } = JSON.parse(body)
        sendJson(response, glMeasurement.launch(source))
        return
      }
      const match = /^\/(gl-\d{13}-\d+)\/features\.csv$/.exec(url.pathname)
      if (request.method === 'GET' && match && glMeasurement.current()?.id === match[1] && glMeasurement.current()?.state === 'done') {
        const file = resolve(glMeasurement.outputRoot, match[1], 'features.csv')
        response.setHeader('Content-Type', 'text/csv; charset=utf-8')
        response.setHeader('Content-Disposition', `attachment; filename="${match[1]}.csv"`)
        response.end(readFileSync(file))
        return
      }
      response.writeHead(404).end()
    } catch (error) { response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end(error.message) }
  })
}

function testEvalApi(server) {
  // 逐阶段 test 评估：GET 返回可选 test 集与实验组；POST 启动评估；/result 读结果。
  server.middlewares.use('/api/test-eval', async (request, response) => {
    if (!localOrigin(request)) { response.writeHead(403).end('仅允许本机同源运行 test 评估'); return }
    const url = new URL(request.url, 'http://localhost')
    try {
      if (request.method === 'GET') {
        const path = url.pathname.replace(/^\/+/, '')
        if (path.startsWith('result/')) { sendJson(response, testEvalRunner.result(decodeURIComponent(path.slice('result/'.length)))); return }
        if (path === 'history') { sendJson(response, testEvalRunner.history()); return }
        if (path !== '') { response.writeHead(404).end(); return }
        sendJson(response, { ...testEvalRunner.catalog(), job: testEvalRunner.current() })
        return
      }
      if (request.method !== 'POST') { response.writeHead(405).end(); return }
      if (url.pathname.replace(/^\/+/, '') !== '') { response.writeHead(404).end(); return }
      let body = ''
      for await (const chunk of request) {
        body += chunk
        if (body.length > 8192) throw new Error('请求过大')
      }
      sendJson(response, testEvalRunner.launch(JSON.parse(body)))
    } catch (error) { response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end(error.message) }
  })
}

function modelTestApi(server) {
  // 「模型测试」—— 模型库里某一个权重 × 一个登记过的 test 集，评一次。
  //
  //   GET  /api/model-test          可选 test 集清单 + python/脚本状态 + 当前任务
  //   POST /api/model-test/plan     只核对、不跑：返回 blockers / warnings / harnessBrief
  //   POST /api/model-test/run      真正启动 python 评估
  //
  // 为什么先有 plan：模型类别表不覆盖测试集类别时，mAP 必然为 0。
  // 那属于「指标没定义」，不是「模型差」，必须在启动前说清楚，而不是跑完给个 0.0000。
  server.middlewares.use('/api/model-test', async (request, response) => {
    if (!localOrigin(request)) { response.writeHead(403).end('仅允许本机同源运行模型测试'); return }
    const url = new URL(request.url, 'http://localhost')
    const path = url.pathname.replace(/^\/+/, '')
    // 这里的失败要让页面能直接显示 blockers，所以统一回 JSON（其它路由回纯文本即可）
    const fail = (status, error) => {
      sendJson(response, { error: error.message ?? String(error), blockers: error.blockers ?? [] }, status)
    }
    try {
      if (request.method === 'GET') {
        if (path !== '') { response.writeHead(404).end(); return }
        sendJson(response, modelTestRunner.catalog())
        return
      }
      if (request.method !== 'POST') { response.writeHead(405).end(); return }
      if (path !== 'plan' && path !== 'run') { response.writeHead(404).end(); return }
      let body = ''
      for await (const chunk of request) {
        body += chunk
        if (body.length > 16384) throw new Error('请求过大')
      }
      const payload = body.trim() ? JSON.parse(body) : {}
      if (path === 'plan') { sendJson(response, modelTestRunner.plan(payload)); return }
      sendJson(response, modelTestRunner.launch(payload))
    } catch (error) {
      fail(error.statusCode ?? 400, error)
    }
  })
}

function reproApi(server) {
  // 实验复现重跑：GET 返回全部实验组的复现体检；POST 启动重跑。
  server.middlewares.use('/api/repro', async (request, response) => {
    if (!localOrigin(request)) { response.writeHead(403).end('仅允许本机同源运行复现重跑'); return }
    const url = new URL(request.url, 'http://localhost')
    try {
      const path = url.pathname.replace(/^\/+/, '')
      if (request.method === 'GET') {
        if (path === 'plan') {
          const key = url.searchParams.get('key')
          if (!key) throw new Error('缺少实验组标识')
          sendJson(response, reproRunner.plan(key))
          return
        }
        if (path !== '') { response.writeHead(404).end(); return }
        sendJson(response, reproRunner.catalog())
        return
      }
      if (request.method !== 'POST') { response.writeHead(405).end(); return }
      if (path !== '') { response.writeHead(404).end(); return }
      let body = ''
      for await (const chunk of request) {
        body += chunk
        if (body.length > 65536) throw new Error('请求过大')
      }
      sendJson(response, reproRunner.launch(JSON.parse(body)))
    } catch (error) { response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end(error.message) }
  })
}

function annotationConvertApi(server) {
  // 标注格式互转：同一文件夹内 JSON（LabelMe）↔ TXT（YOLO），不移动、不删除源文件。
  server.middlewares.use('/api/annotation-convert', async (request, response) => {
    if (!localOrigin(request)) { response.writeHead(403).end('仅允许本机同源转换标注'); return }
    if (request.method !== 'POST') { response.writeHead(405).end(); return }
    try {
      let body = ''
      for await (const chunk of request) {
        body += chunk
        if (body.length > 16384) throw new Error('请求过大')
      }
      sendJson(response, convertFolder(workspaceRoot, JSON.parse(body || '{}')))
    } catch (error) { response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end(error.message) }
  })
}

function labelSpotCheckApi(server) {
  // 抽检：转换完 / 归档前随机抽几张，把标注叠在图上让用户肉眼确认。
  //
  //   POST /api/labeled-spotcheck        返回抽样结果（多边形已归一化）
  //   GET  /api/labeled-spotcheck-image  按令牌取图
  //
  // 取图走令牌而不是路径参数：抽检目录可以是工作区外任意盘，
  // 若允许 `<img src=?path=D:/任意文件>` 就等于开了任意文件读取。
  // 令牌由抽检时登记，只覆盖本次抽到的几张图。
  server.middlewares.use('/api/labeled-spotcheck', async (request, response) => {
    if (!localOrigin(request)) { response.writeHead(403).end('仅允许本机同源抽检标注'); return }
    if (request.method !== 'POST') { response.writeHead(405).end(); return }
    try {
      let body = ''
      for await (const chunk of request) {
        body += chunk
        if (body.length > 16384) throw new Error('请求过大')
      }
      sendJson(response, spotCheckFolder(workspaceRoot, JSON.parse(body || '{}')))
    } catch (error) { response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end(error.message) }
  })

  server.middlewares.use('/api/labeled-spotcheck-image', (request, response) => {
    if (!localOrigin(request)) { response.writeHead(403).end('仅允许本机同源取图'); return }
    if (request.method !== 'GET') { response.writeHead(405).end(); return }
    try {
      const token = new URL(request.url, 'http://localhost').searchParams.get('token')
      const opened = openImageStream(token)
      if (!opened) { response.writeHead(404).end(); return }
      response.setHeader('Content-Type', opened.contentType)
      response.setHeader('Content-Length', opened.size)
      // 抽检图只服务于当前会话，不让浏览器长期缓存（否则换了批次还看旧图）
      response.setHeader('Cache-Control', 'no-store')
      opened.stream.on('error', () => { try { response.destroy() } catch { /* 已经断了 */ } })
      opened.stream.pipe(response)
    } catch { response.writeHead(404).end() }
  })
}

function labeledArchiveApi(server) {
  // 「样本」（data/labeled_dataset）的读与归档：
  //   GET  /api/labeled-samples            轻量清单，供轻标注页读默认类别
  //   POST /api/labeled-archive/audit      只审不写，返回逐项结论
  //   POST /api/labeled-archive/apply      审计通过才写（内部会再审一遍）
  //
  // 审计与写入分开是刻意的：界面必须先看到 ok=true 才让点归档，
  // 一次误点不能把格式不对的数据写进样本（那会让制作数据集页很晚才报错）。
  const readBody = async (request) => {
    let body = ''
    for await (const chunk of request) {
      body += chunk
      if (body.length > 32768) throw new Error('请求过大')
    }
    return JSON.parse(body || '{}')
  }

  server.middlewares.use('/api/labeled-samples', (request, response) => {
    if (!localOrigin(request)) { response.writeHead(403).end('仅允许本机同源读取样本'); return }
    if (request.method !== 'GET') { response.writeHead(405).end(); return }
    try { sendJson(response, listSamples(workspaceRoot)) }
    catch (error) { response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }).end(error.message) }
  })

  server.middlewares.use('/api/labeled-archive', async (request, response) => {
    if (!localOrigin(request)) { response.writeHead(403).end('仅允许本机同源归档样本'); return }
    if (request.method !== 'POST') { response.writeHead(405).end(); return }
    const route = new URL(request.url, 'http://localhost').pathname.replace(/^\/+/, '')
    try {
      const payload = await readBody(request)
      if (route === 'audit') { sendJson(response, auditFolder(workspaceRoot, payload.path, { crop: payload.crop })); return }
      if (route === 'apply') { sendJson(response, archiveFolder(workspaceRoot, payload)); return }
      response.writeHead(404).end()
    } catch (error) {
      // 审计失败时把 report 一并带回去：界面要能把 blockers 逐条列出来
      const detail = error.report ? { error: error.message, report: error.report } : { error: error.message }
      response.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(detail))
    }
  })
}

function annotationFoldersApi(server) {
  // 标注转换的文件夹选择器：列出一个工作区目录下的子文件夹，并带图片 / JSON / TXT 计数。
  // 只读，不写任何东西。默认从 data/labeled_dataset 起步，可逐级进入或回退。
  const IMAGE = /\.(jpg|jpeg|png|webp)$/i
  const countOf = (folder) => {
    const counts = { images: 0, json: 0, txt: 0 }
    try {
      for (const item of readdirSync(folder, { withFileTypes: true })) {
        if (!item.isFile()) continue
        if (IMAGE.test(item.name)) counts.images += 1
        else if (/\.json$/i.test(item.name)) counts.json += 1
        else if (/\.txt$/i.test(item.name)) counts.txt += 1
      }
    } catch { /* 读不到就当空目录 */ }
    return counts
  }

  server.middlewares.use('/api/annotation-folders', (request, response) => {
    if (!localOrigin(request)) { response.writeHead(403).end('仅允许本机同源浏览目录'); return }
    if (request.method !== 'GET') { response.writeHead(405).end(); return }
    try {
      const requested = new URL(request.url, 'http://localhost').searchParams.get('path')
      const input = typeof requested === 'string' && requested.trim() ? requested.trim().replace(/\\/g, '/') : 'data/labeled_dataset'
      // 可以浏览任意目录（含盘符）：后处理页的「转换 / 归档」源目录本来就不限于工作区。
      // 以前这里一律拒绝工作区外路径，结果是「选择器列得出来、一提交就报目录必须在工作区内」。
      // 绝对路径原样用；相对路径相对工作区解析（原有行为不变）。
      const looksAbsolute = /^[A-Za-z]:[\\/]/.test(input) || input.startsWith('/')
      const target = looksAbsolute ? resolve(input) : resolve(workspaceRoot, input)
      if (!existsSync(target) || !statSync(target).isDirectory()) throw new Error(`目录不存在：${input}`)
      // 路径的表示方式统一走一个函数：工作区内回相对路径（原有语义），
      // 工作区外回绝对路径 —— 否则外部目录会变成 `..\..\x` 这种既看不懂也不好复制的形式。
      const displayPath = (absolute) => {
        const rel = relative(workspaceRoot, absolute).split(sep).join('/')
        if (!rel.startsWith('..') && !/^[A-Za-z]:/.test(rel)) return rel || '.'
        return absolute.replaceAll('\\', '/')
      }
      const current = displayPath(target)
      // 上一级：绝对路径取 dirname，相对路径取上一段（'.' 时没有上一级）
      const parentOf = (value) => {
        if (/^[A-Za-z]:\//.test(value)) {
          const up = dirname(value).replaceAll('\\', '/')
          return up === value ? null : up
        }
        if (value === '.') return null
        return value.includes('/') ? value.slice(0, value.lastIndexOf('/')) : '.'
      }
      const folders = readdirSync(target, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules')
        .map((entry) => {
          const folderPath = resolve(target, entry.name)
          return { name: entry.name, path: displayPath(folderPath), ...countOf(folderPath) }
        })
        .sort((left, right) => left.name.localeCompare(right.name, 'zh-CN', { numeric: true }))
      sendJson(response, {
        path: current,
        parent: parentOf(current),
        self: countOf(target),
        folders,
      })
    } catch (error) { response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end(error.message) }
  })
}

function annotationLibraryApi(server) {
  // 标定页左侧的历史标注库：只读浏览磁盘上「图片 + 同名标注」的配对。
  //
  // 两处来源，都是**实时读盘**，不复制第二份（复制出来的副本一定会有一次忘了同步）：
  //   ① data/labeled_dataset/<作物>/<文件名>.jpg        —— 平铺库，标注转换的默认起点；
  //   ② data/datasets/<id>/<作物>/images/<train|val>/<名>.jpg —— 归档全图池，只读。
  // 归档那份必须自带清单（`dataset.json` 或 `protocol.json`）才认 —— 用
  // `hasDatasetManifest`，与 datasetTree.datasetPathOf 是**同一道**门槛。
  // 以前这里只认 `dataset.json`，于是 19 类数据集（清单叫 `protocol.json`）
  // 不会出现在历史标注库 —— 同一个概念写了两套判定，必然漏。
  // 否则 data/datasets/ 下任何手工建的目录都会被列成一个作物。
  // 同一作物两处都有时以平铺库为准：那份是标注写回的地方，归档那份只是归档。
  const IMAGE = /\.(jpg|jpeg|png|webp)$/i
  const ANNOTATION = /\.(json|txt)$/i
  // 采集侧的批次占位名：Package1_Corn / Package2_3 / Package2_hs …
  // 这些**不是作物身份**，只是批次编号。采集方后来给出真实名（玉米、豇豆、苦瓜…），
  // 样本库里已经有对应的正名分组，再按占位名单独列一遍，会让人以为多出了几类。
  // 只在「样本」页的列表里跳过；数据仍在 datasets/<集>/<占位名>/ 内，
  // 30 类数据集需要它保持独立输出头，所以不动文件（详见 模型库_样本库_数据集库 文档 2.3 节）。
  const PLACEHOLDER_CROP = /^Package\d+_/i
  const libraryRoot = () => labeledRootOf(workspaceRoot)
  const archiveRoot = () => datasetsRootOf(workspaceRoot)
  const stemsOf = (names, pattern) => new Set(names.filter((name) => pattern.test(name)).map((name) => name.replace(/\.[^.]+$/, '')))
  const byName = (left, right) => left.localeCompare(right, 'zh-CN', { numeric: true })

  // ① 平铺库
  function labeledGroups() {
    const base = libraryRoot()
    const groups = []
    if (!existsSync(base)) return groups
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const folder = resolve(base, entry.name)
      const names = readdirSync(folder, { withFileTypes: true }).filter((item) => item.isFile()).map((item) => item.name)
      const annotations = stemsOf(names, ANNOTATION)
      const images = names
        .filter((name) => IMAGE.test(name))
        .sort(byName)
        .map((name) => ({
          name,
          annotated: annotations.has(name.replace(/\.[^.]+$/, '')),
          src: `/api/labeled-library-image/${encodeURIComponent(entry.name)}/${encodeURIComponent(name)}`,
        }))
      if (!images.length) continue
      groups.push({ crop: entry.name, source: 'labeled', total: images.length, annotated: images.filter((image) => image.annotated).length, images })
    }
    return groups
  }

  // ② 归档全图池：<作物>/images/<train|val>/xxx.jpg 配 <作物>/labels/<train|val>/xxx.txt
  function archiveGroups(skip) {
    const root = archiveRoot()
    const groups = []
    if (!existsSync(root)) return groups
    for (const dataset of readdirSync(root, { withFileTypes: true })) {
      if (!dataset.isDirectory() || !hasDatasetManifest(join(root, dataset.name))) continue
      const base = resolve(root, dataset.name)
      for (const entry of readdirSync(base, { withFileTypes: true })) {
        if (!entry.isDirectory() || skip.has(entry.name)) continue
        // 占位名（Package1_Corn / Package2_3 …）是批次编号而不是作物身份，
        // 正名分组已经在样本库里，这里不再单列一遍（理由见 PLACEHOLDER_CROP 处注释）。
        if (PLACEHOLDER_CROP.test(entry.name)) continue
        const imagesRoot = resolve(base, entry.name, 'images')
        if (!existsSync(imagesRoot)) continue
        const images = []
        for (const split of readdirSync(imagesRoot, { withFileTypes: true })) {
          if (!split.isDirectory()) continue
          let annotations = new Set()
          try {
            annotations = stemsOf(readdirSync(resolve(base, entry.name, 'labels', split.name), { withFileTypes: true }).filter((item) => item.isFile()).map((item) => item.name), /\.txt$/i)
          } catch { /* 没有标签目录 = 全未标注，不假造 */ }
          for (const file of readdirSync(resolve(imagesRoot, split.name), { withFileTypes: true })) {
            if (!file.isFile() || !IMAGE.test(file.name)) continue
            images.push({
              // 名字带 split 前缀：同一作物 train/val 里可能有同名文件
              name: `${split.name}/${file.name}`,
              annotated: annotations.has(file.name.replace(/\.[^.]+$/, '')),
              // URL 多一段数据集名：datasets/<数据集>/<作物>/images/<split>/<文件名>
              src: `/api/labeled-library-image/${encodeURIComponent(dataset.name)}/${encodeURIComponent(entry.name)}/${encodeURIComponent(split.name)}/${encodeURIComponent(file.name)}`,
            })
          }
        }
        if (!images.length) continue
        images.sort((left, right) => byName(left.name, right.name))
        groups.push({ crop: entry.name, source: 'archive', dataset: dataset.name, total: images.length, annotated: images.filter((image) => image.annotated).length, images })
      }
    }
    return groups
  }

  server.middlewares.use('/api/labeled-library', async (request, response) => {
    if (!localOrigin(request)) { response.writeHead(403).end('仅允许本机同源访问标注库'); return }
    if (request.method !== 'GET') { response.writeHead(405).end(); return }
    try {
      const labeled = labeledGroups()
      const crops = [...labeled, ...archiveGroups(new Set(labeled.map((group) => group.crop)))]
      // 按内置作物顺序排，未知作物排后面。
      const order = ['GL', 'FQ', 'HL', 'HG']
      crops.sort((left, right) => {
        const a = order.indexOf(left.crop)
        const b = order.indexOf(right.crop)
        return (a < 0 ? 99 : a) - (b < 0 ? 99 : b) || byName(left.crop, right.crop)
      })
      sendJson(response, {
        directory: 'data/labeled_dataset',
        archive: 'data/datasets',
        crops,
        total: crops.reduce((sum, group) => sum + group.total, 0),
      })
    } catch (error) { response.writeHead(500).end(`读取标注库失败：${error.message}`) }
  })

  server.middlewares.use('/api/labeled-library-image', (request, response) => {
    if (request.method !== 'GET') { response.writeHead(405).end(); return }
    try {
      const parts = decodeURIComponent(request.url.split('?')[0]).split('/').filter(Boolean)
      if (!parts.length || parts.some((part) => part.includes('..'))) { response.writeHead(400).end(); return }
      // 两种 URL 形状：
      //   <作物>/<文件名>                             → data/labeled_dataset/<作物>/<文件名>
      //   <数据集>/<作物>/<split>/<文件名>              → datasets/<数据集>/<作物>/images/<split>/<文件名>
      let file = null
      let base = null
      if (parts.length === 2 && IMAGE.test(parts[1])) {
        base = libraryRoot()
        file = resolve(base, parts[0], parts[1])
      } else if (parts.length === 4 && IMAGE.test(parts[3])) {
        base = resolve(archiveRoot(), parts[0])
        file = resolve(base, parts[1], 'images', parts[2], parts[3])
      }
      if (!file || !inside(base, file) || !existsSync(file)) { response.writeHead(404).end(); return }
      response.setHeader('Content-Type', /\.png$/i.test(file) ? 'image/png' : /\.webp$/i.test(file) ? 'image/webp' : 'image/jpeg')
      response.end(readFileSync(file))
    } catch { response.writeHead(404).end() }
  })
}

function lambdaPredictApi(server) {
  // λ 预测模型：GET 返回数据概览；POST 传入新作物特征 CSV 路径返回推荐 λ。
  server.middlewares.use('/api/lambda-predict', async (request, response) => {
    if (!localOrigin(request)) { response.writeHead(403).end('仅允许本机同源运行 λ 预测'); return }
    if (request.url?.split('?')[0] !== '/') { response.writeHead(404).end(); return }
    try {
      if (request.method === 'GET') { sendJson(response, lambdaPredictor.catalog()); return }
      if (request.method !== 'POST') { response.writeHead(405).end(); return }
      let body = ''
      for await (const chunk of request) {
        body += chunk
        if (body.length > 8192) throw new Error('请求过大')
      }
      const payload = JSON.parse(body || '{}')
      // cropFeatures 为工作区相对路径时转绝对路径
      const options = {}
      if (typeof payload.cropFeatures === 'string' && payload.cropFeatures.trim()) {
        options.cropFeatures = resolve(workspaceRoot, payload.cropFeatures.trim())
      }
      if (Array.isArray(payload.grid) && payload.grid.length) options.grid = payload.grid
      sendJson(response, lambdaPredictor.predict(options))
    } catch (error) { response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end(error.message) }
  })
}

// `status` 必须真的写进响应：以前只收两个参数，调用处传的 400/404/405 被**静默丢掉**，
// 于是所有错误都以 HTTP 200 + {error} 返回。前端只看 response.ok，
// 结果「未登录 / 未知接口」这类错误被当成正常数据 —— 列表一片空白却没有任何提示，
// 排查时只会看到「点了没反应」。现在按调用方给的状态码返回，前端能正常抛错。
function sendJson(response, value, status = 200) {
  response.setHeader('Content-Type', 'application/json; charset=utf-8')
  if (response.statusCode === 200 && status !== 200) response.statusCode = status
  response.end(JSON.stringify(value))
}

function gwasApi(server) {
  // GWAS：用户在页面上选 VCF + 表型表，这里负责校验、跑流水线、回报进度。
  //
  // 输入目录约定（两类各一个固定文件夹，页面默认就读这两处）：
  //   data/GWAS/VCF/   基因型
  //   data/GWAS/CSV/   表型表
  // 旧的 inputs/ 与历史批次目录也都在 data/GWAS/ 下，所以浏览范围只需一个根。
  const gwasRoot = gwasRootOf(workspaceRoot)
  const inputsRoot = gwasInputsRootOf(workspaceRoot)
  const vcfRoot = gwasVcfRootOf(workspaceRoot)
  const csvRoot = gwasCsvRootOf(workspaceRoot)
  // 可浏览范围：两个缓存目录 + 旧输入目录 + gwas/ 自身 + 整个工作区（用户把文件放别处时不用先搬）
  const browseRoots = [vcfRoot, csvRoot, inputsRoot, gwasRoot, workspaceRoot]
  const VCF = /\.vcf(\.gz)?$/i
  const TABLE = /\.(csv|tsv|txt)$/i
  const PED = /\.(bed|bim|fam|pheno|phen)$/i

  const absolute = (input) => (input && /^[A-Za-z]:[\\/]/.test(input) ? resolve(input) : resolve(workspaceRoot, input || '.'))
  const allowed = (target) => browseRoots.some((root) => target === root || target.startsWith(root + sep))

  // 不传 path 时：VCF 选择器落到 VCF 缓存，表型选择器落到 CSV 缓存，其它情况落到旧输入目录
  const defaultFolderFor = (kind) => (kind === 'vcf' ? vcfRoot : kind === 'table' ? csvRoot : inputsRoot)

  function browse(request, response) {
    const params = new URL(request.url, 'http://localhost').searchParams
    const requested = params.get('path')
    const kind = params.get('kind')
    const fallback = defaultFolderFor(kind)
    const target = requested ? absolute(requested) : fallback
    if (!allowed(target)) throw new Error('只能浏览工作区或 gwas/ 目录')
    if (!existsSync(target)) {
      // 默认目录第一次访问时还不存在，顺手建出来（这本身就是「该放哪」的答案）
      if (browseRoots.includes(target)) mkdirSync(target, { recursive: true })
      else throw new Error(`目录不存在：${target}`)
    }
    if (!statSync(target).isDirectory()) throw new Error(`不是目录：${target}`)
    const dirs = []
    const files = []
    for (const entry of readdirSync(target, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
      const full = resolve(target, entry.name)
      if (entry.isDirectory()) { dirs.push({ name: entry.name, path: full }); continue }
      if (VCF.test(entry.name) || TABLE.test(entry.name) || PED.test(entry.name)) {
        files.push({ name: entry.name, path: full, size: statSync(full).size, kind: VCF.test(entry.name) ? 'vcf' : TABLE.test(entry.name) ? 'table' : 'plink' })
      }
    }
    dirs.sort((left, right) => left.name.localeCompare(right.name, 'zh-CN', { numeric: true }))
    files.sort((left, right) => right.size - left.size)
    sendJson(response, {
      path: target,
      parent: allowed(resolve(target, '..')) ? resolve(target, '..') : null,
      roots: browseRoots,
      defaultRoot: fallback,
      // 快捷入口：页面按 key 翻成文字，不在这里写死中文
      shortcuts: [
        { key: 'vcf', path: vcfRoot, kind: 'vcf' },
        { key: 'csv', path: csvRoot, kind: 'table' },
        { key: 'inputs', path: inputsRoot, kind: '' },
      ],
      dirs,
      files,
    })
  }

  async function body(request, limit = 8192) {
    let text = ''
    for await (const chunk of request) {
      text += chunk
      if (text.length > limit) throw new Error('请求过大')
    }
    return JSON.parse(text || '{}')
  }

  server.middlewares.use('/api/gwas/files', (request, response) => {
    if (!localOrigin(request)) { response.writeHead(403).end('仅允许本机同源浏览'); return }
    if (request.method !== 'GET') { response.writeHead(405).end(); return }
    try { browse(request, response) } catch (error) { response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end(error.message) }
  })

  // 输入缓存：两个固定目录里现成的文件 + 上一次真正跑过的输入（来自 runs 的 manifest）。
  // 页面打开用它填默认目录与回填上次的选择，不用用户每次重新翻盘。
  server.middlewares.use('/api/gwas/inputs', (request, response) => {
    if (!localOrigin(request)) { response.writeHead(403).end('仅允许本机同源读取'); return }
    if (request.method !== 'GET') { response.writeHead(405).end(); return }
    try { sendJson(response, gwasPipeline.inputs()) }
    catch (error) { response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }).end(error.message) }
  })

  // 曼哈顿图回显：只允许读 gwas/ 下的 PNG。
  server.middlewares.use('/api/gwas/manhattan-image', (request, response) => {
    if (request.method !== 'GET') { response.writeHead(405).end(); return }
    try {
      const requested = new URL(request.url, 'http://localhost').searchParams.get('path') || ''
      const target = resolve(workspaceRoot, requested)
      if (!target.startsWith(gwasRoot + sep) || !/\.png$/i.test(target) || !existsSync(target)) { response.writeHead(404).end(); return }
      response.setHeader('Content-Type', 'image/png')
      response.end(readFileSync(target))
    } catch { response.writeHead(404).end() }
  })

  // 历史结果的图片回显：允许读工作区下的任意 PNG（侧边栏要展示旧的批次）。
  // 只读、只认工作区内的路径、只放 PNG。
  server.middlewares.use('/api/gwas/history-image', (request, response) => {
    if (request.method !== 'GET') { response.writeHead(405).end(); return }
    try {
      const requested = new URL(request.url, 'http://localhost').searchParams.get('path') || ''
      const target = resolve(workspaceRoot, requested)
      if (!inside(workspaceRoot, target) || !/\.png$/i.test(target) || !existsSync(target)) { response.writeHead(404).end(); return }
      response.setHeader('Content-Type', 'image/png')
      response.setHeader('Cache-Control', 'max-age=300')
      response.end(readFileSync(target))
    } catch { response.writeHead(404).end() }
  })

  // 历史 GWAS 结果清单：侧边栏用
  server.middlewares.use('/api/gwas/history', (request, response) => {
    if (!localOrigin(request)) { response.writeHead(403).end('仅允许本机同源读取'); return }
    if (request.method !== 'GET') { response.writeHead(405).end(); return }
    try { sendJson(response, { runs: gwasPipeline.history() }) }
    catch (error) { response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }).end(error.message) }
  })

  // 接口清单：把三个能力描述成机器可读的契约，Harness 读一次就知道怎么调。
  server.middlewares.use('/api/gwas/tools', (request, response) => {
    if (!localOrigin(request)) { response.writeHead(403).end('仅允许本机同源读取'); return }
    if (request.method !== 'GET') { response.writeHead(405).end(); return }
    sendJson(response, {
      base: 'http://127.0.0.1:5178',
      note: '所有接口都要求 Origin: http://127.0.0.1:5178。路径可以是绝对路径，也可以是工作区相对路径。',
      workspace: workspaceRoot,
      // 二进制到底能不能跑 —— 以前这里只给接口清单，于是「校验通过」之后
      // 一到「算亲缘矩阵」就 0xC0000135 失败（GEMMA 缺运行期 DLL）。
      // bins 是真实探测结果：文件在 + 进程能启动，两者都过才算 loadable。
      bins: gwasPipeline.tools(),
      // 输入往哪放：两个固定目录。页面默认就读这两处，也允许选别处。
      folders: {
        vcf: relative(workspaceRoot, vcfRoot).split(sep).join('/'),
        csv: relative(workspaceRoot, csvRoot).split(sep).join('/'),
        inputs: relative(workspaceRoot, inputsRoot).split(sep).join('/'),
        runs: relative(workspaceRoot, resolve(gwasRoot, 'runs')).split(sep).join('/'),
      },
      folderNote: '基因型放 folders.vcf，表型表放 folders.csv；页面默认就从这两处选，也可以选别处。',
      capabilities: [
        {
          name: 'inputs',
          method: 'GET',
          url: '/api/gwas/inputs',
          returns: 'folders{vcf,csv,inputs,runs} / vcf[] / csv[] / last{run,vcf,phenotype,createdAt}',
          when: '开跑前先看这里：已缓存的输入文件与上一次跑过的 VCF+表型组合。last 只在两个文件都还在盘上时才有值。',
        },
        {
          name: 'validate',
          method: 'POST',
          url: '/api/gwas/validate',
          body: { vcf: '<.vcf 或 .vcf.gz 路径>', phenotype: '<表型表 .csv/.tsv 路径>' },
          returns: 'ok / issues / warnings / genotype{sampleCount,fileformat} / phenotype{samples,delimiter,rows} / matched / traits[{name,observed}]',
          when: '开跑前必须先调；ok=false 时不要继续',
        },
        {
          name: 'run',
          method: 'POST',
          url: '/api/gwas/run',
          body: { vcf: '<路径>', phenotype: '<路径>', traits: ['性状名', '...'], name: '<结果目录名，可选>' },
          returns: 'job{id,folder,stage,state,progress,results[{trait,nSnp,minP,below1e5,lead,assoc}]}',
          when: '性状名必须来自 validate 返回的 traits；异步执行，用 GET /api/gwas 轮询 state',
        },
        {
          name: 'manhattan',
          method: 'POST',
          url: '/api/gwas/manhattan',
          body: { assoc: '<assoc.txt 路径>', title: '<图标题，可选>', threshold: '<阈值原始 p，可选>', output: '<PNG 输出路径，可选>' },
          returns: 'output / relative / url / totalRows / plottedPoints / maxNegLog10P / significantPoints',
          when: 'run 完成后对某个 results[].assoc 调用',
        },
      ],
      poll: { method: 'GET', url: '/api/gwas', returns: 'job + tools' },
    })
  })

  server.middlewares.use('/api/gwas', async (request, response) => {
    if (!localOrigin(request)) { response.writeHead(403).end('仅允许本机同源运行 GWAS'); return }
    const route = request.url?.split('?')[0] || '/'
    try {
      if (request.method === 'GET' && route === '/') {
        sendJson(response, { job: gwasPipeline.current(), tools: gwasPipeline.tools(), roots: browseRoots })
        return
      }
      if (request.method !== 'POST') { response.writeHead(405).end(); return }
      if (route === '/validate') {
        const payload = await body(request)
        sendJson(response, await validateInputs({ vcfPath: absolute(payload.vcf), phenotypePath: payload.phenotype ? absolute(payload.phenotype) : '' }))
        return
      }
      if (route === '/run') {
        const payload = await body(request)
        sendJson(response, await gwasPipeline.start({
          vcf: absolute(payload.vcf),
          phenotype: absolute(payload.phenotype),
          traits: payload.traits,
          name: payload.name,
        }))
        return
      }
      if (route === '/manhattan') {
        const payload = await body(request)
        sendJson(response, await gwasPipeline.manhattan(payload))
        return
      }
      response.writeHead(404).end()
    } catch (error) { response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end(error.message) }
  })
}

function trainingApi(server) {
  server.middlewares.use('/api/training', async (request, response) => {
    if (!localOrigin(request)) { response.writeHead(403).end('仅允许本机同源运行训练'); return }
    // /api/training/plan：只生成训练配置（每阶段 YAML + config.json），不启动训练。
    const path = request.url?.split('?')[0]
    if (path !== '/' && path !== '/plan') { response.writeHead(404).end(); return }
    const planning = path === '/plan'
    try {
      if (!planning && request.method === 'GET') {
        // ?dataset=<id>：页面当前选中的数据集。开了算法模块后数据池要跟着它走，
        // 否则页面只能显示默认的 clean_source，看起来像「数据集选择被忽略」。
        const dataset = new URL(request.url, 'http://localhost').searchParams.get('dataset') || ''
        sendJson(response, {
          models: trainingRunner.models,
          yoloModels: trainingRunner.yoloModels,
          job: trainingRunner.current(),
          linked: trainingRunner.linked({ dataset }),
          // 严格 A3 锁定起点的实际路径：页面展示它，不再写死开发机目录。
          strictA3Start: trainingRunner.strictA3Start(),
        })
        return
      }
      if (request.method !== 'POST') { response.writeHead(405).end(); return }
      let body = ''
      for await (const chunk of request) {
        body += chunk
        if (body.length > 8192) throw new Error('请求过大')
      }
      const payload = JSON.parse(body)
      sendJson(response, planning ? trainingRunner.plan(payload) : trainingRunner.launch(payload))
    } catch (error) { response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end(error.message) }
  })
}

function datasetSnapshotsApi(server) {
  // 协议快照只读列表：`.opencode/<协议>/data/` 是类增量实验真正用的冻结数据，
  // 不放在 data/dataset 下，所以训练下拉看不到。这里只给「看」，不接入训练（见 datasetSnapshots.js）。
  server.middlewares.use('/api/dataset-snapshots', (request, response) => {
    if (!localOrigin(request)) { response.writeHead(403).end('仅允许本机同源读取快照'); return }
    if (request.method !== 'GET') { response.writeHead(405).end(); return }
    try { sendJson(response, { snapshots: listSnapshots(workspaceRoot) }) }
    catch (error) { response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }).end(`读取协议快照失败：${error.message}`) }
  })
}

function datasetBuildApi(server) {
  // 从标注集（默认 data/labeled_dataset，可用 ?source= 指定工作区内其它目录）抽样生成 data/dataset/<数据集>。
  server.middlewares.use('/api/dataset-build', async (request, response) => {
    if (!localOrigin(request)) { response.writeHead(403).end('仅允许本机同源创建数据集'); return }
    try {
      const url = new URL(request.url, 'http://localhost')
      const route = url.pathname.replace(/^\/+/, '')

      // DELETE /api/dataset-build/<id> —— 删除整个数据集目录（只认 data/dataset 下的合法 id）
      if (request.method === 'DELETE') {
        if (!isValidDatasetId(route)) throw new Error('数据集名称不合法')
        const folder = resolve(datasetRootOf(workspaceRoot), route)
        if (!folder.startsWith(datasetRootOf(workspaceRoot) + sep) || !existsSync(folder)) throw new Error(`数据集不存在：${route}`)
        rmSync(folder, { recursive: true, force: true })
        sendJson(response, { deleted: route })
        return
      }

      if (request.method === 'GET') {
        // ?source= 指定源目录（工作区相对路径），缺省用 data/labeled_dataset。
        // 源目录可以是平铺标注库，也可以是归档全图池（<作物>/images|labels/<split>），
        // 两种布局 datasetBuilder 都认。
        let sourceRoot
        try { sourceRoot = sourceRootOf(workspaceRoot, url.searchParams.get('source') ?? '') }
        catch (error) { response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end(error.message); return }
        const sourceRelative = relative(workspaceRoot, sourceRoot).split(sep).join('/')
        // 源数据集自报的类别表（有 dataset.json 才有）：建集时标签 ID 会按它换算
        const sourceNames = sourceClassNames(sourceRoot)
        sendJson(response, {
          source: sourceRelative,
          sourceNames,
          labeled: scanLabeled(workspaceRoot, sourceRoot).map(({ crop, samples, missing }) => ({ crop, available: samples.length, missing: missing.length })),
          datasets: listTrees(workspaceRoot),
        })
        return
      }
      if (request.method !== 'POST') { response.writeHead(405).end(); return }
      let body = ''
      for await (const chunk of request) {
        body += chunk
        if (body.length > 65536) throw new Error('请求过大')
      }
      sendJson(response, buildDataset(workspaceRoot, JSON.parse(body)))
    } catch (error) { response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end(error.message) }
  })
}

function runsApi(server) {
  // data/run/ 的全部训练批次，供实验复现工作台查看每个阶段。
  server.middlewares.use('/api/runs', (request, response) => {
    if (request.method !== 'GET') { response.writeHead(405).end(); return }
    try {
      const url = new URL(request.url, 'http://localhost')
      const id = url.pathname.replace(/^\//, '')
      if (!id) { sendJson(response, { directory: 'data/model/process', runs: listRuns(workspaceRoot) }); return }
      const run = describeRun(workspaceRoot, id)
      if (!run) { response.writeHead(404).end(); return }
      sendJson(response, run)
    } catch (error) { response.writeHead(500).end(`读取训练批次失败: ${error.message}`) }
  })
}

function modelLibraryApi(server) {
  // 过程目录 → 模型库 的归档。
  //
  // 训练的产物都先落在过程目录 data/model/process/runNN/<阶段>/<seed>/。以前只有「训练成功时
  // 自动抄最终阶段」这一条路，中间阶段（比如刚训完的 FQ、HL）在模型库里根本选不到，
  // 于是「拿这一轮的产出当下一轮起点」做不到。这个接口把那一步交给用户决定：
  //   GET  /api/model-library            列出每个 run 的每个阶段 + 是否已归档
  //   POST /api/model-library/archive    { runId, stage, note? } → 复制进模型库
  //
  // 归档是**复制**，不动过程目录；命名沿用 runStore 的 `<runId>__<阶段>__<seed>`，
  // 重复归档会覆盖同一份副本，不会生成 __2 之类的重名目录。
  server.middlewares.use('/api/model-library', async (request, response) => {
    if (!localOrigin(request)) { response.writeHead(403).end('仅允许本机同源归档本地训练产物'); return }
    const url = new URL(request.url, 'http://localhost')
    try {
      if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '')) {
        const runId = url.searchParams.get('run') ?? ''
        sendJson(response, { ...listProcess(workspaceRoot, { runId }), summary: summarizeLibrary(workspaceRoot) })
        return
      }
      if (request.method !== 'POST') { response.writeHead(405).end(); return }
      if (url.pathname !== '/archive') { response.writeHead(404).end(); return }
      let body = ''
      for await (const chunk of request) {
        body += chunk
        if (body.length > 16384) throw new Error('请求过大')
      }
      const payload = JSON.parse(body || '{}')
      const result = archiveToLibrary(workspaceRoot, {
        runId: payload.runId,
        stage: payload.stage,
        note: typeof payload.note === 'string' ? payload.note.slice(0, 200) : '',
      })
      // 归档完成后把新的库条目一起返回，页面不用再猜「现在能不能选它」。
      sendJson(response, { ...result, entries: result.details.map((item) => ({ id: item.id, checkpoint: item.best, stage: item.stage, nc: item.classCount })) })
    } catch (error) { response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end(error.message) }
  })
}

function modelEvidenceApi(server) {
  server.middlewares.use('/api/model-evidence', (request, response) => {
    if (request.method !== 'GET') { response.writeHead(405).end(); return }
    sendJson(response, evidence)
  })
}

function checkpointApi(server) {
  server.middlewares.use('/api/checkpoints', (request, response) => {
    if (request.method !== 'GET') { response.writeHead(405).end(); return }
    sendJson(response, checkpoints())
  })
}

/**
 * 安装标识：前端首启闸门用它判断「这是不是一份新包」。
 *
 * 为什么需要：分发包与开发机同源（`127.0.0.1:5178`），浏览器存储按源隔离，
 * 于是同一台机器同一浏览器打开新包时，会把上一份包（或开发时）留下的
 * 对话记录、记住的 API Key、权限模式 `danger-full-access` 原样接管。
 * 打包脚本给每份包写一个新的 `installId`；前端一比不一致就把这些清掉。
 *
 * 只回一个随机 GUID，不含任何配置或凭证，不需要同源校验之外的额外保护。
 * 源码运行时 config.json 里没有这一项 → 返回空串 → 前端**不清**任何东西。
 */
function appInstallApi(server) {
  server.middlewares.use('/api/app-install', (request, response) => {
    if (request.method !== 'GET') { response.writeHead(405).end(); return }
    sendJson(response, { installId: runtimeConfig.installId ?? '' })
  })
}

// 环境自检：首启向导与「运行设置」页读它，用来回答「为什么点不动」。
// 只读本机状态，不改任何东西（改配置走 POST /api/environment）。
function appVersion() {
  try {
    const pkg = JSON.parse(readFileSync(resolve(import.meta.dirname, 'package.json'), 'utf8'))
    return { name: pkg.name, version: pkg.version }
  } catch {
    return { name: 'unknown', version: '' }
  }
}

function environmentApi(server) {
  // 本机原生「选择文件夹」对话框。
  //
  // 为什么不复用轻标注的 showDirectoryPicker：那是浏览器 API，给的是文件句柄，
  // **永远不会暴露绝对路径**（隐私设计）。而 LabelMe 要在服务端起 python 进程、
  // 转换/归档要按路径审计，都必须拿到真实绝对路径。所以这里弹 Windows 自己的
  // 选文件夹对话框，把路径带回来。
  //
  // 只在本机同源可调，且不会因为路径参数读任何文件 —— 只负责「让用户点一下」。
  server.middlewares.use('/api/pick-folder', async (request, response) => {
    if (!localOrigin(request)) { response.writeHead(403).end('仅允许本机同源选择目录'); return }
    if (request.method !== 'POST') { response.writeHead(405).end(); return }
    try {
      let body = ''
      for await (const chunk of request) {
        body += chunk
        if (body.length > 4096) throw new Error('请求过大')
      }
      const payload = body ? JSON.parse(body) : {}
      const picked = await pickFolderWithDialog({ initial: payload.initial ?? '' })
      sendJson(response, { path: picked, cancelled: picked === null })
    } catch (error) { sendJson(response, { error: error.message }, 400) }
  })

  // 本机原生「选择文件」对话框。
  //
  // Python 解释器就属于这一种：要在任意盘里挑一个 python.exe。
  // 以前这里用的是自己写的工作区浏览器（/api/labelme-files），它从 D:/anaconda/envs 起、
  // 点到盘符就上不去了 —— 用户的实际感受是「只能选 D 盘」。选文件夹的对话框也给不了文件，
  // 所以这里用的是 Windows 的「打开文件」对话框，过滤器钉在 python.exe 上。
  server.middlewares.use('/api/pick-file', async (request, response) => {
    if (!localOrigin(request)) { response.writeHead(403).end('仅允许本机同源选择文件'); return }
    if (request.method !== 'POST') { response.writeHead(405).end(); return }
    try {
      let body = ''
      for await (const chunk of request) {
        body += chunk
        if (body.length > 8192) throw new Error('请求过大')
      }
      const payload = body ? JSON.parse(body) : {}
      const picked = await pickFileWithDialog({
        initial: payload.initial ?? '',
        filter: typeof payload.filter === 'string' && payload.filter.trim() ? payload.filter : undefined,
        title: typeof payload.title === 'string' && payload.title.trim() ? payload.title : undefined,
      })
      sendJson(response, { path: picked, cancelled: picked === null })
    } catch (error) { sendJson(response, { error: error.message }, 400) }
  })

  // 数据根供前端拼「界面上下文」用。单独开一个极轻的接口，
  // 是因为 /api/environment 会跑 nvidia-smi（秒级），不适合当路径查询用。
  server.middlewares.use('/api/workspace', (request, response) => {
    if (!localOrigin(request)) { response.writeHead(403).end('仅允许本机同源读取工作区'); return }
    if (request.method !== 'GET') { response.writeHead(405).end(); return }
    sendJson(response, { root: workspaceRoot, standalone: resolve(PROJECT_ROOT, 'workspace') === workspaceRoot })
  })

  server.middlewares.use('/api/environment', async (request, response) => {
    if (!localOrigin(request)) { response.writeHead(403).end('仅允许本机同源读取环境信息'); return }

    if (request.method === 'GET') {
      const report = inspectEnvironment(runtimeConfig)
      // GPU 检测是「有更好，没有也能开界面」——失败不该让整个自检变红。
      const gpu = { ok: false, name: '', hint: '' }
      try {
        const { execFileSync } = await import('node:child_process')
        const out = execFileSync('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader'], { encoding: 'utf8', timeout: 5000 })
        const first = out.split('\n').map((line) => line.trim()).filter(Boolean)[0]
        if (first) {
          gpu.ok = true
          gpu.name = first
        }
      } catch {
        gpu.hint = '未检测到 NVIDIA 显卡或 nvidia-smi。界面可以打开，但训练、预测、GWAS 无法运行。'
      }
      sendJson(response, { ...report, gpu, version: appVersion() })
      return
    }

    if (request.method === 'POST') {
      // 首启向导写配置。只接受白名单字段，拒绝往 config.json 里塞任意内容。
      try {
        let body = ''
        for await (const chunk of request) body += chunk
        const payload = JSON.parse(body || '{}')
        const patch = {}
        if (typeof payload.dataRoot === 'string' && payload.dataRoot.trim()) patch.dataRoot = payload.dataRoot.trim()
        if (typeof payload.python === 'string' && payload.python.trim()) patch.python = payload.python.trim()
        if (Number.isFinite(Number(payload.port)) && Number(payload.port) > 0) patch.port = Number(payload.port)
        if (!Object.keys(patch).length) { response.writeHead(400); sendJson(response, { ok: false, error: '没有可写入的字段' }); return }
        writeConfigFile(patch)
        sendJson(response, { ok: true, restartRequired: true, written: patch })
      } catch (error) {
        response.writeHead(400)
        sendJson(response, { ok: false, error: error.message })
      }
      return
    }

    response.writeHead(405).end()
  })
}

function predictionApi(server) {
  server.middlewares.use('/api/prediction', async (request, response) => {
    if (!localOrigin(request)) { response.writeHead(403).end('仅允许本机同源运行预测'); return }
    const url = new URL(request.url, 'http://localhost')
    try {
      if (request.method === 'GET' && url.pathname === '/') {
        // measurement 多带一个 progress：以前只有 {id,state:'running'}，
        // 页面除了「正在测量」什么也说不了，进度只能自己去数目录里的文件。
        sendJson(response, {
          models: predictionRunner.models,
          job: predictionRunner.current(),
          measurement: predictionRunner.measurement(),
          measureProgress: predictionRunner.measureProgress(),
          raw: predictionRunner.rawResults(),
        })
        return
      }
      if (request.method === 'GET' && url.pathname === '/browse') { sendJson(response, predictionRunner.browse(url.searchParams.get('path') || workspaceRoot)); return }
      if (request.method === 'GET' && url.pathname === '/gallery') { sendJson(response, predictionRunner.gallery(url.searchParams.get('path') || workspaceRoot)); return }
      // 归档测量结果：data/measurements/ 下每次测量一个目录。
      // 分级只读 CSV，没有理由因为「这次会话没跑过测量」就用不了。
      if (request.method === 'GET' && url.pathname === '/measurement/archives') { sendJson(response, predictionRunner.listMeasurements()); return }
      if (request.method === 'GET' && url.pathname === '/measurement/archive') {
        sendJson(response, predictionRunner.archivedMeasurement(url.searchParams.get('id') || ''))
        return
      }
      if (request.method === 'GET' && url.pathname === '/labelme-source') { sendJson(response, { source: predictionRunner.labelmeSource() }); return }
      if (request.method === 'POST' && url.pathname === '/labelme') {
        const python = process.env.LABELME_PYTHON || runtimeConfig.python.train
        const launched = await launchPredictionLabelme(predictionRunner.labelmeFolder(), python)
        sendJson(response, launched)
        return
      }
      // 两个下载入口名字与内容必须一致（以前 features.csv 返回的是宽表 phenotypes.csv，
      // 让人以为下到的是逐实例明细）：
      //   phenotypes.csv —— 宽表，每行一个样本，直接喂 GWAS
      //   features.csv   —— 逐实例明细，每行一个检出实例
      // `?archive=<id>` 时可以下归档里的那两份，和页面正在看的结果保持一致。
      if (request.method === 'GET' && url.pathname === '/measurement/phenotypes.csv') {
        const file = predictionRunner.measurementCsv(url.searchParams.get('archive'))
        response.setHeader('Content-Type', 'text/csv; charset=utf-8')
        response.setHeader('Content-Disposition', 'attachment; filename="phenotypes.csv"')
        response.end(readFileSync(file))
        return
      }
      if (request.method === 'GET' && url.pathname === '/measurement/features.csv') {
        const file = predictionRunner.measurementFeatures(url.searchParams.get('archive'))
        response.setHeader('Content-Type', 'text/csv; charset=utf-8')
        response.setHeader('Content-Disposition', 'attachment; filename="features.csv"')
        response.end(readFileSync(file))
        return
      }
      const imageMatch = /^\/image\/([^/]+)\/(.+)$/.exec(url.pathname)
      if (request.method === 'GET' && imageMatch) {
        const image = predictionRunner.image(imageMatch[1], decodeURIComponent(imageMatch[2]))
        response.setHeader('Content-Type', image.type)
        response.end(readFileSync(image.path))
        return
      }
      if (request.method === 'POST' && url.pathname === '/raw/view') { sendJson(response, predictionRunner.viewRaw()); return }
      if (request.method === 'POST' && url.pathname === '/raw/delete') { sendJson(response, predictionRunner.deleteRaw()); return }
      if (request.method === 'POST' && url.pathname === '/measure') { sendJson(response, predictionRunner.measure()); return }
      // 分级：按手选区间出一张学术风格图（分布 + 比例）。比例本身由前端实时算，
      // 这条只负责把同一份 features.csv 渲染成可引用的 PNG。
      if (request.method === 'POST' && url.pathname === '/grade-chart') {
        let body = ''
        for await (const chunk of request) {
          body += chunk
          if (body.length > 4096) throw new Error('请求过大')
        }
        sendJson(response, await predictionRunner.gradeChart(JSON.parse(body || '{}')))
        return
      }
      if (request.method !== 'POST' || url.pathname !== '/') { response.writeHead(405).end(); return }
      let body = ''
      for await (const chunk of request) {
        body += chunk
        if (body.length > 8192) throw new Error('请求过大')
      }
      sendJson(response, predictionRunner.launch(JSON.parse(body)))
    } catch (error) { response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end(error.message) }
  })
}

function labelmeApi(server) {
  server.middlewares.use('/api/labelme', async (request, response) => {
    if (request.method !== 'POST' || request.url?.split('?')[0] !== '/') { response.writeHead(405).end(); return }
    const address = request.socket.remoteAddress
    const host = request.headers.host
    const origin = request.headers.origin
    let originHost
    try {
      const parsed = new URL(origin)
      if (['http:', 'https:'].includes(parsed.protocol)) originHost = parsed.host
    } catch { /* invalid origin is forbidden */ }
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address)
      || !host || !/^(localhost|127\.0\.0\.1|\[::1\]):\d+$/.test(host)
      || originHost !== host) { response.writeHead(403).end('仅允许本机同源页面启动 LabelMe'); return }
    try {
      let body = ''
      for await (const chunk of request) {
        body += chunk
        if (body.length > 4096) throw new Error('请求过大')
      }
      const { source, python: requestedPython } = JSON.parse(body)
      // 不能兜底成开发机路径：换台机器那个盘符不存在，LabelMe 会直接 spawn ENOENT。
      const python = requestedPython || process.env.LABELME_PYTHON || resolvePython()
      const launched = await launchLabelme(workspaceRoot, source, python)
      sendJson(response, { source: launched.folder, imagesCount: launched.imagesCount, pid: launched.pid })
    } catch (error) { response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end(error.message) }
  })
}

function generatedSets(server) {
  server.middlewares.use('/api/generated-sets', async (request, response) => {
    const url = new URL(request.url, 'http://localhost')
    if (request.method === 'GET') {
      if (url.pathname === '/') { sendJson(response, listSets(generatedRoot)); return }
      const id = decodeURIComponent(url.pathname.slice(1))
      if (!/^set-[\w-]+$/.test(id)) { response.writeHead(404).end(); return }
      try {
        const set = JSON.parse(readFileSync(resolve(generatedRoot, id, 'dataset.json'), 'utf8'))
        if (set.id !== id) throw new Error('不匹配')
        sendJson(response, { ...set, records: set.records.map((record) => ({ ...record, image: `/api/generated-image/${id}/${record.file.split('/').map(encodeURIComponent).join('/')}` })) })
      } catch { response.writeHead(404).end() }
      return
    }
    if (request.method !== 'POST' || url.pathname !== '/') { response.writeHead(405).end(); return }
    try {
      let body = ''
      for await (const chunk of request) {
        body += chunk
        if (body.length > 4096) throw new Error('请求过大')
      }
      const payload = JSON.parse(body)
      const created = createSet(workspaceRoot, generatedRoot, payload)
      sendJson(response, { id: created.id, totals: created.totals, names: created.names, newClass: created.newClass })
    } catch (error) { response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end(error.message) }
  })
  server.middlewares.use('/api/generated-image', (request, response) => {
    if (request.method !== 'GET') { response.writeHead(405).end(); return }
    try {
      const pieces = decodeURIComponent(request.url.split('?')[0]).split('/').filter(Boolean)
      if (!/^set-[\w-]+$/.test(pieces[0]) || pieces.length !== 5 || !['train', 'val', 'test'].includes(pieces[1]) || pieces[3] !== 'images') throw new Error('无效路径')
      const set = listSets(generatedRoot).find((item) => item.id === pieces[0])
      if (!set || !(set.names ?? ['GL', 'FQ', 'HL', 'HG']).includes(pieces[2])) throw new Error('无效类别')
      const file = resolve(generatedRoot, ...pieces)
      if (!inside(generatedRoot, file) || !/\.(jpg|jpeg|png|webp)$/i.test(file)) throw new Error('无效图片')
      response.setHeader('Content-Type', /\.png$/i.test(file) ? 'image/png' : /\.webp$/i.test(file) ? 'image/webp' : 'image/jpeg')
      response.end(readFileSync(file))
    } catch { response.writeHead(404).end() }
  })
}

function datasetWorkspaceApi(server) {
  server.middlewares.use('/api/dataset-workspace', async (request, response) => {
    if (!localOrigin(request)) { response.writeHead(403).end('仅允许本机同源访问数据集'); return }
    const url = new URL(request.url, 'http://localhost')
    try {
      if (request.method === 'GET') {
        if (url.pathname === '/annotation-library') { sendJson(response, datasetWorkspace.listAnnotationLibrary()); return }
        if (url.pathname === '/test-candidates') { sendJson(response, datasetWorkspace.inspectTestCandidates(url.searchParams.get('sourceId'))); return }
        if (url.pathname === '/') { sendJson(response, { ...datasetWorkspace.initialize(), sets: datasetWorkspace.list() }); return }
        if (url.pathname === '/browse') { sendJson(response, datasetWorkspace.browse(url.searchParams.get('path') || '.')); return }
        if (url.pathname === '/inspect') { sendJson(response, datasetWorkspace.inspect(url.searchParams.get('path') || '.')); return }
        const meta = datasetWorkspace.read(decodeURIComponent(url.pathname.slice(1)))
        sendJson(response, { ...meta, records: meta.records.map((record) => ({ ...record, image: `/api/dataset-workspace-image/${meta.id}/${record.file}` })) })
        return
      }
      if (request.method !== 'POST') { response.writeHead(405).end(); return }
      let body = ''
      let bytes = 0
      for await (const chunk of request) {
        bytes += Buffer.byteLength(chunk)
        body += chunk
        if (bytes > (url.pathname === '/import-local' ? 64 * 1024 * 1024 : 16384)) throw new Error('请求过大（本地归档上限 64 MiB）')
      }
      const payload = JSON.parse(body)
      if (url.pathname === '/create-train-val-from-folders') { sendJson(response, datasetWorkspace.createTrainValFromFolders(payload)); return }
      if (url.pathname === '/create-train-val') { sendJson(response, datasetWorkspace.createTrainValDataset(payload)); return }
      if (url.pathname === '/create-test') { sendJson(response, datasetWorkspace.createTestDataset(payload)); return }
      if (url.pathname === '/annotation-library/import') { sendJson(response, datasetWorkspace.importAnnotationLibrary(payload)); return }
      if (url.pathname === '/annotation-library/delete') { sendJson(response, datasetWorkspace.deleteAnnotationLibrarySample(payload.crop, payload.name)); return }
      if (url.pathname === '/import-local') { sendJson(response, datasetWorkspace.importLocal(payload)); return }
      if (url.pathname === '/begin') { sendJson(response, datasetWorkspace.begin(payload.note)); return }
      const id = decodeURIComponent(url.pathname.split('/')[1] || '')
      if (url.pathname.endsWith('/append')) { sendJson(response, datasetWorkspace.append(id, payload)); return }
      if (url.pathname.endsWith('/finish')) { sendJson(response, datasetWorkspace.finish(id)); return }
      response.writeHead(404).end()
    } catch (error) { response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end(error.message) }
  })
  server.middlewares.use('/api/dataset-workspace-image', (request, response) => {
    if (request.method !== 'GET') { response.writeHead(405).end(); return }
    try {
      const [id, ...pieces] = decodeURIComponent(request.url.split('?')[0]).split('/').filter(Boolean)
      const meta = datasetWorkspace.read(id)
      const record = meta.records.find((item) => item.file === pieces.join('/'))
      if (!record) throw new Error('不存在的图片')
      const file = resolve(datasetsRootOf(workspaceRoot), id, record.file)
      if (!inside(resolve(datasetsRootOf(workspaceRoot), id), file)) throw new Error('无效路径')
      response.setHeader('Content-Type', /\.png$/i.test(file) ? 'image/png' : /\.webp$/i.test(file) ? 'image/webp' : 'image/jpeg')
      response.end(readFileSync(file))
    } catch { response.writeHead(404).end() }
  })
}

function datasetCatalog() {
  // data/datasets/：列出数据集、读取记录、按路径取图。
  const trees = (server) => server.middlewares.use('/api/dataset-trees', (request, response) => {
    if (request.method !== 'GET') { response.writeHead(405).end(); return }
    try { sendJson(response, { directory: 'data/datasets', datasets: listTrees(workspaceRoot) }) }
    catch (error) { response.writeHead(500).end(`读取数据集目录失败: ${error.message}`) }
  })
  const tree = (server) => server.middlewares.use('/api/dataset-tree', (request, response) => {
    if (request.method !== 'GET') { response.writeHead(405).end(); return }
    try {
      const id = decodeURIComponent(request.url.split('?')[0].replace(/^\//, ''))
      const tree = readTreeRecords(workspaceRoot, id)
      sendJson(response, {
        ...tree,
        records: tree.records.map((record) => ({
          ...record,
          image: `/api/dataset-tree-image/${encodeURIComponent(id)}/${record.split}/${record.crop}/${encodeURIComponent(record.name)}`,
        })),
      })
    } catch (error) { response.writeHead(404).end(String(error.message)) }
  })
  const treeImage = (server) => server.middlewares.use('/api/dataset-tree-image', (request, response) => {
    if (request.method !== 'GET') { response.writeHead(405).end(); return }
    try {
      const [id, split, crop, ...rest] = decodeURIComponent(request.url.split('?')[0]).split('/').filter(Boolean)
      const file = resolveTreeImage(workspaceRoot, id, split, crop, rest.join('/'))
      if (!file) { response.writeHead(404).end(); return }
      response.setHeader('Content-Type', /\.png$/i.test(file) ? 'image/png' : /\.webp$/i.test(file) ? 'image/webp' : 'image/jpeg')
      response.end(readFileSync(file))
    } catch { response.writeHead(404).end() }
  })
  // test 接口受 src/featureFlags.js 控制：关闭时**不挂路由**（请求 404），
  // 而不是挂一个「永远报错」的空路由 —— 空路由会让前端以为服务在、只是参数不对。
  const mountTestApis = (server) => {
    if (FEATURES.testEval) testEvalApi(server)
    if (FEATURES.modelTest) modelTestApi(server)
  }
  return { name: 'dataset-catalog', configureServer(server) { trees(server); tree(server); treeImage(server); datasetWorkspaceApi(server); generatedSets(server); labelmeApi(server); annotationLibraryApi(server); annotationFoldersApi(server); annotationConvertApi(server); labeledArchiveApi(server); labelSpotCheckApi(server); glMeasurementApi(server); gwasApi(server); trainingApi(server); runsApi(server); modelLibraryApi(server); datasetBuildApi(server); datasetSnapshotsApi(server); mountTestApis(server); reproApi(server); lambdaPredictApi(server); modelEvidenceApi(server); environmentApi(server); checkpointApi(server); appInstallApi(server); predictionApi(server) }, configurePreviewServer(server) { trees(server); tree(server); treeImage(server); datasetWorkspaceApi(server); generatedSets(server); labelmeApi(server); annotationLibraryApi(server); annotationFoldersApi(server); annotationConvertApi(server); labeledArchiveApi(server); labelSpotCheckApi(server); glMeasurementApi(server); gwasApi(server); trainingApi(server); runsApi(server); modelLibraryApi(server); datasetBuildApi(server); datasetSnapshotsApi(server); mountTestApis(server); reproApi(server); lambdaPredictApi(server); modelEvidenceApi(server); environmentApi(server); checkpointApi(server); appInstallApi(server); predictionApi(server) } }
}

// 右侧 Harness 面板：把 DSH 的 SDK stdio 协议桥接成本机同源接口（见 harnessBridge.js）。
const harness = createHarnessBridge({ cwd: import.meta.dirname })

function harnessPanel() {
  const mount = (server) => {
    harnessApi(server, harness)
    server.httpServer?.once('close', () => harness.dispose())
  }
  return { name: 'harness-panel', configureServer: mount, configurePreviewServer: mount }
}

// SeedShelf（种子标本架）：把 https://seedrbs.smarttwig.cn 的接口代理成本机同源接口。
// 上游不提供 CORS 放行，管理会话又是 HttpOnly Cookie，所以必须服务端转发（见 seedshelfBridge.js）。
const seedshelf = createSeedShelfBridge(runtimeConfig.seedshelf)
// 上传是长任务（建批 → 传文件 → 轮询扫描，几分钟），不能同步等结果，见 seedshelfBridge.js。
const seedshelfPush = createPushJobRunner(seedshelf, workspaceRoot)

function seedshelfApi(server, bridge) {
  const guard = (request, response) => {
    if (!localOrigin(request)) { response.writeHead(403).end('仅允许本机同源访问 SeedShelf 面板'); return false }
    return true
  }
  const readBody = async (request) => {
    let body = ''
    for await (const chunk of request) {
      body += chunk
      if (body.length > 64 * 1024) throw new Error('请求过大')
    }
    if (!body) return {}
    return JSON.parse(body)
  }

  server.middlewares.use('/api/seedshelf', async (request, response) => {
    if (!guard(request, response)) return
    const url = new URL(request.url, 'http://localhost')
    // UUID 允许 36 位标准形式（上游 docs/api/index.md：路径 UUID 格式错误给 422，这里先粗筛）
    const UUID = '[0-9a-f-]{36}'
    /** 二进制直出：图片 / TXT / ZIP 都不能 JSON 包一层。 */
    const sendBinary = (file, extraHeaders = {}) => {
      response.writeHead(200, {
        'Content-Type': file.contentType ?? 'application/octet-stream',
        'Cache-Control': 'no-store',
        ...(file.filename
          ? { 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.filename)}` }
          : {}),
        ...(Number.isFinite(file.contentLength) ? { 'Content-Length': String(file.contentLength) } : {}),
        ...extraHeaders,
      })
      response.end(file.buffer)
    }
    try {
      if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/config')) {
        sendJson(response, { config: bridge.describe() })
        return
      }
      if (request.method === 'GET' && url.pathname === '/health') {
        sendJson(response, await bridge.health())
        return
      }
      // ── 匿名浏览与下载（/public/*，不需要登录）────────────────────────
      if (request.method === 'GET' && url.pathname === '/public/species') {
        sendJson(response, await bridge.publicSpecies())
        return
      }
      if (request.method === 'GET' && url.pathname === '/public/assets') {
        sendJson(response, await bridge.publicAssets({
          page: url.searchParams.get('page'),
          pageSize: url.searchParams.get('pageSize'),
          species: url.searchParams.get('species'),
          from: url.searchParams.get('from'),
          to: url.searchParams.get('to'),
          kvPath: url.searchParams.get('kvPath'),
          kvValue: url.searchParams.get('kvValue'),
        }))
        return
      }
      const publicDetail = url.pathname.match(new RegExp(`^/public/assets/(${UUID})$`))
      if (request.method === 'GET' && publicDetail) {
        sendJson(response, await bridge.publicAsset(publicDetail[1]))
        return
      }
      const publicFile = url.pathname.match(new RegExp(`^/public/assets/(${UUID})/file/(image|annotation|metadata|preview|kv)$`))
      if (request.method === 'GET' && publicFile) {
        sendBinary(await bridge.publicAssetFile(publicFile[1], publicFile[2]), { 'Content-Disposition': 'inline' })
        return
      }
      if (request.method === 'GET' && url.pathname === '/public/exports') {
        sendJson(response, await bridge.listPublicExports(url.searchParams.getAll('exportId')))
        return
      }
      const publicExportStatus = url.pathname.match(new RegExp(`^/public/exports/(${UUID})$`))
      if (request.method === 'GET' && publicExportStatus) {
        sendJson(response, await bridge.publicExportStatus(publicExportStatus[1]))
        return
      }
      const publicExportDownload = url.pathname.match(new RegExp(`^/public/exports/(${UUID})/parts/(\\d+)/download$`))
      if (request.method === 'GET' && publicExportDownload) {
        const status = await bridge.publicExportStatus(publicExportDownload[1])
        const part = status?.parts?.[Number(publicExportDownload[2])] ?? null
        sendBinary(await bridge.downloadPublicExportPart(publicExportDownload[1], publicExportDownload[2], part ?? {}))
        return
      }

      if (request.method === 'GET' && url.pathname === '/push') {
        // 上传进度轮询（POST /push 只负责启动）
        sendJson(response, seedshelfPush.snapshot())
        return
      }
      // GET 落到这里说明路径根本没定义 —— 应该是 404「没有这个接口」，
      // 而不是 405「换个方法再试」（那会把排查方向带偏）。
      if (request.method === 'GET') { sendJson(response, { error: `未知的 SeedShelf 接口：${url.pathname}` }, 404); return }
      if (request.method !== 'POST') { sendJson(response, { error: '不支持的请求方法' }, 405); return }

      // ── POST：路径带 UUID 的先处理（不需要读 body 的放前面）───────────
      const publicExportRepart = url.pathname.match(new RegExp(`^/public/exports/(${UUID})/parts/(\\d+)$`))
      if (publicExportRepart) { sendJson(response, await bridge.requestPublicExportPart(publicExportRepart[1], publicExportRepart[2])); return }
      const publicExportRelease = url.pathname.match(new RegExp(`^/public/exports/(${UUID})/release$`))
      if (publicExportRelease) { sendJson(response, await bridge.releasePublicExport(publicExportRelease[1])); return }

      const payload = await readBody(request)
      if (url.pathname === '/public/selection') {
        sendJson(response, await bridge.publicSelection({ ids: payload.ids, filters: payload.filters }))
        return
      }
      if (url.pathname === '/public/exports') {
        sendJson(response, await bridge.createPublicExport(payload.selectionId, payload.language ?? 'zh'))
        return
      }
      // 上传前先看清单：不发网络请求，只扫描本地标注库
      if (url.pathname === '/plan') {
        sendJson(response, planUpload(workspaceRoot, payload))
        return
      }
      if (url.pathname === '/push') {
        sendJson(response, seedshelfPush.start(payload))
        return
      }
      sendJson(response, { error: '未知的 SeedShelf 接口' }, 404)
    } catch (error) {
      sendJson(response, { error: error.message }, 400)
    }
  })
}

function seedshelfPanel() {
  const mount = (server) => seedshelfApi(server, seedshelf)
  return { name: 'seedshelf-panel', configureServer: mount, configurePreviewServer: mount }
}

export default defineConfig({
  plugins: [vue(), datasetCatalog(), harnessPanel(), seedshelfPanel()],
  server: {
    watch: {
      // 这些目录不是应用源码，却是体积大、文件多、且经常被别的进程占用的运行产物：
      //   output/   —— QA 截图与 Chromium profile（profile 里的 cache.db、Cookies 会被 Chromium 锁住）
      //   .oil-ui/  —— 视觉稿素材包
      //   workspace/—— 自包含数据根（19 类数据集里就有 3,000+ 张图）。它只由 /api 读，
      //                绝不需要热更新；不排除的话启动会刷出几千行
      //                  file watcher error: EBUSY: resource busy or locked, watch '...'
      //                并且直接把 dev server 拖死（实测退出码 1）。
      //   bin/      —— plink.exe / gemma.exe 这种 30+ MB 的独占二进制
      // 之前没排除，开发时会刷出一长串 EBUSY 噪音。忽略它们不影响任何 /api 与热更新。
      ignored: [
        '**/node_modules/**',
        '**/dist/**',
        '**/__pycache__/**',
        '**/output/**',
        '**/.oil-ui/**',
        '**/.git/**',
        '**/workspace/**',
        '**/bin/**',
        '**/backup/**',
        '**/release/**',
      ],
    },
  },
})
