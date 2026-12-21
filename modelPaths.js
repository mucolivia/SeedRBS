// data/model 与 data/run 的路径解析。
//
// 两套布局：
//   · 迁移/归档包：data/model/<扁平名>/{weights/*.pt, run.json}   扁平名由原始路径推导
//   · 训练批次：  data/run/runNN/<阶段>[/seed_N]/{weights/*.pt, run.json}
//
// 旧代码里大量使用「迁移前的相对路径」（如 过程结果/CIL_20260910/runs_d/d8_lws20/...），
// 因此这里提供按原始路径反查实际位置的解析，并在内存中建立索引。

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, relative, resolve, sep } from 'node:path'

export function modelRoot(root) {
  return join(root, 'data', 'model')
}

export function runRoot(root) {
  return join(root, 'data', 'run')
}

export function flatRunName(relativePath) {
  const parts = relativePath.replace(/\\/g, '/').split('/').filter(Boolean)
  if (parts[0] === '过程结果') parts.shift()
  if (parts[0] === 'CIL_20260910' && parts[1] === 'runs') parts.splice(0, 2)
  const base = parts.join('__').replace(/[\\/:*?"<>|]/g, '_') || 'run'
  if (base.length <= 90) return base
  return `${base.slice(0, 83)}_${createHash('sha1').update(base).digest('hex').slice(0, 6)}`
}

// 把路径规范成「运行目录」的键：去掉 weights/xxx.pt、去掉 ../ 前缀、统一斜杠。
function runKeyOf(value) {
  return value
    .replace(/\\/g, '/')
    .replace(/\/+(weights|checkpoints)\/[^/]+$/i, '')
    .replace(/^\.\.\//, '')
    .replace(/\/+$/, '')
}

const indexCache = new Map()

// 扫描 data/model 与 data/run，建立 sourceRun / runPath → 实际目录 的索引。
function buildIndex(root) {
  const cached = indexCache.get(root)
  if (cached) return cached
  const index = new Map()
  const record = (folder) => {
    const file = join(folder, 'run.json')
    if (!existsSync(file)) return
    try {
      const data = JSON.parse(readFileSync(file, 'utf8'))
      for (const key of [data?.sourceRun, data?.runPath]) {
        if (typeof key === 'string' && key.trim()) index.set(runKeyOf(key), folder)
      }
    } catch { /* 忽略损坏的 run.json */ }
  }
  const walk = (folder, depth) => {
    if (!existsSync(folder) || depth > 5) return
    let entries
    try { entries = readdirSync(folder, { withFileTypes: true }) } catch { return }
    if (entries.some((entry) => entry.name === 'weights' && entry.isDirectory())) { record(folder); return }
    for (const entry of entries) if (entry.isDirectory()) walk(join(folder, entry.name), depth + 1)
  }
  walk(modelRoot(root), 0)
  walk(runRoot(root), 0)
  indexCache.set(root, index)
  return index
}

// 清空索引缓存（测试或大批量文件变动后调用）。
export function resetModelPathIndex() {
  indexCache.clear()
}

// 把「原始相对路径」解析为当前实际运行目录；找不到返回 null。
export function resolveModelRun(root, relativePath) {
  if (typeof relativePath !== 'string' || !relativePath.trim()) return null
  const direct = resolve(root, relativePath)
  if (existsSync(direct)) {
    if (statSync(direct).isFile()) {
      const parent = resolve(direct, '..')
      return ['weights', 'checkpoints'].includes(parent.split(sep).at(-1).toLowerCase()) ? resolve(parent, '..') : parent
    }
    return direct
  }
  const key = runKeyOf(relativePath)
  const flat = join(modelRoot(root), flatRunName(key))
  if (existsSync(flat)) return flat
  const indexed = buildIndex(root).get(key)
  return indexed && existsSync(indexed) ? indexed : null
}

// 运行目录下的某个权重文件路径。
export function modelWeightsPath(root, relativePath) {
  const run = resolveModelRun(root, relativePath)
  if (!run) return null
  const file = relativePath.replace(/\\/g, '/').split('/').at(-1)
  const candidate = join(run, 'weights', file)
  return existsSync(candidate) ? candidate : null
}

// 相对工作区的展示用路径。
export function relativeModelPath(root, absolute) {
  return relative(root, absolute).split(sep).join('/')
}
