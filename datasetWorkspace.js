import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, copyFileSync } from 'node:fs'
import { basename, dirname, extname, join, relative, resolve } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { inside, classes } from './datasetSets.js'
import { datasetsRootOf } from './dataLayout.js'
import { labelMeToYolo, yoloToLabelMe } from './src/datasetTools.js'

export function createDatasetWorkspace(root) {
  // 归档数据集统一放 `data/datasets/<id>`。以前是项目根的 `datasets/`，
  // 与 `data/dataset/`（建集输出）两套并存，侧边栏得读两个地方。
  const output = datasetsRootOf(root)
  const annotationRoot = join(root, 'annotation_library')
  const save = (meta) => {
    const file = join(output, meta.id, 'dataset.json')
    writeFileSync(`${file}.tmp`, JSON.stringify(meta, null, 2))
    renameSync(`${file}.tmp`, file)
    return meta
  }
  function initialize() {
    mkdirSync(output, { recursive: true })
    // 旧实现会把整个 `data/` 复制成 `datasets/default` —— 结果 `datasets/` 下多出一个
    // 连 dataset.json 都没有的空骸架（自检里还会被当成数据集）。现在只有一个根，不再复制。
    return { directory: 'data/datasets', defaultDirectory: 'data/datasets' }
  }
  function read(id) {
    if (!/^(?:set-\d{8}-\d{9}-[a-f0-9]{8}|(?:train|test)\d{2,})$/.test(id)) throw new Error('无效数据集编号')
    const meta = JSON.parse(readFileSync(join(output, id, 'dataset.json'), 'utf8'))
    if (meta.id !== id) throw new Error('数据集编号不匹配')
    return meta
  }
  function list() {
    if (!existsSync(output)) return []
    return readdirSync(output).filter((id) => /^(?:set-\d{8}-\d{9}-[a-f0-9]{8}|(?:train|test)\d{2,})$/.test(id)).map(read).sort((left, right) => right.createdAt.localeCompare(left.createdAt))
  }
  function nextNamedId(prefix) {
    if (!['train', 'test'].includes(prefix)) throw new Error('数据集类型无效')
    const ids = existsSync(output) ? readdirSync(output) : []
    let index = 1
    while (ids.includes(`${prefix}${String(index).padStart(2, '0')}`)) index++
    return `${prefix}${String(index).padStart(2, '0')}`
  }
  function writeNamedDataset(id, samples, { mode, sourceId = null, seed = 42, note = '', sources = [] }) {
    initialize()
    if (!/^(?:train|test)\d{2,}$/.test(id) || existsSync(join(output, id))) throw new Error('数据集编号已存在或无效')
    if (!Array.isArray(samples) || !samples.length || samples.length > 2000) throw new Error('样本数应为 1 至 2000')
    const uniqueHashes = new Set()
    const checked = samples.map((sample) => {
      if (typeof sample.crop !== 'string' || !sample.crop.trim() || sample.crop.length > 40 || /[\\/:*?"<>|.]/.test(sample.crop) || !/^[A-Za-z0-9_-]+\.(jpg|jpeg|png|webp)$/i.test(sample.name) || typeof sample.image !== 'string' || typeof sample.label !== 'string') throw new Error('无效标注样本')
      const image = Buffer.from(sample.image, 'base64')
      if (!image.length || image.toString('base64') !== sample.image) throw new Error('图片编码无效')
      const hash = createHash('sha256').update(image).digest('hex')
      if (uniqueHashes.has(hash)) throw new Error('数据集中存在重复图片')
      uniqueHashes.add(hash)
      let annotation
      try { annotation = JSON.parse(sample.label) } catch { throw new Error('标注必须是有效 JSON') }
      if (!Number.isInteger(annotation.imageWidth) || annotation.imageWidth < 1 || !Number.isInteger(annotation.imageHeight) || annotation.imageHeight < 1 || !Array.isArray(annotation.shapes)) throw new Error('标注 JSON 缺少有效尺寸或 shapes')
      for (const shape of annotation.shapes) if (typeof shape.label !== 'string' || !shape.label.trim() || shape.shape_type !== 'polygon' || !Array.isArray(shape.points) || shape.points.length < 3 || shape.points.some((point) => !Array.isArray(point) || point.length !== 2 || !point.every(Number.isFinite) || point[0] < 0 || point[1] < 0 || point[0] > annotation.imageWidth || point[1] > annotation.imageHeight)) throw new Error('多边形标注无效')
      return { ...sample, image, annotation, hash }
    })
    if (mode === 'train-val' && (!checked.some((sample) => sample.split === 'train') || !checked.some((sample) => sample.split === 'val') || checked.some((sample) => !['train', 'val'].includes(sample.split)))) throw new Error('训练/验证模式必须同时包含 train 与 val，且不能包含 test')
    if (mode === 'test' && checked.some((sample) => sample.split !== 'test')) throw new Error('测试模式仅允许 test 样本')
    // 类别编号必须是全局固定的 GL=0/FQ=1/HL=2/HG=3，新增类别按登记顺序从 4 开始。
    // 这里不再按字母排序（旧实现会得到 HL=1、HG=0 这类与全局相反的编号）。
    const classesInData = [...new Set(checked.flatMap((sample) => sample.annotation.shapes.map((shape) => shape.label)))]
    if (!classesInData.length) throw new Error('标注中没有可训练的多边形类别')
    const extra = classesInData.filter((name) => !classes.includes(name)).sort((a, b) => a.localeCompare(b))
    const names = [...classes, ...extra]
    const now = new Date().toISOString()
    const meta = { id, createdAt: now, completedAt: now, note: String(note).slice(0, 120), state: 'complete', source: sources.length ? 'server-filesystem' : 'annotation-library', sources, mode, sourceId, seed, names, extra, crops: [...new Set(checked.map((sample) => sample.crop))].map((name) => ({ name, total: checked.filter((sample) => sample.crop === name).length })), records: [], totals: { train: 0, val: 0, test: 0 } }
    const folder = join(output, id)
    mkdirSync(folder, { recursive: false })
    try {
      const classIds = new Map(names.map((name, index) => [name, index]))
      for (const [index, sample] of checked.entries()) {
        const split = mode === 'test' ? 'test' : sample.split
        const name = `${index}-${sample.name}`
        const base = join(folder, sample.crop, split)
        mkdirSync(join(base, 'images'), { recursive: true }); mkdirSync(join(base, 'labels'), { recursive: true }); mkdirSync(join(base, 'annotations'), { recursive: true })
        writeFileSync(join(base, 'images', name), sample.image)
        writeFileSync(join(base, 'annotations', name.replace(/\.[^.]+$/, '.json')), JSON.stringify(sample.annotation, null, 2))
        const lines = sample.annotation.shapes.map((shape) => labelMeToYolo({ ...sample.annotation, shapes: [shape] }, classIds.get(shape.label))).filter(Boolean)
        writeFileSync(join(base, 'labels', name.replace(/\.[^.]+$/, '.txt')), lines.join('\n'))
        meta.records.push({ id: `${id}-${index}`, crop: sample.crop, split, name, file: `${sample.crop}/${split}/images/${name}`, hash: sample.hash, original: `sha256:${sample.hash}` })
        meta.totals[split]++
      }
      if (mode === 'train-val') {
        writeFileSync(join(folder, 'train.txt'), `${meta.records.filter((record) => record.split === 'train').map((record) => `./${record.file}`).join('\n')}\n`)
        writeFileSync(join(folder, 'val.txt'), `${meta.records.filter((record) => record.split === 'val').map((record) => `./${record.file}`).join('\n')}\n`)
        const yamlNames = classesInData.map((name) => JSON.stringify(name)).join(', ')
        writeFileSync(join(folder, 'dataset.yaml'), `path: ${JSON.stringify(folder.replaceAll('\\', '/'))}\ntrain: train.txt\nval: val.txt\nnames: [${yamlNames}]\ntask: segment\n`)
        meta.yaml = `${id}/dataset.yaml`
      }
      if (mode === 'test') {
        // 测试集也要有自己的 YAML —— 否则「这份测试集」对任何按 YAML 找数据的地方都不存在。
        //
        // 实测过的现象：以前只有 train-val 写 YAML，于是页面辛苦建出来的 testNN
        // 在测试页的「可用测试集」里是 0 个，只能靠人手工找目录。
        // 这里写 `test:`（指向各作物的 test 目录列表），YOLO 的 test 键支持多个来源之一，
        // 我们的 testEvalRunner 也按这个键判断「这是一份能测的数据」。
        writeFileSync(join(folder, 'test.txt'), `${meta.records.map((record) => `./${record.file}`).join('\n')}\n`)
        const yamlNames = classesInData.map((name) => JSON.stringify(name)).join(', ')
        writeFileSync(join(folder, 'dataset.yaml'), `path: ${JSON.stringify(folder.replaceAll('\\', '/'))}\ntest: test.txt\nnc: ${classesInData.length}\nnames: [${yamlNames}]\ntask: segment\n`)
        meta.yaml = `${id}/dataset.yaml`
      }
      return save(meta)
    } catch (error) { rmSync(folder, { recursive: true, force: true }); throw error }
  }
  function createTrainValDataset(request) {
    const id = nextNamedId('train')
    const train = Number(request.train), val = Number(request.val), seed = Number(request.seed)
    if (!Number.isInteger(train) || train < 1 || !Number.isInteger(val) || val < 1 || train + val > 2000 || !Number.isInteger(seed) || seed < 0 || seed > 4294967295) throw new Error('训练/验证数量或随机种子无效')
    const groups = listAnnotationLibrary().crops.filter((group) => group.samples.length)
    const weightSum = groups.reduce((sum, group) => sum + Number(request.ratios?.[group.name] ?? 0), 0)
    if (!groups.length || !Number.isFinite(weightSum) || weightSum <= 0 || groups.some((group) => !Number.isFinite(Number(request.ratios?.[group.name] ?? 0)) || Number(request.ratios?.[group.name] ?? 0) < 0)) throw new Error('标注库为空或类别权重无效')
    const total = train + val
    const expected = groups.map((group) => total * Number(request.ratios[group.name] ?? 0) / weightSum)
    const quotas = Object.fromEntries(groups.map((group, index) => [group.name, Math.floor(expected[index])]))
    const remaining = total - Object.values(quotas).reduce((sum, count) => sum + count, 0)
    const remainders = groups.map((group, index) => ({ name: group.name, value: expected[index] % 1 })).sort((a, b) => b.value - a.value)
    for (let index = 0; index < remaining; index++) quotas[remainders[index].name]++
    let state = seed >>> 0
    const selected = []
    for (const group of groups) {
      const pool = [...group.samples]
      for (let index = pool.length - 1; index > 0; index--) { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; const target = Math.floor(state / 4294967296 * (index + 1)); [pool[index], pool[target]] = [pool[target], pool[index]] }
      if (quotas[group.name] > pool.length) throw new Error(`${group.name} 需要 ${quotas[group.name]} 张，标注库仅有 ${pool.length} 张`)
      selected.push(...pool.slice(0, quotas[group.name]).map((sample) => readLibrarySample(group.name, sample.name)))
    }
    for (let index = selected.length - 1; index > 0; index--) { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; const target = Math.floor(state / 4294967296 * (index + 1)); [selected[index], selected[target]] = [selected[target], selected[index]] }
    return writeNamedDataset(id, selected.map((sample, index) => ({ ...sample, split: index < train ? 'train' : 'val' })), { mode: 'train-val', seed, note: request.note })
  }
  function createTrainValFromFolders(request) {
    const groups = Array.isArray(request.groups) ? request.groups : []
    const seed = Number.isInteger(Number(request.seed)) ? Number(request.seed) : 42
    if (!groups.length || groups.length > 200) throw new Error('请至少选择一个子文件夹')
    if (!Number.isInteger(seed) || seed < 0 || seed > 4294967295) throw new Error('随机种子无效')
    const rootPath = folder(request.root || '.')
    const rootReal = realpathSync(rootPath)
    const selected = []
    let state = seed >>> 0
    for (const group of groups) {
      const name = String(group.name ?? '').trim()
      const source = String(group.source ?? '').trim()
      const total = Number(group.total)
      const trainRatio = Number(group.trainRatio)
      const valRatio = Number(group.valRatio)
      if (!/^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(name)) throw new Error(`数据集名称无效：${name || '未命名'}`)
      if (!source || !Number.isInteger(total) || total < 2 || !Number.isFinite(trainRatio) || !Number.isFinite(valRatio) || trainRatio <= 0 || valRatio <= 0) throw new Error(`${name} 的抽取总量或比例无效`)
      const sourcePath = folder(source)
      const sourceReal = realpathSync(sourcePath)
      if (sourceReal === rootReal || !inside(rootReal, sourceReal)) throw new Error(`${name} 必须是所选根目录下的子文件夹`)
      const pool = sourceSamples(source)
      if (total > pool.length) throw new Error(`${name} 需要 ${total} 张，当前仅有 ${pool.length} 张配对图片`)
      for (let index = pool.length - 1; index > 0; index--) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0
        const target = Math.floor(state / 4294967296 * (index + 1))
        ;[pool[index], pool[target]] = [pool[target], pool[index]]
      }
      const trainCount = Math.round(total * trainRatio / (trainRatio + valRatio))
      if (!trainCount || trainCount === total) throw new Error(`${name} 的比例会产生空训练集或验证集`)
      for (const [index, sample] of pool.slice(0, total).entries()) {
        let annotation
        const text = readFileSync(sample.label, 'utf8')
        if (extname(sample.label).toLowerCase() === '.json') {
          try { annotation = JSON.parse(text) } catch { throw new Error(`${name}/${sample.name} 的 JSON 标注无效`) }
        } else {
          annotation = yoloToLabelMe(text, { imageWidth: 1, imageHeight: 1, imagePath: sample.name, names: { 0: name } })
        }
        annotation.shapes = annotation.shapes.map((shape) => ({ ...shape, label: name }))
        selected.push({ crop: name, split: index < trainCount ? 'train' : 'val', name: sample.name, image: readFileSync(sample.image).toString('base64'), label: JSON.stringify(annotation) })
      }
    }
    if (selected.length > 2000) throw new Error('所有选中子文件夹合计最多抽取 2000 张')
    for (let index = selected.length - 1; index > 0; index--) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0
      const target = Math.floor(state / 4294967296 * (index + 1))
      ;[selected[index], selected[target]] = [selected[target], selected[index]]
    }
    return writeNamedDataset(nextNamedId('train'), selected, { mode: 'train-val', seed, note: request.note, sources: groups.map((group) => ({ name: group.name, source: group.source, total: Number(group.total), trainRatio: Number(group.trainRatio), valRatio: Number(group.valRatio) })) })
  }
  function createTestDataset(request) {
    const source = read(request.sourceId)
    if (source.state !== 'complete' || source.mode !== 'train-val') throw new Error('请选择已完成的训练/验证数据集')
    const excluded = new Set(source.records.filter((record) => ['train', 'val'].includes(record.split)).map((record) => record.hash || record.original?.replace(/^sha256:/, '')))
    const candidates = listAnnotationLibrary().crops.flatMap((group) => group.samples.filter((sample) => !excluded.has(sample.hash)).map((sample) => ({ crop: group.name, ...sample })))
    const count = Number(request.count)
    const seed = Number(request.seed)
    if (!Number.isInteger(count) || count < 1 || count > candidates.length) throw new Error(`排除训练/验证图片后仅剩 ${candidates.length} 张，无法抽取 ${request.count} 张测试图片`)
    if (!Number.isInteger(seed) || seed < 0 || seed > 4294967295) throw new Error('随机种子无效')
    let state = seed >>> 0
    for (let index = candidates.length - 1; index > 0; index--) { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; const target = Math.floor(state / 4294967296 * (index + 1)); [candidates[index], candidates[target]] = [candidates[target], candidates[index]] }
    const samples = candidates.slice(0, count).map((sample) => ({ ...readLibrarySample(sample.crop, sample.name), split: 'test' }))
    return writeNamedDataset(nextNamedId('test'), samples, { mode: 'test', sourceId: source.id, seed, note: request.note })
  }
  function inspectTestCandidates(sourceId) {
    const source = read(sourceId)
    if (source.state !== 'complete' || source.mode !== 'train-val') throw new Error('请选择已完成的训练/验证数据集')
    const excluded = new Set(source.records.filter((record) => ['train', 'val'].includes(record.split)).map((record) => record.hash || record.original?.replace(/^sha256:/, '')))
    const candidates = listAnnotationLibrary().crops.flatMap((group) => group.samples)
    const excludedCount = candidates.filter((sample) => excluded.has(sample.hash)).length
    return { total: candidates.length, excluded: excludedCount, available: candidates.length - excludedCount }
  }
  function begin(note = '') {
    initialize()
    if (typeof note !== 'string' || note.length > 120) throw new Error('备注最多 120 字')
    const now = new Date()
    const local = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().replace(/[-:TZ.]/g, '')
    const id = `set-${local.slice(0, 8)}-${local.slice(8, 17)}-${randomUUID().slice(0, 8)}`
    mkdirSync(join(output, id))
    return save({ id, createdAt: now.toISOString(), note: note.trim(), state: 'draft', names: classes, crops: [], records: [], totals: { train: 0, val: 0, test: 0 } })
  }
  function folder(input = '.') {
    if (typeof input !== 'string') throw new Error('无效目录')
    const path = resolve(root, input)
    if (path !== resolve(root) && !inside(root, path)) throw new Error('请选择工作区内目录')
    const real = realpathSync(path)
    if (real !== realpathSync(root) && !inside(realpathSync(root), real)) throw new Error('不能访问工作区外链接')
    if (!statSync(path).isDirectory()) throw new Error('不是文件夹')
    return path
  }
  function browse(input) {
    const path = folder(input)
    return { path: relative(root, path).replaceAll('\\', '/') || '.', parent: path === resolve(root) ? null : relative(root, dirname(path)).replaceAll('\\', '/') || '.', folders: readdirSync(path, { withFileTypes: true }).filter((entry) => entry.isDirectory() && !['node_modules', '.git', 'dist'].includes(entry.name)).map((entry) => ({ name: entry.name, path: relative(root, join(path, entry.name)).replaceAll('\\', '/') })) }
  }
  function listAnnotationLibrary() {
    if (!existsSync(annotationRoot)) return { directory: 'annotation_library', crops: [] }
    const crops = readdirSync(annotationRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => {
      const crop = entry.name
      const images = join(annotationRoot, crop, 'images')
      const annotations = join(annotationRoot, crop, 'annotations')
      if (!existsSync(images) || !existsSync(annotations)) return { name: crop, samples: [] }
      const samples = readdirSync(images, { withFileTypes: true }).filter((file) => file.isFile() && /\.(jpg|jpeg|png|webp)$/i.test(file.name)).flatMap((file) => {
        const annotation = join(annotations, `${basename(file.name, extname(file.name))}.json`)
        if (!existsSync(annotation)) return []
        const imageBytes = readFileSync(join(images, file.name))
        return [{ name: file.name, image: `/${relative(root, join(images, file.name)).replaceAll('\\', '/')}`, annotation: relative(root, annotation).replaceAll('\\', '/'), hash: createHash('sha256').update(imageBytes).digest('hex') }]
      })
      return { name: crop, samples }
    })
    return { directory: 'annotation_library', crops }
  }
  function readLibrarySample(crop, name) {
    if (typeof crop !== 'string' || !crop.trim() || crop.length > 40 || /[\\/:*?"<>|.]/.test(crop) || typeof name !== 'string' || !/^[A-Za-z0-9_-]+\.(jpg|jpeg|png|webp)$/i.test(name)) throw new Error('无效标注库样本')
    const image = join(annotationRoot, crop, 'images', name)
    const annotation = join(annotationRoot, crop, 'annotations', `${basename(name, extname(name))}.json`)
    if (!existsSync(image) || !existsSync(annotation)) throw new Error(`标注库样本缺少配对文件：${name}`)
    return { crop, name, image: readFileSync(image).toString('base64'), label: readFileSync(annotation, 'utf8') }
  }
  function importAnnotationLibrary(request) {
    if (!Array.isArray(request.samples) || !request.samples.length || request.samples.length > 2000) throw new Error('上传样本数应为 1 至 2000')
    mkdirSync(annotationRoot, { recursive: true })
    let saved = 0
    for (const sample of request.samples) {
      if (typeof sample.crop !== 'string' || !sample.crop.trim() || sample.crop.length > 40 || /[\\/:*?"<>|.]/.test(sample.crop) || !/^[A-Za-z0-9_-]+\.(jpg|jpeg|png|webp)$/i.test(sample.name) || typeof sample.image !== 'string' || typeof sample.label !== 'string') throw new Error('无效标注样本')
      const image = Buffer.from(sample.image, 'base64')
      if (!image.length || image.toString('base64') !== sample.image) throw new Error('图片编码无效')
      let annotation
      try { annotation = JSON.parse(sample.label) } catch { throw new Error('标注必须是有效 JSON') }
      if (!Number.isInteger(annotation.imageWidth) || !Number.isInteger(annotation.imageHeight) || !Array.isArray(annotation.shapes)) throw new Error('标注 JSON 缺少有效尺寸或 shapes')
      for (const shape of annotation.shapes) if (typeof shape.label !== 'string' || shape.shape_type !== 'polygon' || !Array.isArray(shape.points) || shape.points.length < 3) throw new Error('多边形标注无效')
      const imageDir = join(annotationRoot, sample.crop, 'images')
      const labelDir = join(annotationRoot, sample.crop, 'annotations')
      mkdirSync(imageDir, { recursive: true }); mkdirSync(labelDir, { recursive: true })
      const imagePath = join(imageDir, sample.name)
      const labelPath = join(labelDir, `${basename(sample.name, extname(sample.name))}.json`)
      if (existsSync(imagePath)) throw new Error(`标注库已有同名图片：${sample.crop}/${sample.name}`)
      writeFileSync(imagePath, image)
      try { writeFileSync(labelPath, sample.label) } catch (error) { rmSync(imagePath, { force: true }); throw error }
      saved++
    }
    return { saved, ...listAnnotationLibrary() }
  }
  function deleteAnnotationLibrarySample(crop, name) {
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(crop) || !/^[A-Za-z0-9_-]+\.(jpg|jpeg|png|webp)$/i.test(name)) throw new Error('无效样本路径')
    const image = join(annotationRoot, crop, 'images', name)
    const annotation = join(annotationRoot, crop, 'annotations', `${basename(name, extname(name))}.json`)
    if (!existsSync(image)) throw new Error('标注库中不存在该图片')
    rmSync(image); rmSync(annotation, { force: true })
    return { deleted: true }
  }
  function sourceSamples(input) {
    const path = folder(input)
    const canonical = relative(root, realpathSync(path))
    const defaultSource = /^datasets[\\/]default[\\/].*[\\/](train|val)$/i.test(canonical)
    if (canonical.split(/[\\/]/).some((part) => /^(test|test_sets.*)$/i.test(part)) || (!defaultSource && /(?:^|[\\/])datasets(?:[\\/]|$)/i.test(canonical)) || /(?:^|[\\/])generated_datasets(?:[\\/]|$)/i.test(canonical)) throw new Error('不可从冻结测试集或生成集重新抽样；请选原始源目录或明确的 train/val 图片目录')
    const images = existsSync(join(path, 'images')) ? join(path, 'images') : path
    const siblingLabels = images.replace(/([\\/])images(?=[\\/]|$)/, '$1labels')
    const siblingAnnotations = images.replace(/([\\/])images(?=[\\/]|$)/, '$1annotations')
    const labels = siblingLabels !== images && existsSync(siblingLabels) ? siblingLabels : siblingAnnotations !== images && existsSync(siblingAnnotations) ? siblingAnnotations : existsSync(join(path, 'labels')) ? join(path, 'labels') : existsSync(join(path, 'annotations')) ? join(path, 'annotations') : path
    folder(relative(root, images)); folder(relative(root, labels))
    const samples = readdirSync(images, { withFileTypes: true }).filter((entry) => entry.isFile() && /\.(jpg|jpeg|png|webp)$/i.test(entry.name)).map((entry) => {
      const stem = basename(entry.name, extname(entry.name))
      const candidates = ['txt', 'json'].map((extension) => join(labels, `${stem}.${extension}`)).filter(existsSync)
      if (!candidates.length) throw new Error(`缺少标注：${entry.name}`)
      const image = join(images, entry.name)
      folder(relative(root, dirname(realpathSync(image))))
      folder(relative(root, dirname(realpathSync(candidates[0]))))
      return { name: entry.name, image, label: candidates[0] }
    }).sort((left, right) => left.name.localeCompare(right.name))
    if (!samples.length) throw new Error('此目录没有直接可用的图片，请进入具体图片文件夹')
    return samples
  }
  function inspect(input) { return { count: sourceSamples(input).length, source: input } }
  function append(id, request) {
    const meta = read(id)
    if (meta.state !== 'draft') throw new Error('数据集已完成，不能继续添加')
    const crop = request.crop?.trim().toUpperCase()
    if (!/^[A-Z][A-Z0-9_]{0,31}$/.test(crop ?? '') || ['TRAIN', 'VAL', 'TEST', 'CON', 'PRN', 'AUX', 'NUL', 'COM1', 'LPT1'].includes(crop)) throw new Error('作物名称请用英文、数字或下划线')
    if (meta.crops.some((item) => item.name === crop)) throw new Error('当前数据集已添加此作物')
    const { total, trainRatio, valRatio, seed } = request
    if (!Number.isInteger(total) || total < 2 || ![trainRatio, valRatio].every((value) => Number.isFinite(value) && value > 0) || !Number.isInteger(seed) || seed < 0 || seed > 4294967295) throw new Error('总数至少 2 张，train/val 比例为正数，随机种子为非负整数')
    const pool = sourceSamples(request.source)
    if (total > pool.length) throw new Error(`所需 ${total} 张，源目录只有 ${pool.length} 张`)
    let state = seed >>> 0
    for (let index = pool.length - 1; index > 0; index--) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0
      const target = Math.floor(state / 4294967296 * (index + 1))
      ;[pool[index], pool[target]] = [pool[target], pool[index]]
    }
    const trainCount = Math.round(total * trainRatio / (trainRatio + valRatio))
    if (!trainCount || trainCount === total) throw new Error('比例产生空集合，请增加总数或调整比例')
    const chosen = pool.slice(0, total)
    const priorSources = new Set(meta.records.map((record) => record.original))
    if (chosen.some((sample) => priorSources.has(realpathSync(sample.image)))) throw new Error('与已添加作物存在重复源图片')
    const names = meta.names.includes(crop) ? meta.names : [...meta.names, crop]
    const temporary = join(output, id, `.${crop}-${randomUUID()}`)
    const target = join(output, id, crop)
    mkdirSync(temporary)
    const records = []
    try {
      for (const [index, sample] of chosen.entries()) {
        const split = index < trainCount ? 'train' : 'val'
        const base = join(temporary, split)
        mkdirSync(join(base, 'images'), { recursive: true }); mkdirSync(join(base, 'labels'), { recursive: true })
        const stem = basename(sample.name, extname(sample.name))
        const sourceText = readFileSync(sample.label, 'utf8')
        if (extname(sample.label).toLowerCase() === '.txt') {
          const ids = new Set(sourceText.split(/\r?\n/).filter((line) => line.trim()).map((line) => Number(line.trim().split(/\s+/)[0])))
          if (ids.size > 1 || [...ids].some((classId) => classId !== 0 && classId !== names.indexOf(crop))) throw new Error(`源 TXT 类别与作物不符：${sample.name}`)
        }
        const text = extname(sample.label).toLowerCase() === '.json' ? labelMeToYolo(JSON.parse(sourceText), names.indexOf(crop)) : yoloToLabelMe(sourceText, { imageWidth: 1, imageHeight: 1, imagePath: sample.name, names: { 0: crop, [names.indexOf(crop)]: crop } }).shapes.map((shape) => [names.indexOf(crop), ...shape.points.flat()].join(' ')).join('\n')
        copyFileSync(sample.image, join(base, 'images', sample.name))
        writeFileSync(join(base, 'labels', `${stem}.txt`), text)
        records.push({ id: `${crop}-${index}`, crop, split, name: sample.name, file: `${crop}/${split}/images/${sample.name}`, original: realpathSync(sample.image) })
      }
      renameSync(temporary, target)
      const next = { ...meta, names, records: [...meta.records, ...records], crops: [...meta.crops, { name: crop, source: request.source, total, train: trainCount, val: total - trainCount, seed }] }
      next.totals = { train: next.records.filter((record) => record.split === 'train').length, val: next.records.filter((record) => record.split === 'val').length, test: 0 }
      try { return save(next) } catch (error) { rmSync(target, { recursive: true, force: true }); throw error }
    } catch (error) { rmSync(temporary, { recursive: true, force: true }); throw error }
  }
  function finish(id) {
    const meta = read(id)
    if (!meta.crops.length) throw new Error('至少添加一种作物后才能完成')
    if (meta.state !== 'draft') throw new Error('已经完成创建')
    return save({ ...meta, state: 'complete', completedAt: new Date().toISOString() })
  }
  function importLocal(request) {
    if (!Array.isArray(request.samples) || !request.samples.length || request.samples.length > 2000) throw new Error('上传样本数应为 1 至 2000')
    const hashes = new Set()
    const samples = request.samples.map((sample) => {
      if (typeof sample.crop !== 'string' || !sample.crop.trim() || sample.crop.length > 40 || !['train', 'val', 'test'].includes(sample.split) || !/^[A-Za-z0-9_-]+\.(jpg|jpeg|png|webp)$/i.test(sample.name)) throw new Error('无效样本名称、标签或划分')
      if (typeof sample.image !== 'string' || sample.image.length > 16 * 1024 * 1024 || !/^[A-Za-z0-9+/]+={0,2}$/.test(sample.image) || typeof sample.label !== 'string') throw new Error('无效图片或标签')
      const image = Buffer.from(sample.image, 'base64')
      if (!image.length || image.toString('base64') !== sample.image) throw new Error('图片编码无效')
      const signature = image.subarray(0, 12).toString('hex')
      const validImage = /\.png$/i.test(sample.name) ? signature.startsWith('89504e470d0a1a0a') : /\.webp$/i.test(sample.name) ? image.toString('ascii', 0, 4) === 'RIFF' && image.toString('ascii', 8, 12) === 'WEBP' : signature.startsWith('ffd8ff')
      if (!validImage) throw new Error('图片格式与扩展名不符')
      const hash = createHash('sha256').update(image).digest('hex')
      if (hashes.has(hash)) throw new Error('存在重复图片，不能跨集合或类别重复上传')
      hashes.add(hash)
      let annotation
      try { annotation = JSON.parse(sample.label) } catch { throw new Error('标注必须是有效 JSON') }
      if (!Number.isInteger(annotation.imageWidth) || !Number.isInteger(annotation.imageHeight) || !Array.isArray(annotation.shapes)) throw new Error('标注 JSON 缺少有效尺寸或 shapes')
      for (const shape of annotation.shapes) {
        if (typeof shape.label !== 'string' || !shape.label.trim() || shape.shape_type !== 'polygon' || !Array.isArray(shape.points) || shape.points.length < 3 || shape.points.some((point) => !Array.isArray(point) || point.length !== 2 || !Number.isFinite(point[0]) || !Number.isFinite(point[1]) || point[0] < 0 || point[1] < 0 || point[0] > annotation.imageWidth || point[1] > annotation.imageHeight)) throw new Error('多边形标签、类型或坐标无效')
      }
      return { ...sample, image, hash }
    })
    if (!samples.some((sample) => sample.split === 'train') || !samples.some((sample) => sample.split === 'val')) throw new Error('训练集和验证集不能为空')
    const meta = begin(request.note)
    try {
      const records = samples.map((sample, index) => {
        const name = `${index}-${sample.name}`
        const base = join(output, meta.id, sample.crop, sample.split)
        mkdirSync(join(base, 'images'), { recursive: true })
        mkdirSync(join(base, 'annotations'), { recursive: true })
        writeFileSync(join(base, 'images', name), sample.image)
        writeFileSync(join(base, 'annotations', name.replace(/\.[^.]+$/, '.json')), sample.label)
        return { id: `${sample.crop}-${index}`, crop: sample.crop, split: sample.split, name, file: `${sample.crop}/${sample.split}/images/${name}`, original: `sha256:${sample.hash}` }
      })
      return save({ ...meta, state: 'complete', completedAt: new Date().toISOString(), source: 'browser-local', records,
        crops: classes.filter((crop) => records.some((record) => record.crop === crop)).map((name) => ({ name, total: records.filter((record) => record.crop === name).length })),
        totals: Object.fromEntries(['train', 'val', 'test'].map((split) => [split, records.filter((record) => record.split === split).length])) })
    } catch (error) { rmSync(join(output, meta.id), { recursive: true, force: true }); throw error }
  }
  return { initialize, begin, list, read, browse, inspect, append, finish, importLocal, listAnnotationLibrary, importAnnotationLibrary, deleteAnnotationLibrarySample, createTrainValDataset, createTrainValFromFolders, createTestDataset, inspectTestCandidates }
}