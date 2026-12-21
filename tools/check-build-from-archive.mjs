// 端到端验证：从归档池 datasets/clean_source 建一个小数据集，检查类 ID 是否按新数据集的表重写。
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildDataset, sourceClassNames } from '../datasetBuilder.js'

const realRoot = process.env.SEEDS_WORKSPACE_ROOT ?? join(import.meta.dirname, '..', 'workspace')
const pool = join(realRoot, 'datasets', 'clean_source')
if (!existsSync(pool)) { console.log('pool missing'); process.exit(0) }

// 在临时目录里造一个最小工作区，源用符号链接不现实（Windows），所以直接把池子复制两作物的一小撮
const root = mkdtempSync(join(tmpdir(), 'build-from-archive-'))
try {
  const crops = ['GL', 'Corn']
  for (const crop of crops) {
    for (const split of ['train', 'val']) {
      for (const kind of ['images', 'labels']) {
        const from = join(pool, crop, kind, split)
        if (!existsSync(from)) continue
        const to = join(root, 'datasets', 'clean_source', crop, kind, split)
        execFileSync('powershell.exe', ['-NoProfile', '-Command', `New-Item -ItemType Directory -Force -Path '${to}' | Out-Null`], { windowsHide: true })
        const files = readdirSync(from).slice(0, 6)
        for (const name of files) {
          const text = kind === 'labels' ? readFileSync(join(from, name), 'utf8') : readFileSync(join(from, name))
          writeFileSync(join(to, name), text)
        }
      }
    }
  }
  writeFileSync(join(root, 'datasets', 'clean_source', 'dataset.json'), readFileSync(join(pool, 'dataset.json')))

  const names = sourceClassNames(join(root, 'datasets', 'clean_source'))
  console.log(`source table: ${names.length} classes; GL at #${names.indexOf('GL')}, Corn at #${names.indexOf('Corn')}`)

  const report = buildDataset(root, {
    id: 'trainFromArchive',
    seed: 42,
    sourceRoot: 'datasets/clean_source',
    plan: [
      { crop: 'GL', total: 4, trainRatio: 8, valRatio: 2, testRatio: 0 },
      { crop: 'Corn', total: 4, trainRatio: 8, valRatio: 2, testRatio: 0 },
    ],
  })
  console.log(`built ${report.id}: names=${report.names.join(',')}`)
  console.log(`sourceNames recorded: ${(report.sourceNames ?? []).length}`)

  // 目标表里 GL=0、Corn=4（四类之后第一个额外类别）
  for (const [crop, expected] of [['GL', 0], ['Corn', 4]]) {
    const dir = join(root, 'data', 'dataset', report.id, crop, 'labels', 'train')
    const ids = new Set()
    for (const name of readdirSync(dir)) {
      for (const line of readFileSync(join(dir, name), 'utf8').split(/\r?\n/)) {
        if (line.trim()) ids.add(Number(line.trim().split(/\s+/)[0]))
      }
    }
    const ok = ids.size === 1 && ids.has(expected)
    console.log(`${ok ? 'OK  ' : 'FAIL'} ${crop}: ids=${[...ids].join(',')} expected=${expected}`)
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}
