import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

const ignored = new Set(['.git', 'node_modules', 'dist', '__pycache__'])

function runKey(value) {
  const normalized = value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').trim().replaceAll('\\', '/').replace(/\/+/g, '/')
  const marker = normalized.toLowerCase().indexOf('cil_20260910/')
  return (marker >= 0 ? normalized.slice(marker) : normalized).toLowerCase()
}

export function readEarlyStops(root) {
  const stops = new Map()
  function visit(folder) {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const file = join(folder, entry.name)
      if (entry.isDirectory()) {
        if (!ignored.has(entry.name)) visit(file)
      } else if (entry.isFile() && /\.(log|err|out|txt)$/i.test(entry.name) && statSync(file).size < 20_000_000) {
        let current = null
        let early = null
        for (const raw of readFileSync(file, 'utf8').split(/\r?\n/)) {
          const line = raw.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
          const logging = line.match(/Logging results to\s+(.+)/)
          if (logging) { current = runKey(logging[1]); early = null; stops.delete(current) }
          const stopped = line.match(/EarlyStopping:.*last (\d+) epochs\. Best results observed at epoch (\d+)/)
          if (current && stopped) early = { patience: Number(stopped[1]), bestEpoch: Number(stopped[2]) }
          const completed = line.match(/^(\d+) epochs completed/)
          if (current && early && completed) stops.set(current, { ...early, completedEpochs: Number(completed[1]) })
        }
      }
    }
  }
  visit(root)
  return stops
}

export function completionStatus(path, metadata, stops) {
  const { plannedEpochs, completedEpochs, patience } = metadata
  if (!(plannedEpochs > 1) || !(completedEpochs > 1)) return null
  const file = path.split('/').at(-1)
  const explicitEpoch = /^epoch(\d+)\.pt$/i.exec(file)
  if (explicitEpoch && Number(explicitEpoch[1]) <= 1) return null
  if (completedEpochs >= plannedEpochs) return '跑满 epoch'
  const run = path.replace(/\/(weights|checkpoints)\/[^/]+$/i, '').replace(/\/[^/]+\.pt$/i, '')
  const key = runKey(run)
  const evidence = [...stops.entries()].find(([candidate]) => candidate === key || candidate.endsWith(`/${key}`))?.[1]
  if (evidence && evidence.completedEpochs === completedEpochs && evidence.patience === patience && evidence.completedEpochs - evidence.bestEpoch === patience) return 'patience 早停'
  return null
}