import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, copyFileSync } from 'node:fs'
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import { labelMeToYolo, remapSingleClassYolo } from './src/datasetTools.js'

export const classes = ['GL', 'FQ', 'HL', 'HG']
const splits = ['train', 'val', 'test']
const imagePattern = /\.(jpg|jpeg|png|webp)$/i

export function inside(root, path) {
  const rel = relative(root, path)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

export function inspectSource(root, input, newClass) {
  if (typeof input !== 'string' || !input.trim() || isAbsolute(input)) throw new Error('请输入工作区内相对路径')
  const folder = resolve(root, input)
  if (!inside(root, folder) || !existsSync(folder) || !statSync(folder).isDirectory()) throw new Error('未找到工作区内源目录')
  if (!inside(realpathSync(root), realpathSync(folder))) throw new Error('源目录不能通过链接指向工作区以外')
  if (['data', 'generated_datasets', 'test_sets_gl_fq_hl_hg_20260904', 'test_sets_gl_fq_hl_hg_20260906_retake'].some((name) => folder === resolve(root, name) || inside(resolve(root, name), folder))) throw new Error('不能从已有划分、生成集或冻结测试集再次划分')
  const entries = readdirSync(folder, { withFileTypes: true })
  if (entries.some((entry) => entry.isDirectory() && splits.includes(entry.name.toLowerCase()))) throw new Error('源目录已有 train/val/test 子目录，请选择未划分原始数据')
  const imagesDir = entries.some((entry) => entry.isDirectory() && entry.name === 'images') ? join(folder, 'images') : folder
  const labelsDir = entries.some((entry) => entry.isDirectory() && entry.name === 'labels') ? join(folder, 'labels') : folder
  if (![imagesDir, labelsDir].every((path) => inside(realpathSync(root), realpathSync(path)))) throw new Error('图片或标注目录不能指向工作区以外')
  const images = readdirSync(imagesDir, { withFileTypes: true }).filter((entry) => entry.isFile() && imagePattern.test(entry.name))
  if (!images.length) throw new Error('源目录没有图片')
  const labels = readdirSync(labelsDir, { withFileTypes: true }).filter((entry) => entry.isFile() && /\.(json|txt)$/i.test(entry.name))
  const labelMap = new Map()
  for (const entry of labels) {
    const stem = entry.name.slice(0, -extname(entry.name).length).toLowerCase()
    if (labelMap.has(stem)) throw new Error(`同名标注不唯一：${stem}`)
    labelMap.set(stem, join(labelsDir, entry.name))
  }
  const seen = new Set()
  const samples = images.map((entry) => {
    const stem = entry.name.slice(0, -extname(entry.name).length)
    if (seen.has(stem.toLowerCase())) throw new Error(`重复图片名：${stem}`)
    seen.add(stem.toLowerCase())
    const label = labelMap.get(stem.toLowerCase())
    if (!label) throw new Error(`图片缺少同名标注：${entry.name}`)
    const crop = newClass || classes.find((name) => stem.toUpperCase().startsWith(name) && !/[A-Z]/.test(stem[name.length] ?? ''))
    if (!crop) throw new Error(`无法从图片名识别 GL/FQ/HL/HG 类别：${entry.name}`)
    return { crop, name: entry.name, image: join(imagesDir, entry.name), label }
  })
  return { folder, samples }
}

export function splitSamples(samples, ratios, seed) {
  if (!Array.isArray(ratios) || ratios.length !== 3 || ratios.some((value) => !Number.isFinite(value) || value <= 0)) throw new Error('train/val/test 比例必须为正数')
  if (!Number.isInteger(seed) || seed < 0 || seed > 4294967295) throw new Error('随机种子须为 0 到 4294967295 的整数')
  let state = seed >>> 0
  const random = () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 4294967296)
  const result = Object.fromEntries(splits.map((split) => [split, []]))
  for (const crop of [...new Set(samples.map((sample) => sample.crop))]) {
    const pool = samples.filter((sample) => sample.crop === crop).sort((a, b) => a.name.localeCompare(b.name))
    for (let index = pool.length - 1; index > 0; index--) {
      const target = Math.floor(random() * (index + 1))
      ;[pool[index], pool[target]] = [pool[target], pool[index]]
    }
    const expected = ratios.map((ratio) => pool.length * ratio / ratios.reduce((sum, value) => sum + value, 0))
    const counts = expected.map(Math.floor)
    const order = [0, 1, 2].sort((a, b) => (expected[b] % 1) - (expected[a] % 1) || a - b)
    for (let index = 0; index < pool.length - counts.reduce((sum, value) => sum + value, 0); index++) counts[order[index]]++
    let start = 0
    splits.forEach((split, index) => { result[split].push(...pool.slice(start, start + counts[index])); start += counts[index] })
  }
  if (!result.train.length || !result.val.length || !result.test.length) throw new Error('样本不足以形成三个非空集合，请增加源图片')
  return result
}

export function listSets(outputRoot) {
  if (!existsSync(outputRoot)) return []
  return readdirSync(outputRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory() && /^[a-zA-Z0-9_-]+$/.test(entry.name)).flatMap((entry) => {
    try {
      const meta = JSON.parse(readFileSync(join(outputRoot, entry.name, 'dataset.json'), 'utf8'))
      return meta.id === entry.name && Array.isArray(meta.records) ? [{ id: meta.id, source: meta.source, seed: meta.seed, ratios: meta.ratios, totals: meta.totals, names: meta.names, newClass: meta.newClass }] : []
    } catch { return [] }
  })
}

export function createSet(root, outputRoot, request) {
  const newClass = request.newClass?.trim().toUpperCase() || null
  const registered = listSets(outputRoot).filter((set) => set.newClass && Array.isArray(set.names))
  const longest = registered.reduce((best, set) => set.names.length > best.length ? set.names : best, classes)
  if (registered.some((set) => set.names.some((name, index) => name !== longest[index]))) throw new Error('已有数据集的类别映射不一致')
  if (newClass && (!/^[A-Z][A-Z0-9_]{0,31}$/.test(newClass) || longest.includes(newClass))) throw new Error('新类名称无效或与已有新类/旧类冲突')
  const names = newClass ? [...longest, newClass] : classes
  const { folder, samples } = inspectSource(root, request.source, newClass)
  const groups = splitSamples(samples, request.ratios, request.seed)
  const id = `set-${Date.now()}-${randomUUID().slice(0, 8)}`
  const target = join(outputRoot, id)
  const temporary = join(outputRoot, `.${id}`)
  mkdirSync(temporary, { recursive: true })
  const records = []
  try {
    for (const split of splits) for (const sample of groups[split]) {
      const base = join(temporary, split, sample.crop)
      mkdirSync(join(base, 'images'), { recursive: true })
      mkdirSync(join(base, 'labels'), { recursive: true })
      copyFileSync(sample.image, join(base, 'images', sample.name))
      const stem = basename(sample.name, extname(sample.name))
      const text = extname(sample.label).toLowerCase() === '.json'
        ? labelMeToYolo(JSON.parse(readFileSync(sample.label, 'utf8')), names.indexOf(sample.crop))
        : remapSingleClassYolo(readFileSync(sample.label, 'utf8'), names.indexOf(sample.crop))
      writeFileSync(join(base, 'labels', `${stem}.txt`), text)
      records.push({ id: `${split}-${sample.crop}-${records.length}`, split, crop: sample.crop, name: sample.name, file: `${split}/${sample.crop}/images/${sample.name}` })
    }
    const meta = { id, source: relative(root, folder).split(sep).join('/'), seed: request.seed, ratios: request.ratios, totals: Object.fromEntries(splits.map((split) => [split, groups[split].length])), names, newClass, records }
    if (newClass) {
      const yaml = `path: ${JSON.stringify(target.split(sep).join('/'))}\ntrain: ${JSON.stringify(`train/${newClass}/images`)}\nval: ${JSON.stringify(`val/${newClass}/images`)}\nnc: ${names.length}\nnames:\n${names.map((name, index) => `  ${index}: ${name}`).join('\n')}\ntask: segment\n`
      writeFileSync(join(temporary, 'incremental.yaml'), yaml)
    }
    writeFileSync(join(temporary, 'dataset.json'), JSON.stringify(meta, null, 2))
    renameSync(temporary, target)
    return meta
  } catch (error) { rmSync(temporary, { recursive: true, force: true }); throw error }
}