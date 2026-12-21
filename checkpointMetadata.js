import { existsSync, readFileSync } from 'node:fs'
import { dirname, basename, join, relative } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { parse as parseCsv } from 'csv-parse/sync'

export function createMetadataReader(root) {
  const cache = new Map()
  return (path, name) => {
    const folder = dirname(join(root, path))
    const run = ['weights', 'checkpoints'].includes(basename(folder)) ? dirname(folder) : folder
    if (!cache.has(run)) {
      let args = {}, rows = [], error = null
      try {
        if (existsSync(join(run, 'args.yaml'))) args = parseYaml(readFileSync(join(run, 'args.yaml'), 'utf8')) ?? {}
        if (existsSync(join(run, 'results.csv'))) rows = parseCsv(readFileSync(join(run, 'results.csv'), 'utf8'), { columns: (headers) => headers.map((header) => header.trim()), skip_empty_lines: true, trim: true })
      } catch { error = '运行元数据解析失败' }
      cache.set(run, { args, rows, error })
    }
    const { args, rows, error } = cache.get(run)
    const finite = (value) => value !== undefined && value !== '' && Number.isFinite(Number(value)) ? Number(value) : null
    const file = basename(path)
    const row = file.toLowerCase() === 'last.pt' ? rows.at(-1) : null
    const scores = rows.map((item) => finite(item['metrics/mAP50-95(M)'])).filter((value) => value !== null)
    return {
      family: /^[BDF]/i.exec(name)?.[0]?.toUpperCase() ?? null,
      algorithm: /^([BDF]\d+[a-z]?)/i.exec(name)?.[1] ?? null,
      // data/model 的扁平目录用 __ 连接层级，因此按 / 与 __ 双重切分后再找阶段标记。
      stage: path.split(/\/|__/).filter(Boolean).toReversed().find((part) => /^(GL|FQ|HL|HG)$/i.test(part))?.toUpperCase() ?? null,
      resolution: Number.isFinite(args.imgsz) ? args.imgsz : null,
      plannedEpochs: finite(args.epochs),
      completedEpochs: finite(rows.at(-1)?.epoch),
      patience: finite(args.patience),
      epoch: row ? finite(row.epoch) : null,
      map5095: row ? finite(row['metrics/mAP50-95(M)']) : null,
      runBestMap5095: scores.length ? Math.max(...scores) : null,
      metricSource: rows.length ? relative(root, join(run, 'results.csv')).replaceAll('\\', '/') : null,
      metricScope: '运行自身 val · Mask mAP50–95 · 非独立 TEST；文件值按 last 与末轮 CSV 关联，未加载权重核验',
      metadataError: error,
    }
  }
}