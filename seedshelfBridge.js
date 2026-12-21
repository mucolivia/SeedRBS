// SeedShelf（种子标本架）接入层。
//
// 上游文档：D:\deeplearning\shelf\SeedShelf-main\docs\api\index.md（2026-11-18 版）
// 生产地址：https://seedrbs.smarttwig.cn（接口前缀 /api/v1）
//
// ── 只用两件事：上传 + 下载 ──────────────────────────────────────────────
//   · 上传（/uploads/*）：匿名接口。建批要 `Idempotency-Key`，发文件不需要凭证。
//   · 下载（/public/*）：匿名接口。选择快照 → 导出任务 → 分包 ZIP → 释放。
//   两者**都不需要账号**，所以本模块没有登录、会话、Cookie 与 CSRF 的任何代码。
//   上游的管理端接口（/admin/*：统计 / 浏览 / 审核 / 管理导出）本项目不用，故未实现。
//
// ── 为什么走服务端代理，而不是浏览器直连 ──────────────────────────────
//   ① SeedShelf 不提供 CORS 放行（docs/api/common.md）。我们的页面在
//      127.0.0.1:5178，直连必被浏览器拦。
//   ② 上传要先算每个文件的 sha256 与字节数（声明格式的硬要求），Node 有 crypto；
//      浏览器里只能把整个文件读进内存再算。
//   ③ 下载分包要在交给浏览器之前校验 bytes/sha256 —— 上游明确说「流发送完成
//      不等于客户端已保存」。
//
// ── 与上游的一次重要差异 ────────────────────────────────────────────────
//   SeedShelf 的 species 是「每图一个物种，原样保留，不做 trim/大小写归一」。
//   我们的作物代号（GL/FQ/HL/HG/YM…）正好可以直接当 species 用，不要在这里
//   自作聪明地做规范化，否则会把同一个物种拆成两个管理分类。
//
// ── 下载能力 ────────────────────────────────────────────────────────────
//   上游导出中心（ZIP 分包）：选择快照 → 建导出 → worker 自动分包 → 逐包下载 → 释放。
//   注意它**不提供**「画好标注图」的服务端接口：标注图要在前端用原图 + 轮廓渲染。

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, extname, join, resolve } from 'node:path'
import { classIdOf } from './datasetTree.js'
import { labelMeToYolo } from './src/datasetTools.js'

const IMAGE = /\.(jpg|jpeg|png)$/i          // SeedShelf 只收 JPG/PNG（WebP 会被 415 拒绝）
const ANNOTATION = /\.(txt|json)$/i
/** 上游限额（见 uploads.md）：图片 ≤20 MiB、标注 ≤4 MiB、README 说的单次请求 ≤8 MiB 是 manifest。 */
const MAX_IMAGE_BYTES = 20 * 1024 * 1024
const MAX_ANNOTATION_BYTES = 4 * 1024 * 1024
/** 每批最多 1000 组；我们一屏也就几十张，留个上限防止误点全库。 */
const MAX_GROUPS_PER_BATCH = 1000
/** 轮询批次状态的间隔与总超时（上游建议约 3 秒一次）。 */
const POLL_INTERVAL_MS = 3000
const POLL_TIMEOUT_MS = 5 * 60 * 1000
/** 导出（ZIP 分包）的轮询间隔与总超时。上游 worker 自动生成，建议约 3 秒轮询。 */
const EXPORT_POLL_INTERVAL_MS = 3000
const EXPORT_POLL_TIMEOUT_MS = 15 * 60 * 1000
/** 资产分页上限（public-downloads.md：page_size 1~100）。 */
const MAX_PAGE_SIZE = 100
/** 选择快照最多 10000 组（public-downloads.md）。 */
const MAX_SELECTION = 10000
/** 审查清单里的 UUID 形状；上游路径 UUID 格式错误给 422，这里先挡一道。 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** 公开可读的文件角色（public-downloads.md#files）。 */
const PUBLIC_ROLES = ['image', 'annotation', 'metadata', 'preview', 'kv']

function assertUuid(value, label) {
  if (typeof value !== 'string' || !UUID.test(value)) throw new Error(`${label} 不是合法 UUID`)
  return value
}

function assertIndex(value, label = '分包序号') {
  const number = Number(value)
  if (!Number.isInteger(number) || number < 0) throw new Error(`${label} 必须是从 0 开始的整数`)
  return number
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

/**
 * 从 Content-Disposition 里取文件名。
 *
 * 上游（exports.md#download-part）同时给两个：
 *   attachment; filename=originals.zip; filename*=UTF-8''<percent-encoded>
 * 中文名只在前者里，所以优先解 `filename*`，解不出来再退回 `filename`。
 * 都没有就返回 null，调用方自己拼一个。
 */
function filenameFromDisposition(value) {
  const text = String(value ?? '')
  const extended = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(text)
  if (extended) {
    try { return decodeURIComponent(extended[1].trim().replace(/^"|"$/g, '')) } catch { /* 解码失败就试下一个 */ }
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(text)
  return plain ? plain[1].trim() : null
}

/**
 * 本地先校验 YOLO polygon TXT，避免把注定失败的文件发上去。
 *
 * 上游规则（uploads.md「图片与标注」）：一行一个 polygon；1～9 位十进制类别 + 至少三对坐标；
 * 坐标是 [0,1] 闭区间内的有限数；至少 3 个不同顶点；有向面积绝对值 ≥1e-12；不能为空。
 * 这里只做「够不够格发」的判定，不做任何修复 —— 修标注是人的事，不该在传输层偷偷改。
 */
export function validateYoloPolygon(text) {
  const lines = String(text ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  if (!lines.length) return { ok: false, reason: '标注为空（0 行）' }
  if (lines.length > 10000) return { ok: false, reason: `多边形 ${lines.length} 个，超过上限 10000` }
  let vertices = 0
  for (const [index, line] of lines.entries()) {
    const parts = line.split(/\s+/)
    if (parts.length < 7) return { ok: false, reason: `第 ${index + 1} 行不足 3 个点` }
    if ((parts.length - 1) % 2 !== 0) return { ok: false, reason: `第 ${index + 1} 行坐标不成对` }
    const classToken = parts[0]
    if (!/^\d{1,9}$/.test(classToken)) return { ok: false, reason: `第 ${index + 1} 行类别不是 1~9 位整数` }
    const numbers = parts.slice(1).map(Number)
    if (numbers.some((value) => !Number.isFinite(value) || value < 0 || value > 1)) {
      return { ok: false, reason: `第 ${index + 1} 行坐标越出 [0,1]` }
    }
    // 有向面积（鞋带公式）；退化多边形上游会拒
    let area = 0
    const count = numbers.length / 2
    for (let i = 0; i < count; i += 1) {
      const x1 = numbers[i * 2]
      const y1 = numbers[i * 2 + 1]
      const x2 = numbers[((i + 1) % count) * 2]
      const y2 = numbers[((i + 1) % count) * 2 + 1]
      area += x1 * y2 - x2 * y1
    }
    if (Math.abs(area / 2) < 1e-12) return { ok: false, reason: `第 ${index + 1} 行多边形面积为 0` }
    vertices += count
  }
  if (vertices > 200000) return { ok: false, reason: `总顶点 ${vertices} 个，超过上限 200000` }
  return { ok: true, reason: '', polygons: lines.length }
}

/** 把 LabelMe JSON 转成 YOLO polygon TXT。类别 ID 由 shape.label 查表，查不到就让这张图失败。 */
function labelMeToTxt(jsonText, extraClasses = [], fallbackLabel = '') {
  const data = JSON.parse(jsonText)
  if (!Number.isInteger(data?.imageWidth) || !Number.isInteger(data?.imageHeight)) {
    throw new Error('LabelMe JSON 缺少 imageWidth/imageHeight')
  }
  const shapes = Array.isArray(data.shapes) ? data.shapes : []
  if (!shapes.length) throw new Error('LabelMe JSON 没有多边形')
  const lines = shapes.map((shape) => {
    const label = typeof shape.label === 'string' && shape.label.trim() ? shape.label.trim() : fallbackLabel
    const classId = classIdOf(label, extraClasses)
    if (classId < 0) throw new Error(`未登记类别：${label}`)
    return labelMeToYolo({ ...data, shapes: [shape] }, classId)
  }).filter(Boolean)
  if (!lines.length) throw new Error('LabelMe JSON 转不出任何多边形')
  return lines.join('\n')
}

/**
 * 扫描本地标注库，规划出「可以上传」的组。
 * 只读，不发任何网络请求 —— 先用它给用户看清楚将上传什么，再决定是否真发。
 */
export function planUpload(root, request = {}) {
  const cropInput = typeof request?.crop === 'string' ? request.crop.trim() : ''
  if (!cropInput) throw new Error('请选择要上传的作物')
  const libraryRoot = resolve(root, 'data', 'labeled_dataset')
  if (!existsSync(libraryRoot)) throw new Error(`标注库不存在：data/labeled_dataset`)
  const folder = resolve(libraryRoot, cropInput)
  if (!existsSync(folder) || !statSync(folder).isDirectory()) throw new Error(`作物文件夹不存在：${cropInput}`)
  // 防穿越：crop 必须是库里的直接子目录
  if (basename(folder) !== cropInput) throw new Error('作物名不合法')

  const extra = Array.isArray(request?.extra) ? request.extra : []
  const species = typeof request?.species === 'string' && request.species.trim() ? request.species.trim() : cropInput
  const wanted = Array.isArray(request?.names) && request.names.length ? new Set(request.names) : null

  const files = readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name)
  const images = files.filter((name) => IMAGE.test(name)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))

  const ready = []
  const skipped = []
  for (const imageName of images) {
    const stem = basename(imageName, extname(imageName))
    if (wanted && !wanted.has(imageName) && !wanted.has(stem)) continue

    const imagePath = join(folder, imageName)
    const size = statSync(imagePath).size
    if (size > MAX_IMAGE_BYTES) { skipped.push({ name: imageName, reason: `图片 ${(size / 1048576).toFixed(1)} MiB，超过 20 MiB` }); continue }

    // 标注优先用同名 TXT（已是 YOLO polygon），没有就回退到同名 JSON 现场转换
    const txtPath = join(folder, `${stem}.txt`)
    const jsonPath = join(folder, `${stem}.json`)
    let annotationText = ''
    let annotationName = `${stem}.txt`
    try {
      if (existsSync(txtPath)) {
        const txtSize = statSync(txtPath).size
        if (txtSize > MAX_ANNOTATION_BYTES) throw new Error(`标注 ${(txtSize / 1048576).toFixed(1)} MiB，超过 4 MiB`)
        annotationText = readFileSync(txtPath, 'utf8')
      } else if (existsSync(jsonPath)) {
        const jsonSize = statSync(jsonPath).size
        if (jsonSize > MAX_ANNOTATION_BYTES) throw new Error(`标注 ${(jsonSize / 1048576).toFixed(1)} MiB，超过 4 MiB`)
        annotationText = labelMeToTxt(readFileSync(jsonPath, 'utf8'), extra, cropInput)
      } else {
        throw new Error('没有同名标注（.txt / .json）')
      }
    } catch (error) {
      skipped.push({ name: imageName, reason: error.message })
      continue
    }

    const check = validateYoloPolygon(annotationText)
    if (!check.ok) { skipped.push({ name: imageName, reason: check.reason }); continue }

    ready.push({
      clientGroupId: `${cropInput}-${stem}`.slice(0, 100),
      species,
      imageName,
      annotationName,
      imagePath,
      imageBytes: size,
      annotationText: annotationText.trim() ? `${annotationText.replace(/\s+$/, '')}\n` : annotationText,
      polygons: check.polygons,
      crop: cropInput,
      stem,
    })
  }

  return {
    crop: cropInput,
    species,
    folder: `data/labeled_dataset/${cropInput}`,
    total: images.length,
    ready: ready.map((group) => ({
      clientGroupId: group.clientGroupId,
      imageName: group.imageName,
      annotationName: group.annotationName,
      imageBytes: group.imageBytes,
      polygons: group.polygons,
    })),
    // 内部用的完整对象不对外暴露路径；只在真正上传时用
    _groups: ready,
    skipped,
    summary: { total: images.length, ready: ready.length, skipped: skipped.length },
  }
}

export function createSeedShelfBridge(options = {}) {
  const origin = String(options.origin ?? process.env.SEEDSHELF_ORIGIN ?? 'https://seedrbs.smarttwig.cn').replace(/\/+$/, '')
  const timeoutMs = Number(options.timeoutMs ?? process.env.SEEDSHELF_TIMEOUT_MS ?? 30000) || 30000

  function describe() {
    return { origin, timeoutMs }
  }

  async function request(path, { method = 'GET', body, headers = {}, raw = false, timeout = timeoutMs } = {}) {
    const target = `${origin}/api/v1${path}`
    const finalHeaders = { ...headers }
    if (body !== undefined && !raw) finalHeaders['Content-Type'] = 'application/json'
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeout)
    let response
    try {
      response = await fetch(target, {
        method,
        headers: finalHeaders,
        body: body === undefined ? undefined : (raw ? body : JSON.stringify(body)),
        signal: controller.signal,
        redirect: 'manual',
      })
    } catch (error) {
      if (error.name === 'AbortError') throw new Error(`请求 SeedShelf 超时（${timeout} ms）：${path}`)
      throw new Error(`连不上 SeedShelf（${origin}）：${error.message}`)
    } finally {
      clearTimeout(timer)
    }

    if (response.status === 204) return null
    const contentType = response.headers.get('content-type') ?? ''
    if (!contentType.includes('application/json')) {
      const text = await response.text().catch(() => '')
      if (!response.ok) throw new Error(`SeedShelf HTTP ${response.status}${text ? `：${text.slice(0, 200)}` : ''}`)
      return text
    }
    const payload = await response.json().catch(() => null)
    if (!response.ok) {
      const code = payload?.error?.code ?? `HTTP_${response.status}`
      const retryAfter = response.headers.get('retry-after')
      throw new Error(`SeedShelf ${code}${retryAfter ? `（${retryAfter} 秒后重试）` : ''}`)
    }
    return payload
  }

  // ── 健康 ──────────────────────────────────────────────────────
  async function health() {
    const result = { origin, live: null, ready: null, liveError: null, readyError: null }
    try { result.live = await request('/health/live', { timeout: 8000 }) }
    catch (error) { result.liveError = error.message }
    try { result.ready = await request('/health/ready', { timeout: 8000 }) }
    catch (error) { result.readyError = error.message }
    return result
  }

  // ── 二进制读取（单文件 / ZIP 分包） ──────────────────────────────────
  /**
   * 取一个非 JSON 响应（图片、TXT、metadata JSON、ZIP）。
   *
   * 为什么不复用 request()：那支在非 JSON 时把正文当文本返回，而 ZIP 必须是 Buffer；
   * 而且这里要把上游的 Content-Disposition 文件名带回去，前端要用它保存文件。
   */
  async function binary(path, { timeout = 120000 } = {}) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeout)
    let response
    try {
      response = await fetch(`${origin}/api/v1${path}`, { signal: controller.signal, redirect: 'manual' })
    } catch (error) {
      if (error.name === 'AbortError') throw new Error(`读取 ${path} 超时（${timeout} ms）`)
      throw new Error(`连不上 SeedShelf（${origin}）：${error.message}`)
    } finally {
      clearTimeout(timer)
    }
    if (!response.ok) {
      // 上游出错时回的是 JSON（errors.md）；把它读出来给可读原因，别把 JSON 当文件存下去。
      const text = await response.text().catch(() => '')
      let code = `HTTP_${response.status}`
      try { code = JSON.parse(text)?.error?.code ?? code } catch { /* 非 JSON 就用状态码 */ }
      throw new Error(`SeedShelf ${code}（${path}）`)
    }
    const disposition = response.headers.get('content-disposition') ?? ''
    return {
      contentType: response.headers.get('content-type') ?? 'application/octet-stream',
      // 上游同时给 ASCII 回退名与 filename*（UTF-8）。优先解后者，它是真正的中文名。
      filename: filenameFromDisposition(disposition),
      contentLength: Number(response.headers.get('content-length')) || null,
      buffer: Buffer.from(await response.arrayBuffer()),
    }
  }

  // ── 匿名浏览与下载（/public/*，不需要任何凭证）──────────────────────
  //
  // 上游（docs/api/public-downloads.md）只暴露 `state=ready` 且 `review=accepted` 的标本。
  // 这条链路完全不需要 Cookie/Origin/CSRF —— 所以它对我们「未登录也要能看能下」很有用。

  async function publicSpecies() {
    return request('/public/species')
  }

  async function publicAssets(query = {}) {
    const search = new URLSearchParams()
    if (query.page) search.set('page', String(query.page))
    if (query.pageSize) search.set('page_size', String(Math.min(Number(query.pageSize) || 24, MAX_PAGE_SIZE)))
    if (query.species) search.set('species', String(query.species))
    // 公开列表不接受 review 参数（固定 accepted），传了会 422，所以这里不转发
    if (query.from) search.set('from', String(query.from))
    if (query.to) search.set('to', String(query.to))
    if (query.kvPath) search.set('kv_path', String(query.kvPath))
    if (query.kvValue !== undefined) search.set('kv_value', String(query.kvValue))
    const suffix = search.toString() ? `?${search}` : ''
    return request(`/public/assets${suffix}`)
  }

  async function publicAsset(id) {
    assertUuid(id, '资产 ID')
    return request(`/public/assets/${id}`)
  }

  async function publicAssetFile(id, role) {
    assertUuid(id, '资产 ID')
    if (!PUBLIC_ROLES.includes(role)) throw new Error(`文件角色不合法：${role}（可选 ${PUBLIC_ROLES.join(' / ')}）`)
    return binary(`/public/assets/${id}/files/${role}`)
  }

  /** 公开选择快照：`ids` 或 `filters` 二选一；`{}` 表示全部公开组。 */
  async function publicSelection({ ids, filters } = {}) {
    const body = {}
    if (Array.isArray(ids) && ids.length) {
      body.ids = [...new Set(ids.map((id) => assertUuid(id, '资产 ID')))]
      if (body.ids.length > MAX_SELECTION) throw new Error(`一次最多选择 ${MAX_SELECTION} 组`)
    } else {
      body.filters = filters && typeof filters === 'object' ? filters : {}
    }
    return request('/public/selections', { method: 'POST', body })
  }

  async function createPublicExport(selectionId, language = 'zh') {
    assertUuid(selectionId, '选择快照 ID')
    if (!['zh', 'en'].includes(language)) throw new Error('导出语言只能是 zh 或 en')
    return request('/public/exports', { method: 'POST', body: { selection_id: selectionId, language } })
  }

  async function listPublicExports(exportIds = []) {
    const search = new URLSearchParams()
    for (const id of exportIds.slice(0, 100)) search.append('export_id', assertUuid(id, '导出任务 ID'))
    const suffix = search.toString() ? `?${search}` : ''
    return request(`/public/exports${suffix}`)
  }

  async function publicExportStatus(exportId) {
    assertUuid(exportId, '导出任务 ID')
    return request(`/public/exports/${exportId}`)
  }

  async function requestPublicExportPart(exportId, index) {
    assertUuid(exportId, '导出任务 ID')
    const at = assertIndex(index)
    return request(`/public/exports/${exportId}/parts/${at}`, { method: 'POST' })
  }

  async function downloadPublicExportPart(exportId, index, expected = {}) {
    assertUuid(exportId, '导出任务 ID')
    const at = assertIndex(index)
    const file = await binary(`/public/exports/${exportId}/parts/${at}/download`)
    if (Number.isFinite(expected.bytes) && expected.bytes !== file.buffer.length) {
      throw new Error(`分包大小不符：状态里 ${expected.bytes} 字节，实际收到 ${file.buffer.length} 字节`)
    }
    if (typeof expected.sha256 === 'string' && expected.sha256 && sha256(file.buffer) !== expected.sha256.toLowerCase()) {
      throw new Error('分包 SHA-256 与状态声明不一致，已丢弃')
    }
    return file
  }

  async function waitPublicExportPart(exportId, index, { timeout = EXPORT_POLL_TIMEOUT_MS, onProgress } = {}) {
    const at = assertIndex(index)
    const deadline = Date.now() + timeout
    let last = null
    while (Date.now() < deadline) {
      last = await publicExportStatus(exportId)
      const part = last?.parts?.[at]
      if (!part) throw new Error(`导出任务里没有第 ${at} 个分包`)
      onProgress?.({ part, status: last })
      if (['ready', 'failed', 'expired', 'released'].includes(part.state)) return part
      await new Promise((done) => setTimeout(done, EXPORT_POLL_INTERVAL_MS))
    }
    throw new Error(`等待分包 ${at} 超时，最后状态：${last?.parts?.[at]?.state ?? 'unknown'}`)
  }

  async function releasePublicExport(exportId) {
    assertUuid(exportId, '导出任务 ID')
    return request(`/public/exports/${exportId}/release`, { method: 'POST' })
  }

  /** 匿名一步下载：公开快照 → 公开导出 → 等分包 → 下载。 */
  async function publicExportAndDownload({ ids, filters, language = 'zh', index = 0, onProgress } = {}) {
    const selection = await publicSelection({ ids, filters })
    onProgress?.({ phase: 'selection', count: selection.count })
    const task = await createPublicExport(selection.selection_id, language)
    onProgress?.({ phase: 'export', exportId: task.id, groups: task.groups })
    const part = await waitPublicExportPart(task.id, index, { onProgress: (event) => onProgress?.({ phase: 'building', ...event }) })
    if (part.state !== 'ready') throw new Error(`第 ${index} 个分包状态为 ${part.state}${part.error ? `（${part.error}）` : ''}`)
    const file = await downloadPublicExportPart(task.id, index, part)
    return { selection, task, part, file }
  }

  // ── 匿名上传 ────────────────────────────────────────────────────────
  /**
   * 把 planUpload 规划出来的组发给 SeedShelf。
   * 流程与上游 examples.md 一致：建批 → 按组发文件 → 轮询到全部终态。
   */
  async function push(root, request_, { onProgress } = {}) {
    const plan = planUpload(root, request_)
    const groups = plan._groups
    if (!groups.length) {
      return { batchId: null, groups: [], plan: { ...plan, _groups: undefined }, message: '没有可上传的样本' }
    }
    if (groups.length > MAX_GROUPS_PER_BATCH) throw new Error(`一次最多 ${MAX_GROUPS_PER_BATCH} 组`)

    const idempotencyKey = typeof request_?.idempotencyKey === 'string' && request_.idempotencyKey.trim()
      ? request_.idempotencyKey.trim().slice(0, 128)
      : `seeds-app-${plan.crop}-${Date.now().toString(36)}`.slice(0, 128)

    // 先在本地把所有字节读好、算好 hash —— manifest 里必须有真实 sha256 与字节数
    const declarations = []
    const buffers = new Map()
    for (const group of groups) {
      const imageBuffer = readFileSync(group.imagePath)
      const annotationBuffer = Buffer.from(group.annotationText, 'utf8')
      buffers.set(group.clientGroupId, { image: imageBuffer, annotation: annotationBuffer })
      declarations.push({
        client_group_id: group.clientGroupId,
        species: group.species,
        image: { filename: group.imageName, bytes: imageBuffer.length, sha256: sha256(imageBuffer) },
        annotation: { filename: group.annotationName, bytes: annotationBuffer.length, sha256: sha256(annotationBuffer) },
        // 备注类信息走 kv，方便在 SeedShelf 里按来源筛选；不塞进 species
        kv: {
          source: 'Seeds_app',
          crop: group.crop,
          stem: group.stem,
          polygons: group.polygons,
          uploaded_at: new Date().toISOString(),
        },
      })
    }

    onProgress?.({ phase: 'batch', done: 0, total: groups.length })
    const batch = await request('/uploads/batches', {
      method: 'POST',
      headers: { 'Idempotency-Key': idempotencyKey },
      body: { protocol_version: '1', groups: declarations },
    })
    const batchId = batch?.batch_id
    if (!batchId) throw new Error('SeedShelf 未返回 batch_id')
    const byClientId = new Map((batch.groups ?? []).map((item) => [item.client_group_id, item]))

    const results = []
    let index = 0
    for (const group of groups) {
      index += 1
      const remote = byClientId.get(group.clientGroupId)
      if (!remote) { results.push({ ...group, ok: false, reason: 'SeedShelf 未回显该组（可能声明被整批拒绝）' }); continue }
      if (remote.state === 'failed') { results.push({ ...group, ok: false, reason: `声明失败：${remote.error ?? 'MANIFEST_INVALID'}` }); continue }
      const buffersOf = buffers.get(group.clientGroupId)
      try {
        // 两个文件可并行；上游限制单地址最多 3 个文件同时接收，2 个是安全的
        await Promise.all([
          request(`/uploads/batches/${batchId}/groups/${remote.group_id}/files/image`, {
            method: 'PUT',
            raw: true,
            body: buffersOf.image,
            headers: { 'Content-Type': group.imageName.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg' },
            timeout: 120000,
          }),
          request(`/uploads/batches/${batchId}/groups/${remote.group_id}/files/annotation`, {
            method: 'PUT',
            raw: true,
            body: buffersOf.annotation,
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
            timeout: 120000,
          }),
        ])
        results.push({ ...group, groupId: remote.group_id, ok: true, state: 'queued' })
      } catch (error) {
        results.push({ ...group, groupId: remote.group_id, ok: false, reason: error.message })
      }
      onProgress?.({ phase: 'files', done: index, total: groups.length })
    }

    // 轮询到全部终态（ready / failed / expired）。ready 才等于真正入库。
    const deadline = Date.now() + POLL_TIMEOUT_MS
    let status = null
    let timedOut = true
    while (Date.now() < deadline) {
      status = await request(`/uploads/batches/${batchId}`, { timeout: 30000 })
      const counts = status?.counts ?? { total: groups.length, ready: 0, failed: 0 }
      onProgress?.({ phase: 'checking', done: counts.ready + counts.failed, total: counts.total, ready: counts.ready, failed: counts.failed })
      if (counts.ready + counts.failed >= counts.total) { timedOut = false; break }
      await new Promise((done) => setTimeout(done, POLL_INTERVAL_MS))
    }
    // On timeout the last poll is already stale (it was taken up to
    // POLL_INTERVAL_MS ago, and groups kept completing since). One extra read
    // turns most "unconfirmed" groups into confirmed ones for free.
    if (timedOut) {
      try { status = await request(`/uploads/batches/${batchId}`, { timeout: 30000 }) } catch { /* keep the stale one */ }
    }

    const finalById = new Map((status?.groups ?? []).map((item) => [item.group_id, item]))
    // Three outcomes, not two. A group still `pending`/`processing` when the poll
    // deadline passes is *unconfirmed*, not failed -- the upstream may well finish
    // it a minute later. Folding those into `failed` reported 21 phantom failures
    // on a batch that ended up 95/95 ready.
    const UNCONFIRMED = new Set(['pending', 'processing', 'queued', 'uploading', 'unknown', undefined, null])
    const merged = results.map((item) => {
      const remote = item.groupId ? finalById.get(item.groupId) : null
      const rawState = remote?.state ?? (item.ok ? 'unknown' : 'failed')
      const unconfirmed = UNCONFIRMED.has(rawState)
      const state = unconfirmed ? 'unconfirmed' : rawState
      return {
        clientGroupId: item.clientGroupId,
        imageName: item.imageName,
        annotationName: item.annotationName,
        polygons: item.polygons,
        groupId: item.groupId ?? null,
        state,
        ok: state === 'ready',
        unconfirmed,
        reason: state === 'ready' ? '' : (remote?.error ?? item.reason ?? ''),
      }
    })

    return {
      batchId,
      idempotencyKey,
      groups: merged,
      plan: { ...plan, _groups: undefined },
      pollTimedOut: timedOut,
      summary: {
        total: merged.length,
        ready: merged.filter((item) => item.state === 'ready').length,
        unconfirmed: merged.filter((item) => item.unconfirmed).length,
        failed: merged.filter((item) => !item.ok && !item.unconfirmed).length,
      },
    }
  }

  return {
    describe, health,
    // 匿名上传（/uploads/*）
    push,
    // 匿名浏览与下载（/public/*）
    publicSpecies, publicAssets, publicAsset, publicAssetFile, publicSelection,
    createPublicExport, listPublicExports, publicExportStatus,
    requestPublicExportPart, downloadPublicExportPart, waitPublicExportPart, releasePublicExport,
    publicExportAndDownload,
  }
}

/**
 * 上传任务容器。
 *
 * 为什么不让 POST /push 同步等结果：一次 93 张、每张 ~2.9 MB 的上传要
 * 「建批 → 逐组传文件 → 每 3 秒轮询扫描」好几分钟，同步 HTTP 请求必然被
 * 浏览器 / 反向代理掐断（实测 90 秒就超时，而那一刻用户看不到进度、
 * 也不知道到底传上去没有）。
 * 所以改成：POST 只负责「启动」，立刻返回 jobId；前端轮询 GET 拿进度与结果。
 * 同一时刻只允许一个上传任务 —— 上游对文件接收有并发与配额限制，
 * 两个任务并行只会互相抢配额然后一起 429。
 */
export function createPushJobRunner(bridge, root) {
  let job = null
  let running = false

  function snapshot() {
    if (!job) return { state: 'idle' }
    return {
      id: job.id,
      state: job.state,               // running | done | error
      phase: job.phase,
      progress: job.progress,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      result: job.result,
      error: job.error,
    }
  }

  function start(request) {
    if (running) throw new Error('已有上传任务在运行，等它结束再开始新的')
    const id = `push-${Date.now().toString(36)}`
    job = { id, state: 'running', phase: 'starting', progress: null, startedAt: Date.now(), finishedAt: null, result: null, error: null }
    running = true
    // 不 await：立刻返回，让前端去轮询
    bridge.push(root, request, {
      onProgress: (progress) => { job.phase = progress.phase; job.progress = { done: progress.done, total: progress.total } },
    }).then((result) => {
      job.state = 'done'
      job.phase = 'finished'
      job.result = result
    }).catch((error) => {
      job.state = 'error'
      job.phase = 'finished'
      job.error = error.message
    }).finally(() => {
      job.finishedAt = Date.now()
      running = false
    })
    return snapshot()
  }

  return { start, snapshot }
}
