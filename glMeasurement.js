import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { inside } from './datasetSets.js'
import { DEFAULT_PYTHON } from './serverConfig.js'

const checkpoint = 'new20261001/lambda/00_GL1280_MOTHER_seed202608281/weights/best.pt'
const script = 'new20261001/lambda/gl1280_appearance_audit.py'
const imagePattern = /\.(jpg|jpeg|png)$/i

export function measurementSource(root, input) {
  if (typeof input !== 'string' || !input.trim() || isAbsolute(input) || /^[a-zA-Z]:/.test(input)) throw new Error('请输入工作区内的相对图片目录')
  const folder = resolve(root, input)
  if (!inside(root, folder) || !existsSync(folder) || !statSync(folder).isDirectory()) throw new Error('图片目录不存在或不在工作区内')
  if (!inside(realpathSync(root), realpathSync(folder))) throw new Error('图片目录不能通过链接指向工作区外')
  const entries = readdirSync(folder, { withFileTypes: true })
  if (entries.some((entry) => entry.isSymbolicLink() && imagePattern.test(entry.name))) throw new Error('图片文件不能通过链接指向工作区外')
  const images = entries.filter((entry) => entry.isFile() && imagePattern.test(entry.name))
  if (!images.length) throw new Error('目录中没有 JPG 或 PNG 图片')
  if (images.some((entry) => !inside(realpathSync(root), realpathSync(join(folder, entry.name))))) throw new Error('图片文件不能通过链接指向工作区外')
  return { folder, source: relative(root, folder).split(sep).join('/'), imagesCount: images.length }
}

export function createGlMeasurement(root, options = {}) {
  const parent = resolve(root, '..')
  const outputRoot = resolve(root, 'gl_measurements')
  const python = options.python || DEFAULT_PYTHON
  const start = options.spawn || spawn
  let job = null
  let sequence = 0

  function result(id) {
    if (!/^gl-\d{13}-\d+$/.test(id)) throw new Error('无效测量编号')
    const report = resolve(outputRoot, id, 'features.json')
    if (!existsSync(report)) throw new Error('测量结果不存在')
    return JSON.parse(readFileSync(report, 'utf8'))
  }

  function launch(input) {
    if (job?.state === 'running') throw new Error('GL 测量正在运行，请等待完成')
    const source = measurementSource(root, input)
    // 权重优先从**工作区内**找。历史布局把它放在数据根的上一级
    // （`<dataRoot>/../new20261001/...`），但自包含包的工作区就是顶层，
    // 再往上一级就跑出包外了。两条路都试：先内后外，老环境不受影响。
    const model = [resolve(root, checkpoint), resolve(parent, checkpoint)].find((path) => existsSync(path)) ?? resolve(root, checkpoint)
    const runner = resolve(root, script)
    if (!existsSync(model) || !existsSync(runner)) throw new Error('GL 模型权重或测量脚本不存在')
    if (!isAbsolute(python) || !existsSync(python)) throw new Error('未配置有效的测量 Python 解释器（GL_MEASURE_PYTHON）')
    const id = `gl-${Date.now()}-${++sequence}`
    const folder = resolve(outputRoot, id)
    mkdirSync(folder, { recursive: true })
    const args = [runner, '--model', model, '--images', source.folder, '--out', resolve(folder, 'features.csv')]
    const child = start(python, args, { cwd: root, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
    job = { id, source: source.source, imagesCount: source.imagesCount, state: 'running' }
    let stderr = ''
    child.stderr?.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4096) })
    child.once('error', (error) => { if (job?.id === id) job = { ...job, state: 'error', error: error.message } })
    child.once('close', (code) => {
      if (job?.id !== id || job.state === 'error') return
      try {
        if (code !== 0) throw new Error(stderr || `测量进程退出：${code}`)
        job = { ...job, state: 'done', report: result(id) }
      } catch (error) { job = { ...job, state: 'error', error: error.message } }
    })
    return { ...job }
  }

  return { launch, current: () => job, result, outputRoot }
}