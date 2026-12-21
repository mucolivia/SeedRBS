import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { spawn } from 'node:child_process'
import { inside } from './datasetSets.js'

const excluded = ['data', 'generated_datasets', '01_training_mother_sets', 'test_sets_gl_fq_hl_hg_20260904', 'test_sets_gl_fq_hl_hg_20260906_retake']
const imagePattern = /\.(jpg|jpeg|png|webp|bmp)$/i

function protectedPath(root, path) {
  return excluded.some((name) => {
    const blocked = resolve(root, name)
    return path === blocked || inside(blocked, path)
  })
}

export function annotationSource(root, input) {
  // 允许工作区**外**的目录：选择器弹的就是 Windows 自己的选文件夹对话框（/api/pick-folder），
  // 任意盘都能选、带回来的是真实绝对路径，
  // 而这里原来一律拒绝绝对路径，于是「选得到、用不了」，报错还只有一句
  // 「请输入工作区内的相对目录」。现在两种都收：
  //   · 相对路径 → 相对工作区解析（原有行为不变）
  //   · 绝对路径 / 带盘符 → 直接用（工作区外时就跳过工作区专属的保护名单，见下）
  if (typeof input !== 'string' || !input.trim()) throw new Error('请选择要标注的图片目录')
  const text = input.trim()
  const folder = isAbsolute(text) || /^[a-zA-Z]:[\\/]/.test(text) ? resolve(text) : resolve(root, text)
  if (!existsSync(folder) || !statSync(folder).isDirectory()) throw new Error(`源目录不存在：${text}`)
  const realRoot = realpathSync(root)
  const realFolder = realpathSync(folder)
  // 可写性判据：只有落在工作区内时才检查「链接不许指向外部」与保护名单。
  // 工作区外的目录没有这套语义（保护名单是「data」「01_training_mother_sets」这类
  // 工作区相对名），硬套会对任何外部目录都判成安全或都不安全，两种都不对。
  const insideWs = realFolder === realRoot || inside(realRoot, realFolder)
  if (insideWs) {
    if (protectedPath(realRoot, realFolder)) throw new Error('不能标注默认集、历史母集、生成集或冻结测试集。请选择未划分的原始图片目录；若需重新标注，请先准备独立副本，以免修改实验原始数据。')
  }
  const entries = readdirSync(realFolder, { withFileTypes: true })
  if (entries.some((entry) => entry.isDirectory() && ['train', 'val', 'test'].includes(entry.name.toLowerCase()))) throw new Error('不能直接标注已划分目录')
  const imageDirectory = join(realFolder, 'images')
  const images = existsSync(imageDirectory) && statSync(imageDirectory).isDirectory() ? imageDirectory : realFolder
  const realImages = realpathSync(images)
  if (insideWs && (!inside(realRoot, realImages) || protectedPath(realRoot, realImages))) throw new Error('图片目录不能指向工作区外或受保护数据')
  const files = readdirSync(images, { withFileTypes: true }).filter((entry) => entry.isFile())
  const imagesCount = files.filter((entry) => imagePattern.test(entry.name)).length
  if (!imagesCount) throw new Error('目录中没有可标注图片')
  const labels = images === realFolder ? realFolder : join(realFolder, 'labels')
  if (labels !== realFolder && existsSync(labels) && (!statSync(labels).isDirectory() || (insideWs && (!inside(realRoot, realpathSync(labels)) || protectedPath(realRoot, realpathSync(labels)))))) throw new Error('标注目录无效')
  // 回给页面的 folder：工作区内用相对路径（原有语义），工作区外用绝对路径 ——
  // 否则会变成 `..\..\x` 这种既看不懂、也不便复制到别处的形式。
  return {
    folder: insideWs ? relative(root, realFolder).split(sep).join('/') : realFolder.split('\\').join('/'),
    insideWorkspace: insideWs,
    images,
    labels,
    imagesCount,
  }
}

export async function launchLabelme(root, input, python, start = spawn) {
  const source = annotationSource(root, input)
  if (!python || !isAbsolute(python) || !existsSync(python)) throw new Error('未配置有效的 LabelMe Python 解释器（LABELME_PYTHON）')
  const args = ['-m', 'labelme', source.images]
  if (source.labels !== source.images) args.push('--output', source.labels)
  const child = start(python, args, { cwd: root, windowsHide: false, stdio: ['ignore', 'ignore', 'pipe'] })
  let stderr = ''
  child.stderr?.on('data', (chunk) => { stderr = (stderr + chunk).slice(-2048) })
  await new Promise((resolveLaunch, rejectLaunch) => {
    const timeout = setTimeout(resolveLaunch, 1500)
    child.once('error', (error) => { clearTimeout(timeout); rejectLaunch(new Error(`无法启动 LabelMe：${error.message}`)) })
    child.once('exit', (code) => {
      clearTimeout(timeout)
      rejectLaunch(new Error(`LabelMe 启动后退出（${code}）：${stderr || '请检查安装与图形桌面环境'}`))
    })
  })
  child.on('error', () => {})
  child.stderr?.resume()
  child.unref()
  return { ...source, pid: child.pid }
}

export async function launchPredictionLabelme(folder, python, start = spawn) {
  if (!existsSync(folder)) throw new Error('预测 Labelme 目录不存在')
  const realFolder = realpathSync(folder)
  if (!statSync(realFolder).isDirectory()) throw new Error('预测 Labelme 目录不存在')
  const entries = readdirSync(realFolder, { withFileTypes: true })
  const images = entries.filter((entry) => entry.isFile() && imagePattern.test(entry.name))
  if (!images.length || images.some((entry) => !existsSync(join(realFolder, `${entry.name.replace(/\.[^.]+$/, '')}.json`)))) throw new Error('请先查看原始结果，确保图片与 JSON 已生成')
  if (!python || !isAbsolute(python) || !existsSync(python)) throw new Error('未配置有效的 LabelMe Python 解释器（LABELME_PYTHON）')
  const child = start(python, ['-m', 'labelme', realFolder], { cwd: dirname(realFolder), windowsHide: false, stdio: ['ignore', 'ignore', 'pipe'] })
  let stderr = ''
  child.stderr?.on('data', (chunk) => { stderr = (stderr + chunk).slice(-2048) })
  await new Promise((resolveLaunch, rejectLaunch) => {
    const timeout = setTimeout(resolveLaunch, 1500)
    child.once('error', (error) => { clearTimeout(timeout); rejectLaunch(new Error(`无法启动 LabelMe：${error.message}`)) })
    child.once('exit', (code) => { clearTimeout(timeout); rejectLaunch(new Error(`LabelMe 启动后退出（${code}）：${stderr || '请检查安装与图形桌面环境'}`)) })
  })
  child.on('error', () => {})
  child.stderr?.resume()
  child.unref()
  return { folder: realFolder, imagesCount: images.length, pid: child.pid }
}