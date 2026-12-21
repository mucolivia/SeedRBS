// 标注格式互转：同一文件夹内 JSON（LabelMe polygon）↔ TXT（YOLO segmentation）。
//
// 约定：图片与同名标注平铺在同一目录（data/labeled_dataset/<作物>/ 就是这种形态）。
//   · json→txt：读 JSON 的 imageWidth/imageHeight 归一化，按 label 查全局类别 ID。
//   · txt→json：需要图片尺寸，从同目录同名图片的头部解析（JPEG/PNG/WebP）。
//
// 只转换、不移动图片，也不删除源标注：默认遇到同名目标就跳过，可显式要求覆盖。

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { classIdOf, classNamesOf } from './datasetTree.js'
import { labelMeToYolo, yoloToLabelMe } from './src/datasetTools.js'

const imagePattern = /\.(jpg|jpeg|png|webp)$/i

// ── EXIF 方向 ────────────────────────────────────────────────────────────
//
// 手机/相机竖拍会把像素按传感器方向**存成横图**，只在 EXIF 里写 Orientation=6
// （显示时顺时针转 90°）。浏览器与 labelme 会照做，OpenCV/Ultralytics **不会**。
// 所以「存储尺寸」和「显示尺寸」必须分开：
//   · txt→json 归一化坐标要乘**显示尺寸**，否则生成的 LabelMe 多边形相对
//     labelme 打开的图片整体错位（这正是当初加这个函数的原因）。
//   · 5/6/7/8 四档都含 90°/270° 旋转，宽高互换；1~4 不换。
const ROTATED_ORIENTATIONS = new Set([5, 6, 7, 8])

/** 读 EXIF Orientation（JPEG APP1/TIFF IFD0 tag 0x0112）。无 EXIF 或非 JPEG → 1。 */
export function exifOrientationOf(buffer) {
  if (!buffer || buffer.length < 12) return 1
  // 只处理 JPEG（PNG/WebP 没有这套方向语义）
  if (buffer[0] !== 0xff || buffer[1] !== 0xd8) return 1

  let offset = 2
  while (offset + 4 <= buffer.length) {
    if (buffer[offset] !== 0xff) { offset++; continue }
    const marker = buffer[offset + 1]
    // APP1 才可能带 Exif；其余段按长度跳过
    if (marker === 0xe1) {
      const length = buffer.readUInt16BE(offset + 2)
      const dataStart = offset + 4
      const dataEnd = offset + 2 + length
      if (dataEnd > buffer.length) return 1
      // 'Exif\0\0' 之后是 TIFF header
      if (buffer.toString('latin1', dataStart, dataStart + 4) === 'Exif') {
        const orientation = orientationFromTiff(buffer, dataStart + 6, dataEnd)
        if (orientation) return orientation
      }
      offset = dataEnd
      continue
    }
    // SOS(DA) 之后是压缩数据，EXIF 只可能在它之前
    if (marker === 0xda || marker === 0xd9) break
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { offset += 2; continue }
    const length = buffer.readUInt16BE(offset + 2)
    if (length < 2) break
    offset += 2 + length
  }
  return 1
}

/** 从 TIFF 结构（IFD0）里取 Orientation；读到就返回，否则 null。 */
function orientationFromTiff(buffer, tiffStart, limit) {
  if (tiffStart + 8 > limit) return null
  const head = buffer.toString('latin1', tiffStart, tiffStart + 2)
  const little = head === 'II'
  if (!little && head !== 'MM') return null
  const u16 = (at) => (little ? buffer.readUInt16LE(at) : buffer.readUInt16BE(at))
  const u32 = (at) => (little ? buffer.readUInt32LE(at) : buffer.readUInt32BE(at))
  if (u16(tiffStart + 2) !== 0x2a) return null

  const ifd0 = tiffStart + u32(tiffStart + 4)
  if (ifd0 + 2 > limit) return null
  const count = u16(ifd0)
  for (let i = 0; i < count; i++) {
    const entry = ifd0 + 2 + i * 12
    if (entry + 12 > limit) return null
    if (u16(entry) !== 0x0112) continue // 0x0112 = Orientation
    // type 3 = SHORT，值就放在 4 字节 value 域的前 2 字节
    const value = u16(entry + 8)
    return value >= 1 && value <= 8 ? value : null
  }
  return null
}

/** 存储尺寸：像素在文件里实际排布的宽高，**不按 Orientation 交换**。 */
export function storedSizeOf(buffer) {
  // PNG：IHDR 的 width/height 在固定偏移
  if (buffer.length > 24 && buffer.readUInt32BE(0) === 0x89504e47) {
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
  }
  // JPEG：扫描 SOFn 段
  if (buffer.length > 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) { offset++; continue }
      const marker = buffer[offset + 1]
      // SOF0..SOF15，排除 DHT(C4)/JPG(C8)/DAC(CC)
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { width: buffer.readUInt16BE(offset + 7), height: buffer.readUInt16BE(offset + 5) }
      }
      const length = buffer.readUInt16BE(offset + 2)
      if (length < 2) break
      offset += 2 + length
    }
  }
  // WebP：VP8 / VP8L / VP8X
  if (buffer.length > 30 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    const type = buffer.toString('ascii', 12, 16)
    if (type === 'VP8X') return { width: 1 + buffer.readUIntLE(24, 3), height: 1 + buffer.readUIntLE(27, 3) }
    if (type === 'VP8 ') return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff }
    if (type === 'VP8L') {
      const bits = buffer.readUInt32LE(21)
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
    }
  }
  return null
}

/** 显示尺寸：按 EXIF Orientation 交换宽高后的尺寸 —— 标注归一化必须用这个。 */
export function displaySizeOf(buffer) {
  const stored = storedSizeOf(buffer)
  if (!stored) return null
  const orientation = exifOrientationOf(buffer)
  if (!ROTATED_ORIENTATIONS.has(orientation)) return stored
  return { width: stored.height, height: stored.width }
}

/** 一次解析出三样，界面/抽检需要同时看到它们。无法解析返回 null。 */
export function imageInfoOf(buffer) {
  const stored = storedSizeOf(buffer)
  if (!stored) return null
  const orientation = exifOrientationOf(buffer)
  const rotated = ROTATED_ORIENTATIONS.has(orientation)
  return {
    stored,
    display: rotated ? { width: stored.height, height: stored.width } : { ...stored },
    orientation,
    rotated,
  }
}

// 从图片头部解析宽高，避免引入依赖。
// 返回**显示尺寸**（与浏览器/labelme 看到的一致），不是存储尺寸。
export function imageSizeOf(file) {
  return displaySizeOf(readFileSync(file))
}

/**
 * 把「用户给的文件夹」变成可用的绝对路径。
 *
 * 绝对路径原样用（抽检/转换经常指向 data 根之外的历史目录），
 * 相对路径按数据根解析 —— 界面传的就是 `labeled_dataset/<作物>` 这种形式。
 * 只做 resolve，不做存在性判断：调用方要自己给出「文件夹不存在」这类人话提示。
 */
export function resolveFolderInput(root, folder, { label = '文件夹' } = {}) {
  const raw = String(folder ?? '').trim()
  if (!raw) throw new Error(`请提供${label}`)
  return isAbsolute(raw) ? resolve(raw) : resolve(String(root ?? '.'), raw)
}

function listFolder(folder, pattern) {
  return readdirSync(folder, { withFileTypes: true })
    .filter((entry) => entry.isFile() && pattern.test(entry.name))
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }))
}

// 转换目录里所有标注。
// direction: 'json2txt' | 'txt2json'
// options: { root, folder, crop, extra, overwrite }
export function convertFolder(root, request) {
  const direction = request?.direction
  if (!['json2txt', 'txt2json'].includes(direction)) throw new Error('转换方向须为 json2txt 或 txt2json')
  const folderInput = typeof request?.folder === 'string' ? request.folder.trim() : ''
  if (!folderInput) throw new Error('请填写要转换的文件夹')
  // 用 resolve 而不是 join：join 不会因为第二个参数是绝对路径而重置基准
  // （join('E:\\ws', 'D:\\x') → 'E:\ws\D:\x'），所以选工作区外目录时必然报「不存在」。
  // 现在的语义与选择器一致：绝对路径/盘符直接用，相对路径相对工作区解析。
  const looksAbsolute = isAbsolute(folderInput) || /^[a-zA-Z]:[\\/]/.test(folderInput)
  const folder = looksAbsolute ? resolve(folderInput) : resolve(root, folderInput)
  if (!existsSync(folder) || !statSync(folder).isDirectory()) throw new Error(`文件夹不存在：${folderInput}`)

  const extra = Array.isArray(request?.extra) ? request.extra : []
  const names = Object.fromEntries(classNamesOf(extra).map((name, index) => [index, name]))
  // 类别 ID 由每个 shape 自己的 label 决定；文件夹名就是作物代号时也用它兜底无 label 的 shape。
  const folderCrop = basename(folder)
  const crop = typeof request?.crop === 'string' && request.crop.trim()
    ? request.crop.trim()
    : (classIdOf(folderCrop, extra) >= 0 ? folderCrop : '')
  const overwrite = request?.overwrite === true
  const sourceExt = direction === 'json2txt' ? '.json' : '.txt'
  const targetExt = direction === 'json2txt' ? '.txt' : '.json'

  const sources = listFolder(folder, new RegExp(`\\${sourceExt}$`, 'i'))
  const images = listFolder(folder, imagePattern)
  const imageByName = new Map(images.map((name) => [basename(name, extname(name)), name]))

  const converted = []
  const skipped = []
  const failed = []
  for (const name of sources) {
    const stem = basename(name, extname(name))
    const targetPath = join(folder, `${stem}${targetExt}`)
    if (existsSync(targetPath) && !overwrite) { skipped.push({ name, reason: `已存在 ${stem}${targetExt}` }); continue }
    try {
      if (direction === 'json2txt') {
        const data = JSON.parse(readFileSync(join(folder, name), 'utf8'))
        if (!Number.isInteger(data?.imageWidth) || !Number.isInteger(data?.imageHeight)) throw new Error('JSON 缺少 imageWidth/imageHeight')
        const shapes = Array.isArray(data.shapes) ? data.shapes : []
        if (!shapes.length) throw new Error('JSON 没有多边形（空标注无法确定类别）')
        // 每个 shape 各自按 label 取类别 ID；未登记就报错，避免写出错误编号。
        const lines = shapes.map((shape) => {
          const label = typeof shape.label === 'string' && shape.label.trim() ? shape.label.trim() : crop
          const classId = classIdOf(label, extra)
          if (classId < 0) throw new Error(`未登记类别：${label}`)
          return labelMeToYolo({ ...data, shapes: [shape] }, classId)
        }).filter(Boolean)
        writeFileSync(targetPath, lines.join('\n'))
        converted.push({ name, target: `${stem}${targetExt}`, shapes: shapes.length })
      } else {
        const imageName = imageByName.get(stem)
        if (!imageName) throw new Error('同目录找不到同名图片，无法确定宽高')
        const size = imageSizeOf(join(folder, imageName))
        if (!size) throw new Error(`无法解析图片尺寸：${imageName}`)
        const text = readFileSync(join(folder, name), 'utf8')
        if (!text.trim()) throw new Error('TXT 为空（0 行），空标注无法还原为多边形')
        const data = yoloToLabelMe(text, { imageWidth: size.width, imageHeight: size.height, imagePath: imageName, names })
        writeFileSync(targetPath, JSON.stringify({ ...data, cacheCrop: crop || data.shapes[0]?.label }, null, 2))
        converted.push({ name, target: `${stem}${targetExt}`, shapes: data.shapes.length })
      }
    } catch (error) { failed.push({ name, reason: error.message }) }
  }

  return {
    direction,
    folder: relative(root, folder).split('\\').join('/'),
    source: `${sourceExt} 文件 ${sources.length} 个`,
    converted,
    skipped,
    failed,
    summary: { total: sources.length, converted: converted.length, skipped: skipped.length, failed: failed.length },
  }
}
