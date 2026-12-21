<script setup>
// 轻标注：以磁盘文件夹为唯一数据源。
//
// 数据流很窄，只有三件事：
//   1. 选一个可写文件夹 → 扫描出图片清单；
//   2. 切图时把当前图的标注写成 <图片名>.json（存在该图旁边）；
//   3. 打开图片时读回同名 JSON，有就继续改，没有就从空开始。
//
// 空图约定：写 shapes: []。这等价于 YOLO 的空 .txt 标签（0 行），
// 也表示「这张图确认没有目标」，与「还没标过」用文件是否存在来区分。
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import Konva from 'konva'
import { AlertTriangle, Check, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, FolderOpen, FolderUp, Keyboard, Maximize2, Pencil, Plus, RefreshCw, Save, Settings2, Trash2, Undo2, X, ZoomIn, ZoomOut } from 'lucide-vue-next'
import { crops, fullNameOf } from './datasetTools.js'
import { t } from './i18n.js'

const IMAGE_PATTERN = /\.(png|jpe?g|webp)$/i
const supportsFs = typeof window !== 'undefined' && 'showDirectoryPicker' in window
const TAG_KEY = 'seed-annotation-tags'

// ── 默认类别：读「样本」（data/labeled_dataset）────────────────────────────
// 以前候选标签是硬编码的 crops（GL/FQ/HL/HG），于是样本里新归档进来的 16 个作物
// 在轻标注里根本选不到，用户只能手打缩写。现在打开页面就拉一次样本清单，
// 样本里有什么作物，标签栏就有什么，并且**用刷新按钮随时重读**（归档新批次之后用）。
//
// 仍然可增可改：样本里的作物是「内置」（不可删、改名只影响显示），
// 另外还能自己添加标签 —— 自动标签 + 手动标签共存。
const sampleCrops = ref([])
const samplesRoot = ref('')
const samplesLoading = ref(false)
const samplesError = ref('')

async function loadSamples() {
  samplesLoading.value = true
  samplesError.value = ''
  try {
    const response = await fetch('/api/labeled-samples')
    if (!response.ok) throw new Error(await response.text())
    const data = await response.json()
    samplesRoot.value = data.root ?? ''
    sampleCrops.value = (data.crops ?? []).map((item) => item.name)
    // 当前选中的标签已经不在列表里（比如归档前的旧选择）→ 退回第一个
    const list = [...sampleCrops.value, ...customTags.value.map((item) => item.code)]
    if (list.length && !list.includes(label.value)) label.value = list[0]
  } catch (failure) {
    sampleCrops.value = []
    samplesError.value = failure.message
  } finally {
    samplesLoading.value = false
  }
}

// 标签栏上的刷新按钮：重读「样本」文件夹。
// 归档一批新数据后点一下，新作物立刻出现在标签栏里，不用刷新整个页面。
async function refreshSamples() {
  await loadSamples()
  if (samplesError.value) notify(t('重读样本失败：{error}', { error: samplesError.value }), 'warn')
  else notify(t('已重读样本：{n} 个作物', { n: sampleCrops.value.length }))
}

// 自动标签 = 样本里的作物；样本读不到时退回内置四类（不能让标签栏空着）
const autoTags = computed(() => (sampleCrops.value.length ? sampleCrops.value : crops))

// ── 标签：内置作物 + 自定义（缩写 + 可自定义的中文名，存 localStorage）──
// 自定义标签存成 [{ code, name }]，name 由用户自己填，不再写死「自定义」。
function readCustomTags() {
  try {
    const stored = JSON.parse(localStorage.getItem(TAG_KEY) || '[]')
    if (!Array.isArray(stored)) return []
    return stored
      .map((item) => {
        if (typeof item === 'string') return { code: item, name: '' }   // 兼容旧格式（纯字符串数组）
        if (item && typeof item.code === 'string') return { code: item.code, name: typeof item.name === 'string' ? item.name : '' }
        return null
      })
      .filter((item) => item && item.code.trim() && item.code.length <= 40)
  } catch { return [] }
}
const customTags = ref(readCustomTags())
// 标签 = 样本里的作物（自动） + 自定义（手动）。两者共存，顺序让自动的在前面。
const tags = computed(() => [...autoTags.value, ...customTags.value.map((item) => item.code).filter((code) => !autoTags.value.includes(code))])
function writeCustomTags() {
  try { localStorage.setItem(TAG_KEY, JSON.stringify(customTags.value)) } catch { /* 隐私模式忽略 */ }
}
// 标签显示名：自定义标签优先用用户填的中文名，内置作物回退到内置映射。
// 这个函数返回**原始存储值**，不能翻译 —— 管理标签弹层里那个输入框就是用它的值回写，
// 翻译了会把英文名存进 localStorage。要显示翻译后的名字用 displayNameOf()。
function nameOfTag(value) {
  const custom = customTags.value.find((item) => item.code === value)
  if (custom) return custom.name || ''
  return fullNameOf(value)
}
// 只用于显示：把中文名过一次词典（甘蓝 → Cabbage），没收录的自定义名原样返回。
function displayNameOf(value) {
  return t(nameOfTag(value))
}

// ── 文件夹与图片清单 ──
const dirHandle = ref(null)
const dirName = ref('')
const images = ref([])          // [{ path, name, jsonName, fileHandle, parent }]
const annotated = ref(new Set()) // 已存在 JSON 的图片 path
const index = ref(-1)
const currentImage = computed(() => images.value[index.value] ?? null)
const total = computed(() => images.value.length)
const annotatedCount = computed(() => annotated.value.size)
const progressPercent = computed(() => (total.value ? Math.round((annotatedCount.value / total.value) * 100) : 0))
// 点左侧文件列表跳转（会先落盘当前图）。
async function jumpTo(entry) {
  const at = images.value.findIndex((item) => item.path === entry.path)
  if (at < 0 || at === index.value) return
  await openAt(at)
}

// ── 标注内容 ──
const shapes = ref([])
const label = ref(crops[0])          // 当前标签：所有新画的多边形都用它
const dirty = ref(false)             // 有未落盘的改动；切图时据此决定是否写 JSON

// ── 画布 ──
const host = ref(null)
const hasImage = ref(false)
let stage
let observer
let image
let scale = 1
let offsetX = 0
let offsetY = 0
let objectUrl = ''
let loadToken = 0

const zoom = ref(1)
const panX = ref(0)
const panY = ref(0)
const zoomPercent = computed(() => `${Math.round(zoom.value * 100)}%`)
const drawing = ref(false)
const points = ref([])
const selectedShape = ref(-1)
const undoStack = ref([])
const busy = ref(false)
let panning = false
let panStart = null

// 快捷键面板：默认展开，收起状态记在 localStorage，下次进来保持
const HINTS_KEY = 'seed-annotation-hints-open'
const hintsOpen = ref((() => {
  try { return localStorage.getItem(HINTS_KEY) !== '0' } catch { return true }
})())
function toggleHints() {
  hintsOpen.value = !hintsOpen.value
  try { localStorage.setItem(HINTS_KEY, hintsOpen.value ? '1' : '0') } catch { /* 隐私模式忽略 */ }
}

// 状态栏：当前序号 / 已标注框数 / 缩放比例
const shapeCount = computed(() => shapes.value.length)

const toast = ref(null)
let toastTimer
function notify(text, tone = 'ok') {
  toast.value = { text, tone }
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { toast.value = null }, 3600)
}

const confirmState = ref(null)
function askConfirm({ title, message, confirmText, run }) {
  confirmState.value = { title, message, confirmText, run }
}
function runConfirm() {
  const pending = confirmState.value
  confirmState.value = null
  pending?.run?.()
}

const labelColors = ['#ff6b6b', '#38bdf8', '#facc15', '#c084fc', '#fb923c', '#4ade80', '#f472b6', '#2dd4bf', '#a3e635', '#818cf8']
function colorFor(value) {
  const at = tags.value.indexOf(value)
  if (at >= 0) return labelColors[at % labelColors.length]
  let hash = 0
  for (const character of String(value)) hash = (hash * 31 + character.charCodeAt(0)) >>> 0
  return labelColors[hash % labelColors.length]
}

// ── 标签管理 ──
const manageOpen = ref(false)
const newTag = ref('')
const newTagName = ref('')
function addTag() {
  const code = newTag.value.trim()
  const name = newTagName.value.trim().slice(0, 20)
  if (!code || code.length > 40) { notify(t('标签缩写须为 1 至 40 个字符'), 'warn'); return }
  if (tags.value.includes(code)) { notify(t('该标签已存在'), 'warn'); return }
  customTags.value = [...customTags.value, { code, name }]
  writeCustomTags()
  newTag.value = ''
  newTagName.value = ''
  label.value = code
  notify(name ? t('已添加标签 {code} · {name}', { code, name }) : t('已添加标签 {code}（可再补一个中文名）', { code }))
}
// 就地改名：自定义标签的中文名由用户决定，不再是写死的「自定义」。
function setTagName(code, name) {
  customTags.value = customTags.value.map((item) => (item.code === code ? { ...item, name: String(name ?? '').trim().slice(0, 20) } : item))
  writeCustomTags()
}
function removeTag(value) {
  // 「内置」= 样本（data/labeled_dataset）里真实存在的作物文件夹，不能在这儿删
  if (autoTags.value.includes(value)) { notify(t('样本里的作物标签不能删除，要除去请从样本文件夹里移走'), 'warn'); return }
  customTags.value = customTags.value.filter((item) => item.code !== value)
  writeCustomTags()
  if (label.value === value) label.value = tags.value[0] ?? autoTags.value[0] ?? crops[0]
  notify(t('已删除标签 {name}', { name: value }))
}

// ── 写 JSON ──
// 与 LabelMe 5.x 同构：桌面 LabelMe 能打开，labelMeToYolo 也能直接转 YOLO。
function toLabelMeJson(shapesIn, size) {
  return {
    version: '5.0.1',
    flags: {},
    shapes: shapesIn.map((shape) => ({
      label: shape.label,
      points: shape.points.map((point) => [point[0], point[1]]),
      group_id: null,
      shape_type: 'polygon',
      flags: {},
    })),
    imagePath: size.imagePath,
    imageData: null,
    imageHeight: size.imageHeight,
    imageWidth: size.imageWidth,
  }
}

async function writeJson(target, shapesIn, size) {
  if (!target) return false
  try {
    const fileHandle = await target.parent.getFileHandle(target.jsonName, { create: true })
    const writable = await fileHandle.createWritable()
    await writable.write(JSON.stringify(toLabelMeJson(shapesIn, size), null, 2))
    await writable.close()
    annotated.value = new Set([...annotated.value, target.path])
    // 同步更新左侧树的分组依据：标完这张图后它应该立刻归到对应作物下。
    const tag = shapesIn[0]?.label ?? ''
    images.value = images.value.map((item) => (item.path === target.path ? { ...item, tag } : item))
    return true
  } catch (error) {
    notify(t('写入 {file} 失败：{error}', { file: target.jsonName, error: error.message }), 'error')
    return false
  }
}

// 切图 / 关闭前的落盘。只有真的改过才写，避免浏览时把所有图误标成空图。
async function flush() {
  const target = currentImage.value
  if (!dirty.value || !target || !hasImage.value) return true
  const ok = await writeJson(target, shapes.value, { imagePath: target.name, imageWidth: image.width, imageHeight: image.height })
    if (ok) { dirty.value = false; notify(t('已写入 {file}', { file: target.jsonName })) }
  return ok
}

// 显式保存：flush() 原来只在「切图 / 换文件夹 / 关页面」时触发，
// 而单图文件夹永远不会切图（上一张/下一张双双禁用），于是画完没有入口落盘 ——
// 换个文件夹改动就丢了。这个按钮（和 Ctrl+S）补的就是这个缺口。
async function saveNow() {
  if (!hasImage.value) return
  if (!dirty.value) { notify(t('当前图没有未保存的改动'), 'info'); return }
  await flush()
}

// ── 选文件夹并扫描 ──
async function* walk(handle, prefix = '') {
  const files = new Map()
  const dirs = []
  for await (const [name, entry] of handle.entries()) {
    if (entry.kind === 'directory') { if (name !== 'labels') dirs.push({ name, entry }) }
    else files.set(name, entry)
  }
  for (const [name, entry] of files) {
    if (!IMAGE_PATTERN.test(name)) continue
    const jsonName = name.replace(/\.[^.]+$/, '.json')
    const jsonEntry = files.get(jsonName)
    // 读一下同名 JSON 的首个 label，用于左侧按作物分组；读失败就当作未标注。
    let tag = ''
    if (jsonEntry) {
      try {
        const parsed = JSON.parse(await (await jsonEntry.getFile()).text())
        tag = parsed?.shapes?.[0]?.label ?? ''
      } catch { /* 坏 JSON 归为未标注 */ }
    }
    yield {
      path: prefix + name,
      name,
      jsonName,
      fileHandle: entry,
      parent: handle,
      hasJson: Boolean(jsonEntry),
      tag,
    }
  }
  for (const { name, entry } of dirs) yield* walk(entry, `${prefix}${name}/`)
}

async function pickFolder() {
  if (!supportsFs) { notify(t('当前浏览器不支持写入文件夹，请用 Chrome / Edge'), 'warn'); return }
  busy.value = true
  try {
    const handle = await window.showDirectoryPicker({ mode: 'readwrite', id: 'seed-annotation-source' })
    const permission = await handle.requestPermission({ mode: 'readwrite' })
    if (permission !== 'granted') { notify(t('未获得该文件夹的写入权限'), 'warn'); return }
    await loadFolder(handle)
  } catch (error) {
    if (error.name !== 'AbortError') notify(t('选择文件夹失败：{error}', { error: error.message }), 'error')
  } finally { busy.value = false }
}

// 把拿到的目录句柄变成图片清单（按钮与拖拽共用这一条）
async function loadFolder(handle) {
  // 换文件夹前先把当前图的改动落盘，否则会被下面的重置丢掉。
  // ⚠ 必须**看返回值**：写盘失败（权限被撤、磁盘满、句柄失效）时不能继续往下走，
  // 否则 images/shapes 全部重置，未保存的轮廓就这么没了。以前的写法是
  // `await flush()` 丢弃返回值 —— 失败也照清，用户只看到「已连接」。
  if (!(await flush())) {
    notify(t('上一张图的标注没写成功，已停在原文件夹；请先「保存」或修好权限再切换'), 'error')
    return
  }
  const found = []
  for await (const entry of walk(handle)) found.push(entry)
    if (!found.length) { notify(t('该文件夹里没有 JPG / PNG 图片'), 'warn'); return }
  found.sort((left, right) => left.path.localeCompare(right.path, undefined, { numeric: true }))
  dirHandle.value = handle
  dirName.value = handle.name || '已选文件夹'
  images.value = found
  annotated.value = new Set(found.filter((entry) => entry.hasJson).map((entry) => entry.path))
  index.value = -1
  dirty.value = false
  const pending = found.findIndex((entry) => !entry.hasJson)
  await openAt(pending >= 0 ? pending : 0)
    notify(t('已连接「{dir}」：{n} 张图片，标注写入各自的 <图片名>.json', { dir: dirName.value, n: found.length }))
}

// ── 拖拽文件夹到画布 ──
// 用 DataTransferItem.getAsFileSystemHandle() 拿到的是标准 FileSystemDirectoryHandle，
// 和 showDirectoryPicker 返回的是同一种对象，所以能直接复用 loadFolder 那条链路。
const dragging = ref(false)
const canDropFolder = typeof window !== 'undefined' && 'getAsFileSystemHandle' in (window.DataTransferItem?.prototype ?? {})
function onDragOver(event) {
  if (!supportsFs) return
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
  dragging.value = true
}
function onDragLeave(event) {
  // 在子元素之间移动也会触发 dragleave，用 relatedTarget 排除
  if (event.currentTarget?.contains?.(event.relatedTarget)) return
  dragging.value = false
}
async function onDrop(event) {
  event.preventDefault()
  dragging.value = false
  if (!supportsFs) { notify(t('当前浏览器不支持写入文件夹，请用 Chrome / Edge'), 'warn'); return }
  const items = event.dataTransfer?.items ? [...event.dataTransfer.items] : []
  const getter = items.find((item) => typeof item.getAsFileSystemHandle === 'function')
  if (!getter) { notify(t('这个浏览器不支持拖入文件夹，请用工具栏的「选择图片文件夹」'), 'warn'); return }
  busy.value = true
  try {
    const handle = await getter.getAsFileSystemHandle()
    if (!handle || handle.kind !== 'directory') { notify(t('请拖入整个文件夹，而不是单个图片文件'), 'warn'); return }
    const permission = await handle.requestPermission({ mode: 'readwrite' })
    if (permission !== 'granted') { notify(t('未获得该文件夹的写入权限'), 'warn'); return }
    await loadFolder(handle)
  } catch (error) {
    notify(t('拖入文件夹失败：{error}', { error: error.message }), 'error')
  } finally { busy.value = false }
}

// 断开文件夹：同样要先把改动落盘，且**失败就不清空**。
//
// 以前这里是 `flush()` —— 没有 await，调用完立刻把 shapes 清成 []，
// 写盘是异步的，等于「先销毁再保存」；保存失败时轮廓已经没了，
// 用户看到的是「断开连接后标注全没了」。现在改成 await + 看返回值。
async function disconnectFolder() {
  if (!(await flush())) {
    notify(t('当前图的标注没写成功，暂不断开；请先「保存」或修好权限'), 'error')
    return
  }
  dirHandle.value = null
  dirName.value = ''
  images.value = []
  annotated.value = new Set()
  index.value = -1
  shapes.value = []
  dirty.value = false
  revoke()
  image = null
  hasImage.value = false
  render()
}

function revoke() { if (objectUrl) { URL.revokeObjectURL(objectUrl); objectUrl = '' } }

// ── 打开某张图：先落盘上一张，再读这一张的 JSON ──
async function openAt(target) {
  if (target < 0 || target >= images.value.length) return
  if (!(await flush())) return
  const entry = images.value[target]
  index.value = target
  shapes.value = []
  points.value = []
  drawing.value = false
  selectedShape.value = -1
  undoStack.value = []
  dirty.value = false
  zoom.value = 1
  panX.value = 0
  panY.value = 0
  image = null
  hasImage.value = false
  const token = ++loadToken
  try {
    const file = await entry.fileHandle.getFile()
    revoke()
    objectUrl = URL.createObjectURL(file)
    const loaded = new window.Image()
    await new Promise((resolve, reject) => { loaded.onload = resolve; loaded.onerror = reject; loaded.src = objectUrl })
    // 读同名 JSON：存在就接着改，不存在就是还没标过。
    let restored = []
    try {
      const jsonHandle = await entry.parent.getFileHandle(entry.jsonName)
      const parsed = JSON.parse(await (await jsonHandle.getFile()).text())
      if (Array.isArray(parsed.shapes)) {
        restored = parsed.shapes.map((shape) => ({ label: shape.label || label.value, shape_type: shape.shape_type || 'polygon', points: shape.points.map((point) => [point[0], point[1]]) }))
      }
    } catch { /* 没有同名 JSON，保持空标注 */ }
    if (token !== loadToken) return
    image = loaded
    hasImage.value = true
    shapes.value = restored
    // 不回写 label：左上角选中的标签由用户自己控制，开旧图不能把它改掉。
    const seen = [...new Set(restored.map((shape) => shape.label).filter((name) => name && !tags.value.includes(name)))]
    if (seen.length) {
      customTags.value = [...customTags.value, ...seen.map((code) => ({ code, name: '' }))]
      writeCustomTags()
    }
    render()
  } catch (error) {
    notify(t('读取图片失败：{error}', { error: error.message }), 'error')
  }
}

async function navigate(delta) {
  if (!images.value.length) return
  const next = Math.max(0, Math.min(images.value.length - 1, index.value + delta))
  if (next === index.value) return
  await openAt(next)
}

// ── 编辑操作（改完只设 dirty，切图时统一落盘）──
function markDirty() { dirty.value = true }

function startDraw() {
  if (!hasImage.value) return
  drawing.value = true
  selectedShape.value = -1
  render()
}

// 键盘快捷键：a 上一张、d 下一张、w 开始画框、Ctrl+S 保存。
// 在输入框 / 下拉框里打字时不触发，弹窗打开时也不触发。
function onKeydown(event) {
  // Ctrl/Cmd+S = 保存当前图。必须放在下面那行「有 ctrl 就 return」之前，
  // 否则永远进不来。preventDefault 也是必需的，否则浏览器弹「另存网页」。
  if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 's') {
    event.preventDefault()
    saveNow()
    return
  }
  if (event.ctrlKey || event.metaKey || event.altKey) return
  const target = event.target
  const tagName = target?.tagName
  if (tagName === 'INPUT' || tagName === 'TEXTAREA' || tagName === 'SELECT' || target?.isContentEditable) return
  if (manageOpen.value || confirmState.value) return
  const key = event.key.toLowerCase()
  if (key === 'a') { event.preventDefault(); navigate(-1); return }
  if (key === 'd') { event.preventDefault(); navigate(1); return }
  if (key === 'w') { event.preventDefault(); if (!drawing.value) startDraw() }
}

function finishPolygon() {
  if (points.value.length < 3) return
  pushShape(label.value)
}

function pushShape(shapeLabel) {
  undoStack.value.push(shapes.value.map((shape) => ({ ...shape, points: shape.points.map((point) => [...point]) })))
  shapes.value = [...shapes.value, { label: shapeLabel, shape_type: 'polygon', points: points.value.map((point) => [...point]) }]
  points.value = []
  drawing.value = false
  selectedShape.value = -1
  markDirty()
  render()
}

function undoEdit() {
  if (points.value.length) { points.value.pop(); render(); return }
  const previous = undoStack.value.pop()
  if (!previous) return
  shapes.value = previous
  selectedShape.value = -1
  markDirty()
  render()
}

function cancelDraw() { points.value = []; drawing.value = false; render() }

function deleteShape() {
  if (selectedShape.value < 0) return
  const at = selectedShape.value
  askConfirm({
    title: t('删除这个多边形？'),
    message: t('将删除第 {n} 个多边形（标签 {label}）。切换图片时会写入 JSON，可用「撤销」恢复。', { n: at + 1, label: shapes.value[at]?.label ?? t('未知') }),
    confirmText: t('删除'),
    run: () => {
      undoStack.value.push(shapes.value.map((shape) => ({ ...shape, points: shape.points.map((point) => [...point]) })))
      shapes.value = shapes.value.filter((_, position) => position !== at)
      selectedShape.value = -1
      markDirty()
      render()
    },
  })
}

function zoomBy(factor) {
  if (!image) return
  zoom.value = Math.max(0.2, Math.min(8, zoom.value * factor))
  render()
}

// ── 绘制 ──
function render() {
  if (!stage || !host.value) return
  stage.destroyChildren()
  const width = Math.max(1, host.value.clientWidth)
  // 高度优先铺满容器（布局把画布区拉到了页面底部）；容器还没量出高度时
  // 退回「按宽度估算」的老算法，保证首帧与窄屏都不会是 0 高。
  const available = Math.round(host.value.clientHeight)
  const height = available > 0
    ? Math.max(160, Math.min(1200, available))
    : (image ? Math.max(320, Math.min(760, width * 0.72)) : 320)
  stage.size({ width, height })
  if (!image) return
  scale = Math.min(width / image.width, height / image.height) * zoom.value
  offsetX = (width - image.width * scale) / 2 + panX.value
  offsetY = (height - image.height * scale) / 2 + panY.value
  const layer = new Konva.Layer()
  layer.add(new Konva.Image({ image, x: offsetX, y: offsetY, width: image.width * scale, height: image.height * scale, listening: false }))
  shapes.value.forEach((shape, at) => {
    const color = colorFor(shape.label)
    const polygon = new Konva.Line({ x: offsetX, y: offsetY, points: shape.points.flat().map((coordinate) => coordinate * scale), closed: true, stroke: color, strokeWidth: at === selectedShape.value ? 4 : 3, fill: color, opacity: at === selectedShape.value ? 0.42 : 0.28 })
    polygon.on('click tap', (event) => { if (drawing.value) return; event.cancelBubble = true; selectedShape.value = at; render() })
    layer.add(polygon)
    if (at === selectedShape.value && !drawing.value) shape.points.forEach((point, pointIndex) => {
      const handle = new Konva.Circle({ x: point[0] * scale + offsetX, y: point[1] * scale + offsetY, radius: 6, fill: '#ffffff', stroke: color, strokeWidth: 2, draggable: true,
        dragBoundFunc: (position) => ({ x: Math.max(offsetX, Math.min(offsetX + image.width * scale, position.x)), y: Math.max(offsetY, Math.min(offsetY + image.height * scale, position.y)) }) })
      handle.on('click tap', (event) => { event.cancelBubble = true })
      handle.on('dragend', () => {
        const next = shapes.value.map((entry) => ({ ...entry, points: entry.points.map((vertex) => [...vertex]) }))
        next[at].points[pointIndex] = [(handle.x() - offsetX) / scale, (handle.y() - offsetY) / scale]
        shapes.value = next
        markDirty()
        render()
      })
      layer.add(handle)
    })
  })
  if (points.value.length) {
    layer.add(new Konva.Line({ x: offsetX, y: offsetY, points: points.value.flat().map((coordinate) => coordinate * scale), stroke: '#ffca3a', strokeWidth: 2, listening: false }))
    for (const point of points.value) layer.add(new Konva.Circle({ x: point[0] * scale + offsetX, y: point[1] * scale + offsetY, radius: 4, fill: '#ffca3a', listening: false }))
  }
  stage.add(layer)
}

onMounted(async () => {
  // 先读「样本」：标签栏的默认类别来自 data/labeled_dataset，读不到就退回内置四类。
  // 不 await 也能用（autoTags 有兜底），但 await 一下能让首屏标签就位。
  await loadSamples()
  await nextTick()
  stage = new Konva.Stage({ container: host.value, width: 1, height: 320 })
  stage.on('click tap', () => {
    if (!drawing.value || !image) return
    const pointer = stage.getPointerPosition()
    if (!pointer || pointer.x < offsetX || pointer.y < offsetY || pointer.x > offsetX + image.width * scale || pointer.y > offsetY + image.height * scale) return
    const point = [(pointer.x - offsetX) / scale, (pointer.y - offsetY) / scale]
    const first = points.value[0]
    if (points.value.length >= 3 && Math.hypot(pointer.x - (first[0] * scale + offsetX), pointer.y - (first[1] * scale + offsetY)) <= 14) { finishPolygon(); return }
    points.value.push(point); render()
  })
  // Ctrl + 滚轮缩放，以指针为中心；普通滚轮不缩放，避免误触。
  stage.on('wheel', (event) => {
    if (!image || !event.evt.ctrlKey) return
    event.evt.preventDefault()
    const pointer = stage.getPointerPosition()
    if (!pointer) return
    const before = { x: (pointer.x - offsetX) / scale, y: (pointer.y - offsetY) / scale }
    zoom.value = Math.max(0.2, Math.min(8, zoom.value * (event.evt.deltaY < 0 ? 1.12 : 1 / 1.12)))
    render()
    const after = { x: (pointer.x - offsetX) / scale, y: (pointer.y - offsetY) / scale }
    panX.value += (after.x - before.x) * scale
    panY.value += (after.y - before.y) * scale
    render()
  })
  stage.on('mousedown touchstart', () => {
    if (drawing.value || !image) return
    const pointer = stage.getPointerPosition()
    if (!pointer) return
    panning = true
    panStart = { x: pointer.x, y: pointer.y, px: panX.value, py: panY.value }
  })
  stage.on('mousemove touchmove', () => {
    if (!panning || !panStart) return
    const pointer = stage.getPointerPosition()
    if (!pointer) return
    panX.value = panStart.px + (pointer.x - panStart.x)
    panY.value = panStart.py + (pointer.y - panStart.y)
    render()
  })
  stage.on('mouseup touchend', () => { panning = false; panStart = null })
  observer = new ResizeObserver(render); observer.observe(host.value)
  window.addEventListener('keydown', onKeydown)
})

onBeforeUnmount(() => {
  revoke()
  observer?.disconnect()
  stage?.destroy()
  clearTimeout(toastTimer)
  window.removeEventListener('keydown', onKeydown)
})

// 关闭页面前尽量落盘一次，并**拦住一次**让用户知道还有没保存的东西。
//
// 写 JSON 走 File System Access 的异步 API，`beforeunload` 里没法 await，
// 所以这里只能「尽力而为」—— 浏览器随时可能直接丢弃页面。
// 因此额外加一道确认：dirty 时设置 returnValue，浏览器会弹「确定离开？」。
// 不这样做的话，关标签页 / 刷新就是**静默丢掉未保存的轮廓**，用户根本不知道。
window.addEventListener('beforeunload', (event) => {
  if (!dirty.value) return
  flush()
  event.preventDefault()
  event.returnValue = t('当前图有未保存的标注，离开会丢失。')
  return event.returnValue
})
</script>

<template>
  <div class="dataset-section web-annotation">
    <!-- 单列工作台：工具栏 → 快捷键 → 标签栏 → 画布 → 状态栏。
         原来的左侧悬浮标签卡片已改为画布上方的固定「标签栏」，不再盖在画布上。 -->
    <div class="anno-body">
      <div class="anno-stage">
        <!-- 工具栏：全部「图标 + 短文字」，hover 出详细 tooltip。缩放控件在底部状态栏 -->
        <div class="web-toolbar" role="toolbar" :aria-label="t('标注工具栏')">
          <div class="toolbar-group toolbar-folder">
            <button class="tool-button folder" type="button" :disabled="busy" :data-tip="t('读取文件夹内的图片，标注写回同名 JSON')" @click="pickFolder">
              <FolderOpen :size="15" />
              <span class="tool-label">{{ dirName ? t('更换文件夹') : t('选择图片文件夹') }}</span>
            </button>
          </div>
          <div class="toolbar-group">
            <button class="tool-button" type="button" :data-tip="t('上一张（A）· 切换前自动保存')" :aria-label="t('上一张')" :disabled="!hasImage || index <= 0" @click="navigate(-1)">
              <ChevronLeft :size="15" /><span class="tool-label">{{ t('上一张') }}</span>
            </button>
            <button class="tool-button" type="button" :data-tip="t('下一张（D）· 切换前自动保存')" :aria-label="t('下一张')" :disabled="!hasImage || index >= total - 1" @click="navigate(1)">
              <ChevronRight :size="15" /><span class="tool-label">{{ t('下一张') }}</span>
            </button>
            <!-- 显式保存。自动保存只挂在「切图 / 换文件夹 / 关页面」三处，
                 而只有一张图的文件夹永远不会切图（上下张双双禁用）——
                 于是画完没有任何入口把 JSON 写下去，换个文件夹改动就丢了。 -->
            <button class="tool-button" type="button" :class="{ on: dirty }" :data-tip="t('保存当前图（Ctrl+S）：把多边形写入同名 JSON')" :aria-label="t('保存')" :disabled="!hasImage" @click="saveNow">
              <Save :size="15" /><span class="tool-label">{{ t('保存') }}</span>
            </button>
          </div>
          <div class="toolbar-group">
            <button class="tool-button" type="button" :class="{ on: drawing }" :data-tip="t('画框（W）：逐点点击，点回起点闭合')" :aria-label="t('画框')" :disabled="!hasImage" @click="startDraw">
              <Pencil :size="15" /><span class="tool-label">{{ t('画框') }}</span>
            </button>
            <button class="tool-button" type="button" :data-tip="t('确认：闭合当前多边形')" :aria-label="t('确认')" :disabled="points.length < 3" @click="finishPolygon">
              <Check :size="15" /><span class="tool-label">{{ t('确认') }}</span>
            </button>
            <button class="tool-button" type="button" :data-tip="t('撤销上一步（顶点或整个框）')" :aria-label="t('撤销')" :disabled="!points.length && !undoStack.length" @click="undoEdit">
              <Undo2 :size="15" /><span class="tool-label">{{ t('撤销') }}</span>
            </button>
            <button class="tool-button" type="button" :data-tip="t('取消当前正在画的多边形')" :aria-label="t('取消')" :disabled="!drawing && !points.length" @click="cancelDraw">
              <X :size="15" /><span class="tool-label">{{ t('取消') }}</span>
            </button>
          </div>
          <div class="toolbar-group toolbar-danger">
            <button class="tool-button danger" type="button" :data-tip="t('删除选中的多边形')" :aria-label="t('删除')" :disabled="selectedShape < 0" @click="deleteShape">
              <Trash2 :size="15" /><span class="tool-label">{{ t('删除') }}</span>
            </button>
          </div>
          <span v-if="dirName" class="toolbar-file" :title="currentImage?.name">{{ currentImage?.name }}<span v-if="dirty" class="dirty-dot" :title="t('有未落盘的改动')">·</span></span>
        </div>

        <!-- 快捷键提示：可收起面板，放在工具栏下方 -->
        <div class="hints-panel" :class="{ folded: !hintsOpen }">
          <button class="hints-toggle" type="button" :aria-expanded="hintsOpen" @click="toggleHints">
            <Keyboard :size="13" />
            <span>{{ t('快捷键') }}</span>
            <component :is="hintsOpen ? ChevronUp : ChevronDown" :size="13" class="hints-caret" />
          </button>
          <p v-if="hintsOpen" class="hints-text">
            <kbd>W</kbd> {{ t('画框') }}<span class="hints-sep">｜</span><kbd>A</kbd>/<kbd>D</kbd> {{ t('上/下一张') }}<span class="hints-sep">｜</span><kbd>Ctrl</kbd> + {{ t('滚轮缩放') }}<span class="hints-sep">｜</span>{{ t('拖拽平移') }}<span class="hints-sep">｜</span>{{ t('点击首点闭合') }}
          </p>
        </div>
        <!-- 标签栏：画布上方的固定模块（不是浮层）。
             左对齐、无强阴影，标题固定不动，标签横向排列。 -->
        <div class="tag-bar">
          <div class="tag-bar-head">
            <span class="tag-bar-title">{{ t('标签') }}</span>
            <button class="tag-bar-manage" type="button" :title="t('管理标签')" :aria-label="t('管理标签')" @click="manageOpen = true"><Settings2 :size="13" />{{ t('管理') }}</button>
            <!-- 刷新：重读「样本」对应的文件夹（data/labeled_dataset）。
                 归档一批新数据后点一下，新作物立刻进标签栏，不用刷新整页。 -->
            <button
              class="tag-bar-manage tag-bar-refresh"
              type="button"
              :disabled="samplesLoading"
              :title="samplesRoot ? t('重新读取 {root}', { root: samplesRoot }) : t('重新读取样本文件夹')"
              :aria-label="t('重新读取样本')"
              @click="refreshSamples"
            ><RefreshCw :size="13" :class="{ spin: samplesLoading }" />{{ t('刷新') }}</button>
            <span class="tag-bar-status">
              <span>{{ t('当前') }} <strong>{{ label }}{{ displayNameOf(label) ? ` · ${displayNameOf(label)}` : '' }}</strong></span>
              <span class="tag-bar-sep">｜</span>
              <span>{{ t('本次待标') }} <strong>{{ annotatedCount }} / {{ total }}</strong></span>
            </span>
          </div>

          <!-- 横向标签选择栏：新画的框都用当前选中的标签 -->
          <div class="tag-bar-chips" role="group" :aria-label="t('标签选择')">
            <button
              v-for="name in tags"
              :key="name"
              type="button"
              class="tag-chip"
              :class="{ active: label === name }"
              :aria-pressed="label === name"
              :title="`${name}${displayNameOf(name) ? ' · ' + displayNameOf(name) : ''}`"
              @click="label = name"
            >
              <span class="chip-dot" :style="{ backgroundColor: colorFor(name) }"></span>
              <strong class="chip-code">{{ name }}</strong>
              <span v-if="displayNameOf(name)" class="chip-name">{{ displayNameOf(name) }}</span>
            </button>
          </div>

          <!-- 文件条：有图片时是横向文件列表，没图片时是一行浅灰辅助文字（不悬浮在画布上） -->
          <div v-if="images.length" class="tag-bar-files">
            <button
              v-for="item in images"
              :key="item.path"
              type="button"
              class="file-chip"
              :class="{ active: currentImage && currentImage.path === item.path }"
              :title="item.path"
              @click="jumpTo(item)"
            >
              <span class="image-dot" :class="{ missing: !annotated.has(item.path) }"></span>
              <span class="image-name">{{ item.name }}</span>
            </button>
          </div>
          <p v-else class="tag-bar-hint">
            {{ t('还没有图片，') }}<button class="link-button" type="button" :disabled="busy" @click="pickFolder">{{ t('选择图片文件夹') }}</button>
          </p>
        </div>

        <!-- 画布 -->
        <div
          class="canvas-wrap"
          :class="{ dropping: dragging }"
          @dragover="onDragOver"
          @dragenter="onDragOver"
          @dragleave="onDragLeave"
          @drop="onDrop"
        >
          <div class="canvas-top-deco" aria-hidden="true"></div>
          <div ref="host" class="web-canvas" :class="{ drawing, panning: hasImage && !drawing }" :aria-label="t('多边形标注画布')"></div>

          <!-- 空白引导：分层文案 + 主按钮 + 拖拽提示 -->
          <div v-if="!dirName" class="canvas-empty">
            <span class="empty-icon"><FolderOpen :size="30" :stroke-width="1.6" /></span>
            <strong class="empty-title">{{ t('选择图片文件夹') }}</strong>
            <p class="empty-desc">{{ t('读取文件夹内图片，标注自动生成同名 JSON，兼容 LabelMe 与数据集流程') }}</p>
            <p class="empty-tip">{{ t('推荐单文件夹存放同批次作物样本') }}</p>
            <button class="empty-cta" type="button" :disabled="busy" @click="pickFolder">
              <FolderOpen :size="17" /><span>{{ t('选择图片文件夹') }}</span>
            </button>
            <p class="empty-drop">{{ t('也可以把文件夹直接拖到这里') }}</p>
          </div>

          <div v-else-if="!hasImage" class="canvas-empty"><strong class="empty-title">{{ t('正在读取图片…') }}</strong></div>

          <!-- 拖拽高亮 -->
          <div v-if="dragging" class="canvas-drop-hint">
            <FolderUp :size="26" :stroke-width="1.7" />
            <strong>{{ t('松开即可加载这个文件夹') }}</strong>
            <span>{{ t('标注会写回其中的同名 JSON') }}</span>
          </div>
        </div>

        <!-- 底部状态栏：序号 / 已标注框 / 缩放（缩放控件统一放在这里） -->
        <div class="canvas-status" role="status" :aria-label="t('画布状态')">
          <span class="status-item">{{ t('当前：') }}<strong>{{ hasImage ? `${index + 1} / ${total}` : `— / ${total || 0}` }}</strong></span>
          <span class="status-sep">｜</span>
          <span class="status-item">{{ t('已标注框：') }}<strong>{{ shapeCount }}</strong></span>
          <span class="status-sep">｜</span>
          <span class="status-item">{{ t('缩放：') }}<strong>{{ zoomPercent }}</strong></span>
          <div class="status-zoom">
            <button class="status-zoom-button" type="button" :data-tip="t('缩小')" :aria-label="t('缩小')" :disabled="!hasImage" @click="zoomBy(1 / 1.2)"><ZoomOut :size="14" /></button>
            <button class="status-zoom-button" type="button" :data-tip="t('放大')" :aria-label="t('放大')" :disabled="!hasImage" @click="zoomBy(1.2)"><ZoomIn :size="14" /></button>
            <button class="status-zoom-button" type="button" :data-tip="t('重置视图（100%）')" :aria-label="t('重置视图')" :disabled="!hasImage" @click="zoom = 1; panX = 0; panY = 0; render()"><Maximize2 :size="14" /></button>
          </div>
        </div>
      </div>
    </div>

    <!-- 标签管理 -->
    <div v-if="manageOpen" class="anno-dialog-backdrop" role="presentation" @click.self="manageOpen = false">
      <section class="anno-dialog" role="dialog" aria-modal="true" aria-labelledby="manage-title">
        <h4 id="manage-title">{{ t('管理标签') }}</h4>
        <p class="dialog-message">{{ t('缩写用于写进 JSON 的 label；中文名只在这里显示，可以自己填。内置作物不可删除。') }}</p>
        <div class="tag-manage-list">
          <div v-for="name in tags" :key="name" class="tag-manage-line">
            <span class="label-dot" :style="{ backgroundColor: colorFor(name) }"></span>
            <strong class="tag-code">{{ name }}</strong>
            <input
              v-if="!autoTags.includes(name)"
              class="tag-name-input"
              :value="nameOfTag(name)"
              maxlength="20"
              :placeholder="t('填中文名')"
              :aria-label="`${name} ${t('的显示名')}`"
              @change="setTagName(name, $event.target.value)"
            />
            <span v-else class="tag-sub">{{ displayNameOf(name) }}</span>
            <button v-if="!autoTags.includes(name)" class="tag-remove" type="button" :aria-label="t('删除标签 {name}', { name })" @click="removeTag(name)"><Trash2 :size="13" /></button>
            <span v-else class="tag-builtin">{{ t('内置') }}</span>
          </div>
        </div>
        <div class="tag-add-row">
          <label class="compact-input tag-add-code">{{ t('缩写') }}<input v-model="newTag" maxlength="40" :placeholder="t('如 ym')" @keydown.enter.prevent="addTag" /></label>
          <label class="compact-input tag-add-name">{{ t('中文名（可选）') }}<input v-model="newTagName" maxlength="20" :placeholder="t('如 玉米')" @keydown.enter.prevent="addTag" /></label>
          <button class="primary-button" type="button" :disabled="!newTag.trim()" @click="addTag"><Plus :size="15" />{{ t('添加') }}</button>
        </div>
        <div class="anno-dialog-actions">
          <button class="outline-button" type="button" @click="manageOpen = false">{{ t('关闭') }}</button>
        </div>
      </section>
    </div>

    <!-- 危险操作确认 -->
    <div v-if="confirmState" class="anno-dialog-backdrop" role="presentation">
      <section class="anno-dialog" role="alertdialog" aria-modal="true">
        <h4 class="dialog-warn"><AlertTriangle :size="16" />{{ confirmState.title }}</h4>
        <p class="dialog-message">{{ confirmState.message }}</p>
        <div class="anno-dialog-actions">
          <button class="outline-button" type="button" @click="confirmState = null">{{ t('取消') }}</button>
          <button class="danger-button" type="button" @click="runConfirm">{{ confirmState.confirmText }}</button>
        </div>
      </section>
    </div>

    <transition name="toast">
      <div v-if="toast" class="anno-toast" :class="toast.tone" role="status">{{ toast.text }}</div>
    </transition>
  </div>
</template>

<style scoped>
.web-annotation { display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; min-width: 0; }

/* ── 左侧标签栏 + 右侧画布 ── */
/* 单列：标签栏在画布上方，不再占左栏 */
.anno-body { display: grid; grid-template-columns: minmax(0, 1fr); align-items: start; }

/* ── 标签栏：固定模块，不是浮层 ──
   浅底、细边框、无投影。标题在左侧固定不动，标签横向排列，状态在右侧。 */
.tag-bar {
  display: grid; gap: 8px;
  padding: 9px 11px;
  border: 1px solid #e7eee2;
  border-radius: 9px;
  background: #fafcf8;
}
.tag-bar-head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.tag-bar-title { font-size: 11px; font-weight: 700; color: #4c6b53; letter-spacing: .02em; }
.tag-bar-manage {
  display: inline-flex; align-items: center; gap: 4px;
  padding: 2px 8px; border: 1px solid #e2ead9; border-radius: 999px;
  background: transparent; color: #7b8b74; font-size: 10px; font-weight: 600; cursor: pointer;
  transition: background .14s ease, border-color .14s ease, color .14s ease;
}
.tag-bar-manage:hover { background: #eef5e8; border-color: #cadcc0; color: var(--forest); }
/* 刷新按钮：重读「样本」文件夹。转圈动画与别处一致，用同一个 .spin 类。 */
.tag-bar-refresh:disabled { opacity: .55; cursor: progress; }
.tag-bar-refresh .spin { animation: tag-bar-spin .9s linear infinite; }
@keyframes tag-bar-spin { to { transform: rotate(360deg); } }
.tag-bar-status { margin-left: auto; display: inline-flex; align-items: center; gap: 6px; font-size: 10px; color: #8a9789; font-variant-numeric: tabular-nums; }
.tag-bar-status strong { color: #40614a; font-weight: 700; }
.tag-bar-sep { color: #cdd8c8; }

/* 横向标签选择栏 */
.tag-bar-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.tag-chip {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 5px 11px;
  border: 1px solid #e2ead9; border-radius: 999px;
  background: #fff; color: #5f7a68;
  font-size: 11px; cursor: pointer;
  /* 英文名比中文长（Cucumber / Cabbage），不允许在芯片内部折行 ——
     否则「HG / Cucumber」会变成两行，把整排标签栏撑高、行高参差。 */
  white-space: nowrap;
  transition: background .14s ease, border-color .14s ease, color .14s ease;
}
.tag-chip:hover { border-color: #c6ddb8; background: #f4f9ef; color: var(--forest); }
/* 选中：主绿色浅填充 + 加粗，底色一眼可辨 */
.tag-chip.active { background: rgba(78, 124, 92, .14); border-color: #9cc189; color: var(--forest); font-weight: 700; }
.tag-chip.active .chip-code { color: var(--forest); }
.chip-dot { flex: none; width: 8px; height: 8px; border-radius: 50%; border: 1px solid rgba(0, 0, 0, .12); }
.chip-code { font-size: 11px; font-weight: 700; color: #45604e; }
.chip-name { font-size: 10px; color: #8d9a8b; }
.tag-chip.active .chip-name { color: #5d7f60; }

/* 文件条：横向排列，超出滚动 */
.tag-bar-files { display: flex; gap: 4px; overflow-x: auto; padding-bottom: 2px; scrollbar-width: thin; scrollbar-color: #cdd8c8 transparent; }
.file-chip {
  display: inline-flex; align-items: center; gap: 5px;
  flex: none; max-width: 220px;
  padding: 3px 9px; border: 1px solid transparent; border-radius: 6px;
  background: transparent; color: #7b8b74; font-size: 10px; text-align: left; cursor: pointer;
  transition: background .14s ease, color .14s ease;
}
.file-chip:hover { background: #eff5e9; color: var(--forest); }
.file-chip.active { background: rgba(78, 124, 92, .12); color: var(--forest); font-weight: 700; }
/* 空状态：轻灰辅助文字，与标签栏同属一个模块 */
.tag-bar-hint { margin: 0; font-size: 10.5px; line-height: 1.6; color: #a5b2a4; }
.tag-bar-hint .link-button { padding: 0; border: 0; background: transparent; color: #7d9a7c; font-size: 10.5px; font-weight: 600; text-decoration: underline; cursor: pointer; }
.tag-bar-hint .link-button:hover { color: var(--forest); }
.tag-bar-hint .link-button:disabled { opacity: .5; cursor: not-allowed; }

.image-dot { flex: none; width: 5px; height: 5px; border-radius: 50%; background: #6c9563; }
.image-dot.missing { background: #d3b06a; }
.image-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* 整个标注区是一个干净的浅底工作台：不铺页面那层叶子底图，
   避免背景纹理和标注样本混在一起看不清。 */
.anno-stage { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; min-width: 0; padding: 10px; border-radius: 14px; background: #f5f8f1; }
.label-dot { flex: none; width: 10px; height: 10px; border-radius: 50%; border: 1px solid rgba(0, 0, 0, .14); }
.anno-icon-button { display: grid; place-items: center; width: 26px; height: 26px; border: 1px solid #d7e1d0; border-radius: 7px; background: #fff; color: #5f7a68; cursor: pointer; transition: background .16s ease, color .16s ease, border-color .16s ease; }
.anno-icon-button:hover { background: #eff6ea; border-color: #a9c79c; color: var(--forest); }

/* ── 工具栏：图标 + 短文字 ── */
.web-toolbar { position: relative; display: flex; align-items: center; flex-wrap: wrap; gap: 6px; padding: 7px 9px; border: 1px solid #e4ebdd; border-radius: 10px; background: #fbfdf8; }
.toolbar-group { display: flex; align-items: center; gap: 2px; }
.toolbar-group + .toolbar-group { padding-left: 8px; margin-left: 2px; border-left: 1px solid #e8eee1; }
/* 文件夹入口：换文件夹改成图标 + 文字后不再需要长宽限制，名字交给 title */
.toolbar-folder { min-width: 0; }
.tool-button {
  position: relative; display: inline-flex; align-items: center; gap: 6px;
  min-height: 32px; padding: 0 10px;
  border: 1px solid transparent; border-radius: 7px; background: transparent;
  color: #4d6a57; font-size: 11px; font-weight: 600; white-space: nowrap;
  cursor: pointer; transition: background .14s ease, color .14s ease, border-color .14s ease;
}
.tool-button:hover:not(:disabled) { background: #eaf2e2; color: var(--forest); }
.tool-button.on { background: #dcecd0; border-color: #a9c79c; color: var(--forest); }
.tool-button:disabled { opacity: .34; cursor: not-allowed; }
.tool-button.danger:hover:not(:disabled) { background: #fbeae5; color: #a84b39; }
/* 文件夹按钮稍强一档：它是这一屏的主要入口 */
.tool-button.folder { border-color: #d7e1d0; background: #fff; color: #34503c; font-weight: 700; }
.tool-button.folder:hover:not(:disabled) { background: #eff6ea; border-color: #a9c79c; }
.tool-button.folder > svg { color: #6f9a6a; }
.tool-label { line-height: 1; }
/* 工具栏 tooltip：主说明在 data-tip，hover 显示 */
.tool-button[data-tip]::after {
  content: attr(data-tip);
  position: absolute; bottom: calc(100% + 8px); left: 50%; transform: translateX(-50%);
  padding: 5px 9px; border-radius: 6px;
  background: rgba(33, 51, 40, .95); color: #fff;
  font-size: 10px; font-weight: 500; line-height: 1.4; white-space: nowrap;
  opacity: 0; pointer-events: none; transition: opacity .14s ease, transform .14s ease; z-index: 30;
}
.tool-button[data-tip]:hover::after, .tool-button[data-tip]:focus-visible::after { opacity: 1; transform: translateX(-50%) translateY(-1px); }
.toolbar-file { margin-left: auto; min-width: 0; max-width: 260px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 10px; color: #a2ada1; }
.dirty-dot { margin-left: 6px; color: #b7893b; font-weight: 700; }

/* ── 快捷键提示：可收起面板 ── */
.hints-panel { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; padding: 6px 10px; border: 1px solid #e8eee1; border-radius: 8px; background: #f8fbf5; }
.hints-panel.folded { padding: 4px 10px; }
.hints-toggle { display: inline-flex; align-items: center; gap: 6px; padding: 2px 0; border: 0; background: transparent; color: #5d7455; font-size: 10px; font-weight: 700; cursor: pointer; }
.hints-toggle:hover { color: var(--forest); }
.hints-toggle > svg { color: #8aa287; }
.hints-text { margin: 0; display: flex; flex-wrap: wrap; align-items: center; gap: 5px; font-size: 10px; line-height: 1.8; color: #71836a; }
.hints-text kbd { display: inline-block; min-width: 16px; padding: 1px 5px; border: 1px solid #dde6d5; border-bottom-width: 2px; border-radius: 4px; background: #fff; color: #40584a; font-family: inherit; font-size: 9px; font-weight: 700; text-align: center; }
.hints-sep { margin: 0 4px; color: #c3cfbd; }

/* ── 画布 ── */
.canvas-wrap { position: relative; border: 1px solid #e4ebdd; border-radius: 10px; background: #fbfcfa; overflow: hidden; }
/* 顶部仅保留一条极淡的装饰渐变，不再铺大面积图片 */
.canvas-top-deco { position: absolute; inset: 0 0 auto; height: 96px; pointer-events: none; background: linear-gradient(180deg, rgba(112, 155, 106, .09), rgba(112, 155, 106, 0)); }
/* 画布本体：极浅纯色 + 低噪淡纹理（1px 细点），避免与标注样本混淆 */
.web-canvas {
  position: relative;
  width: 100%; min-height: 320px; border-radius: 10px;
  background-color: #fcfdfb;
  background-image: radial-gradient(rgba(112, 140, 106, .055) 1px, transparent 1px);
  background-size: 12px 12px;
  touch-action: none;
}
.web-canvas.panning { cursor: grab; }
.web-canvas.drawing { cursor: crosshair; }

/* 空白引导：大标题 / 辅助说明 / 小字提示 / 主按钮 / 拖拽提示，自上而下分层 */
.canvas-empty {
  position: absolute; inset: 0; display: grid; align-content: center; justify-items: center;
  gap: 0; padding: 32px 24px; border-radius: 10px;
  background: #fcfdfb; text-align: center;
}
.empty-icon { display: grid; place-items: center; width: 62px; height: 62px; margin-bottom: 18px; border: 1px solid #dde8d5; border-radius: 16px; background: #f4f9ef; color: #79a06d; }
.empty-title { font-size: 20px; font-weight: 700; color: #34503c; letter-spacing: .01em; }
.empty-desc { margin: 10px 0 0; max-width: 420px; font-size: 12px; line-height: 1.75; color: #6d8070; }
.empty-tip { margin: 8px 0 0; font-size: 10.5px; line-height: 1.6; color: #9aa89a; }
.empty-cta {
  display: inline-flex; align-items: center; gap: 9px; margin-top: 22px;
  min-height: 46px; padding: 0 26px;
  border: 1px solid #4e7c5c; border-radius: 999px;
  background: #4e7c5c; color: #fff;
  font-size: 13.5px; font-weight: 700; cursor: pointer;
  box-shadow: 0 6px 18px -6px rgba(47, 91, 67, .5);
  transition: background .16s ease, box-shadow .16s ease, transform .16s ease;
}
.empty-cta:hover:not(:disabled) { background: #3f6b4d; box-shadow: 0 10px 24px -8px rgba(47, 91, 67, .55); transform: translateY(-1px); }
.empty-cta:disabled { opacity: .6; cursor: not-allowed; }
.empty-drop { margin: 14px 0 0; font-size: 10.5px; color: #a5b2a4; }

/* 拖拽高亮：整块盖住画布（含下面的空白引导），避免两层文字叠在一起 */
.canvas-wrap.dropping { border-color: #8fb884; box-shadow: 0 0 0 3px rgba(143, 184, 132, .18); }
.canvas-drop-hint {
  position: absolute; inset: 0; display: grid; align-content: center; justify-items: center; gap: 8px;
  border-radius: 10px; background: #f4faef;
  border: 2px dashed #8fb884; color: #4d6a57; pointer-events: none;
}
.canvas-drop-hint > svg { color: #6f9a6a; }
.canvas-drop-hint strong { font-size: 14px; }
.canvas-drop-hint span { font-size: 11px; color: #8a9789; }

/* ── 底部状态栏 ── */
.canvas-status { display: flex; align-items: center; flex-wrap: wrap; gap: 4px; padding: 7px 12px; border: 1px solid #e4ebdd; border-radius: 10px; background: #fbfdf8; font-size: 11px; color: #7b8b74; }
.status-item strong { color: #34503c; font-weight: 700; font-variant-numeric: tabular-nums; }
.status-sep { color: #c3cfbd; margin: 0 6px; }
.status-zoom { display: flex; align-items: center; gap: 2px; margin-left: auto; }
.status-zoom-button { position: relative; display: grid; place-items: center; width: 26px; height: 26px; border: 1px solid transparent; border-radius: 6px; background: transparent; color: #5f7a68; cursor: pointer; transition: background .14s ease, color .14s ease; }
.status-zoom-button:hover:not(:disabled) { background: #eaf2e2; color: var(--forest); }
.status-zoom-button:disabled { opacity: .34; cursor: not-allowed; }
.status-zoom-button[data-tip]::after {
  content: attr(data-tip);
  position: absolute; bottom: calc(100% + 8px); right: 0;
  padding: 5px 9px; border-radius: 6px;
  background: rgba(33, 51, 40, .95); color: #fff;
  font-size: 10px; font-weight: 500; line-height: 1.4; white-space: nowrap;
  opacity: 0; pointer-events: none; transition: opacity .14s ease; z-index: 30;
}
.status-zoom-button[data-tip]:hover::after { opacity: 1; }
.web-confirm { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; }
.danger-ghost { border-color: #e8cfc7; color: #a8543f; }
.danger-ghost:hover { background: #fbeae5; border-color: #d9b2a5; }

/* ── 标签管理 ── */
.tag-manage-list { display: grid; gap: 2px; max-height: 240px; overflow-y: auto; padding: 4px; border: 1px solid #e8eee1; border-radius: 10px; background: #fbfdf8; scrollbar-width: thin; scrollbar-color: #c3d1bb transparent; }
.tag-manage-line { display: flex; align-items: center; gap: 9px; padding: 6px 8px; border-radius: 7px; font-size: 12px; color: #34503c; }
.tag-manage-line:hover { background: #f1f6ec; }
.tag-manage-line strong { font-size: 12px; }
.tag-code { flex: none; min-width: 34px; }
/* 自定义标签的中文名就地可改 */
.tag-name-input { flex: 1 1 auto; min-width: 80px; height: 28px; padding: 0 8px; border: 1px solid #d7e1d0; border-radius: 7px; background: #fff; color: #3f5747; font-size: 11px; }
.tag-name-input::placeholder { color: #adb8ab; }
.tag-name-input:focus { border-color: #8fb884; box-shadow: 0 0 0 3px rgba(143, 184, 132, .16); outline: none; }
.tag-sub { font-size: 10px; color: #8d9a8b; }
.tag-builtin { margin-left: auto; font-size: 9px; color: #a3afa8; }
.tag-remove { display: grid; place-items: center; margin-left: auto; flex: none; width: 22px; height: 22px; border: 0; border-radius: 6px; background: transparent; color: #a8543f; cursor: pointer; }
.tag-remove:hover { background: #fbeae5; }
.tag-add-row { display: flex; align-items: flex-end; gap: 10px; flex-wrap: wrap; }
.tag-add-row .compact-input { flex: 1 1 120px; min-width: 0; }
.tag-add-code { flex: 0 1 130px !important; }
.tag-add-row .primary-button { flex: none; }

/* ── 弹窗 / toast ── */
.anno-dialog-backdrop { position: fixed; inset: 0; z-index: 1000; display: grid; place-items: center; padding: 20px; background: rgba(12, 28, 22, .42); }
.anno-dialog { width: min(420px, 100%); display: grid; gap: 14px; padding: 22px; border-radius: 14px; background: #fff; border: 1px solid #e0e8d8; box-shadow: 0 24px 60px rgba(20, 40, 28, .28); }
.anno-dialog h4 { display: flex; align-items: center; gap: 8px; margin: 0; font-size: 14px; color: var(--forest); }
.anno-dialog h4.dialog-warn { color: #a8543f; }
.dialog-message { margin: 0; font-size: 12px; line-height: 1.75; color: #5f7266; }
.anno-dialog-actions { display: flex; justify-content: flex-end; gap: 10px; }
.danger-button { min-height: 37px; padding: 9px 16px; border: 1px solid #b4573f; border-radius: 999px; background: #b4573f; color: #fff; font-size: 12px; font-weight: 700; }
.danger-button:hover { background: #9d4934; border-color: #9d4934; }
.anno-toast { position: fixed; left: 50%; bottom: 28px; transform: translateX(-50%); z-index: 1100; max-width: min(560px, 90vw); padding: 11px 18px; border-radius: 999px; background: rgba(35, 56, 43, .95); color: #fff; font-size: 12px; line-height: 1.5; box-shadow: 0 12px 32px rgba(20, 40, 28, .3); }
.anno-toast.error { background: rgba(150, 62, 45, .96); }
.anno-toast.warn { background: rgba(140, 104, 38, .96); }
.toast-enter-active, .toast-leave-active { transition: opacity .2s ease, transform .2s ease; }
.toast-enter-from, .toast-leave-to { opacity: 0; transform: translateX(-50%) translateY(8px); }
</style>
