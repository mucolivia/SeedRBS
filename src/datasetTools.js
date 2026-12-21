export const crops = ['GL', 'FQ', 'HL', 'HG']

// 作物代码 → 中文全名。仅用于界面显示（标签面板的「缩写 + 中文名」）。
// 依据：工作区目录 GL_甘蓝 / HG_黄瓜，以及代码为拼音首字母（GL=甘蓝 FQ=番茄 HL=胡萝卜 HG=黄瓜）。
// 若与实际作物不符，只改这一处即可。
export const cropFullNames = {
  GL: '甘蓝',
  FQ: '番茄',
  HL: '胡萝卜',
  HG: '黄瓜',
  // 归档全图池（datasets/clean_source）里的 16 个作物直接用英文名当键 ——
  // 那是数据集 dataset.json 里真实写着的类别名，不能改，否则对不上标签文件。
  // 这里只补中文显示名；两个丝瓜区分开：Ribbed Gourd 是棱角丝瓜，Sponge Gourd 才是普通丝瓜。
  'Bitter Gourd': '苦瓜',
  'Bottle Gourd': '葫芦',
  Corn: '玉米',
  Cucumber: '黄瓜',
  'Faba Bean': '蚕豆',
  'Hyacinth Bean': '扁豆',
  'Malabar Spinach': '木耳菜',
  Okra: '秋葵',
  Papaya: '木瓜',
  Pea: '豌豆',
  Pumpkin: '南瓜',
  'Ribbed Gourd': '棱角丝瓜',
  'Snake Gourd': '蛇瓜',
  'Sponge Gourd': '丝瓜',
  'String Bean': '豇豆',
  'Wax Gourd': '冬瓜',
}

// 取标签的中文全名；自定义标签没有映射时返回空串，界面只显示缩写本身。
export function fullNameOf(tag) {
  return cropFullNames[tag] ?? ''
}

const imagePattern = /\.(jpg|jpeg|png|webp)$/i

export async function convertAnnotationFolder(files, { format, crop, imageWidth, imageHeight, readImageSize }) {
  const paths = files.map((file) => ({ file, path: file.webkitRelativePath || file.name }))
  const extension = format === 'json-to-txt' ? /\.json$/i : /\.txt$/i
  const candidates = paths.filter(({ path }) => extension.test(path))
  if (!candidates.length) throw new Error(`文件夹中没有 ${format === 'json-to-txt' ? 'JSON' : 'TXT'} 文件`)
  const outputs = {}
  const errors = []
  for (const { file, path } of candidates) {
    try {
      const text = await file.text()
      const stem = path.replace(/\.[^.]+$/, '')
      if (format === 'json-to-txt') {
        outputs[`${stem}.txt`] = labelMeToYolo(JSON.parse(text), crops.indexOf(crop))
      } else {
        const matching = paths.filter((entry) => /\.(jpg|jpeg|png|webp|bmp)$/i.test(entry.path) && entry.path.replace(/\.[^.]+$/, '') === stem)
        if (matching.length > 1) throw new Error('存在多个同名图片，无法确定图片尺寸')
        const image = matching[0]
        const size = image ? await readImageSize(image.file) : { imageWidth, imageHeight }
        const data = yoloToLabelMe(text, { ...size, imagePath: image ? image.path.split('/').pop() : `${file.name.replace(/\.[^.]+$/, '')}.jpg`, names: Object.fromEntries(crops.map((name, index) => [index, name])) })
        outputs[`${stem}.json`] = JSON.stringify(data, null, 2)
      }
    } catch (error) { errors.push({ path, message: error.message }) }
  }
  return { outputs, errors, total: candidates.length }
}

export function inspectFolder(files, crop) {
  const images = new Map()
  const labels = new Map()
  for (const file of files) {
    const path = file.webkitRelativePath || file.name
    const name = path.split('/').pop()
    const stem = name.replace(/\.[^.]+$/, '')
    if (imagePattern.test(name)) {
      if (images.has(stem)) throw new Error(`${crop}: 图片文件名重复 ${stem}`)
      images.set(stem, file)
    } else if (/\.(txt|json)$/i.test(name) && !['split_manifest', 'dataset_manifest'].includes(stem)) {
      const key = `${stem}:${name.endsWith('.txt') ? 'txt' : 'json'}`
      if (labels.has(key)) throw new Error(`${crop}: 标注文件名重复 ${name}`)
      labels.set(key, file)
    }
  }
  const samples = [...images].map(([stem, image]) => ({
    crop, stem, image, label: labels.get(`${stem}:txt`) ?? labels.get(`${stem}:json`),
  }))
  const missing = samples.filter((sample) => !sample.label)
  if (missing.length) throw new Error(`${crop}: ${missing.length} 张图片缺少同名 TXT/JSON（如 ${missing[0].stem}）`)
  return samples.sort((left, right) => left.stem.localeCompare(right.stem, undefined, { numeric: true }))
}

function randomGenerator(seed) {
  let state = Number(seed) >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 4294967296
  }
}

function allocate(total, weights, available) {
  const sum = crops.reduce((value, crop) => value + Number(weights[crop] || 0), 0)
  if (!Number.isInteger(total) || total < 0 || !Number.isFinite(sum) || sum <= 0 || crops.some((crop) => !Number.isFinite(Number(weights[crop])) || Number(weights[crop]) < 0)) throw new Error('总张数须为非负整数，比例须为非负数且至少有一项大于零')
  const expected = crops.map((crop) => total * Number(weights[crop] || 0) / sum)
  const counts = Object.fromEntries(crops.map((crop, index) => [crop, Math.floor(expected[index])]))
  for (const index of crops.map((_, index) => index).sort((left, right) => (expected[right] % 1) - (expected[left] % 1))) {
    if (Object.values(counts).reduce((sumCount, count) => sumCount + count, 0) === total) break
    counts[crops[index]]++
  }
  for (const crop of crops) if (counts[crop] > available[crop]) throw new Error(`${crop} 需要 ${counts[crop]} 张，仅剩 ${available[crop]} 张；请调整比例或总张数`)
  return counts
}

export function createDatasetPlan(folders, settings) {
  const pools = Object.fromEntries(crops.map((crop) => [crop, [...(folders[crop] ?? [])]]))
  const random = randomGenerator(settings.seed)
  for (const crop of crops) for (let index = pools[crop].length - 1; index > 0; index--) {
    const target = Math.floor(random() * (index + 1))
    ;[pools[crop][index], pools[crop][target]] = [pools[crop][target], pools[crop][index]]
  }
  const available = Object.fromEntries(crops.map((crop) => [crop, pools[crop].length]))
  const plan = { version: 1, seed: settings.seed, splits: {} }
  for (const split of ['test', 'train']) {
    const counts = allocate(Number(settings[split].total), settings[split].ratios, available)
    plan.splits[split] = crops.flatMap((crop) => {
      available[crop] -= counts[crop]
      return pools[crop].splice(0, counts[crop])
    })
  }
  const valCount = Number(settings.valCount ?? 0)
  if (!Number.isInteger(valCount) || valCount < 0 || (valCount > 0 && valCount >= plan.splits.train.length)) throw new Error('验证集张数须小于 train 总张数')
  const valWeights = settings.valRatios ?? settings.train.ratios
  const trainAvailable = Object.fromEntries(crops.map((crop) => [crop, plan.splits.train.filter((sample) => sample.crop === crop).length]))
  const valCounts = allocate(valCount, valWeights, trainAvailable)
  plan.splits.val = crops.flatMap((crop) => plan.splits.train.filter((sample) => sample.crop === crop).slice(0, valCounts[crop]))
  const valSet = new Set(plan.splits.val)
  plan.splits.train = plan.splits.train.filter((sample) => !valSet.has(sample))
  return plan
}

export function labelMeToYolo(data, classId) {
  if (!Number.isInteger(data.imageWidth) || !Number.isInteger(data.imageHeight) || data.imageWidth <= 0 || data.imageHeight <= 0 || !Array.isArray(data.shapes)) throw new Error('LabelMe JSON 缺少有效的 imageWidth、imageHeight 或 shapes')
  return data.shapes.map((shape) => {
    if (shape.shape_type !== 'polygon' || !Array.isArray(shape.points) || shape.points.length < 3) throw new Error(`不支持的形状: ${shape.label ?? '未命名'}，仅支持 polygon`)
    const points = shape.points.flatMap(([x, y]) => {
      if (![x, y].every(Number.isFinite) || x < 0 || x > data.imageWidth || y < 0 || y > data.imageHeight) throw new Error('多边形坐标超出图片范围')
      return [x / data.imageWidth, y / data.imageHeight]
    })
    return [classId, ...points.map((value) => value.toFixed(6))].join(' ')
  }).join('\n')
}

export function remapSingleClassYolo(text, classId) {
  return text.split(/\r?\n/).filter((line) => line.trim()).map((line) => {
    const values = line.trim().split(/\s+/)
    if (values[0] !== '0' || values.length < 7 || values.length % 2 !== 1 || values.slice(1).some((value) => !Number.isFinite(Number(value)) || Number(value) < 0 || Number(value) > 1)) throw new Error('源 TXT 必须是单类 ID=0 的 YOLO segmentation 多边形；其他类别请先单独转换')
    return [classId, ...values.slice(1)].join(' ')
  }).join('\n')
}

export function yoloToLabelMe(text, { imageWidth, imageHeight, imagePath, names }) {
  if (![imageWidth, imageHeight].every((value) => Number.isInteger(value) && value > 0)) throw new Error('TXT 转 JSON 需要正确的图片宽高')
  const shapes = text.split(/\r?\n/).filter((line) => line.trim()).map((line) => {
    const values = line.trim().split(/\s+/).map(Number)
    const [classId, ...coordinates] = values
    if (!Number.isInteger(classId) || !names[classId] || coordinates.length < 6 || coordinates.length % 2 || coordinates.some((value) => !Number.isFinite(value) || value < 0 || value > 1)) throw new Error('TXT 须为 YOLO segmentation 格式，且类别 ID 必须在映射内')
    const points = []
    for (let index = 0; index < coordinates.length; index += 2) points.push([coordinates[index] * imageWidth, coordinates[index + 1] * imageHeight])
    return { label: names[classId], points, group_id: null, shape_type: 'polygon', flags: {} }
  })
  return { version: '5.0.0', flags: {}, shapes, imagePath, imageData: null, imageHeight, imageWidth }
}