// Upload every crop folder in the annotation library to SeedShelf, one crop at a
// time, and keep a Markdown ledger in sync after each crop finishes.
//
// Why a standalone script instead of the web UI: the whole library is ~3700
// images / ~2.8 GB, which is an hour-plus of wall time. The UI's job runner is a
// singleton sized for one crop at a time and the browser tab has to stay open.
// This runs unattended, appends to a ledger, and records enough state to resume
// after an interruption without re-uploading finished crops.
//
// Usage:
//   node tools/push-all-to-seedshelf.mjs --dry-run
//   node tools/push-all-to-seedshelf.mjs
//   node tools/push-all-to-seedshelf.mjs --only="Faba Bean,GL" --resume
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, extname, join, resolve } from 'node:path'

import { createSeedShelfBridge, planUpload } from '../seedshelfBridge.js'
import { loadConfig } from '../serverConfig.js'

const LEDGER = resolve(import.meta.dirname, '..', 'output', 'seedshelf-upload-ledger.md')
const STATE = resolve(import.meta.dirname, '..', 'output', 'seedshelf-upload-state-v2.json')

const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')
const resume = args.includes('--resume')
const recheck = args.includes('--recheck')
const onlyArg = args.find((value) => value.startsWith('--only='))
const only = onlyArg ? onlyArg.slice('--only='.length).split(',').map((s) => s.trim()).filter(Boolean) : null

const config = loadConfig()
const root = config.workspaceRoot
const libraryRoot = join(root, 'data', 'labeled_dataset')
if (!existsSync(libraryRoot)) {
  console.error(`annotation library not found: ${libraryRoot}`)
  process.exit(1)
}

const IMAGE = /\.(jpg|jpeg|png|webp)$/i

/** Crop folders with image count and byte size, sorted by name. */
function listCrops() {
  return readdirSync(libraryRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => {
      const folder = join(libraryRoot, entry.name)
      const images = readdirSync(folder, { withFileTypes: true })
        .filter((item) => item.isFile() && IMAGE.test(item.name))
        .map((item) => statSync(join(folder, item.name)).size)
      return {
        crop: entry.name,
        images: images.length,
        bytes: images.reduce((total, size) => total + size, 0),
      }
    })
    .filter((item) => item.images > 0)
    .sort((left, right) => left.crop.localeCompare(right.crop, 'en'))
}

function readState() {
  if (!existsSync(STATE)) return { crops: {} }
  try {
    return JSON.parse(readFileSync(STATE, 'utf8'))
  } catch {
    return { crops: {} }
  }
}

function saveState(state) {
  mkdirSync(resolve(STATE, '..'), { recursive: true })
  writeFileSync(STATE, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
}

const mb = (bytes) => `${(bytes / 1048576).toFixed(1)} MiB`
const stamp = (iso) => (iso ? iso.replace('T', ' ').slice(0, 19) : '—')

/**
 * Rewrite the whole ledger from state on every update.
 *
 * Appending would be faster, but a rewritten file is always self-consistent:
 * a crash mid-append can leave a half-written row, while a full rewrite either
 * lands or does not. The file is small (tens of rows).
 */
function writeLedger(crops, state, meta) {
  const rows = crops.map((item) => {
    const record = state.crops[item.crop]
    const status = record?.state ?? 'pending'
    const badge = status === 'done' ? '✅ 完成'
      : status === 'partial' ? '⚠️ 部分失败'
        : status === 'failed' ? '❌ 失败'
          : status === 'running' ? '⏳ 上传中'
            : '⬜ 待上传'
    return {
      crop: item.crop,
      images: item.images,
      size: mb(item.bytes),
      status: badge,
      ready: record?.ready ?? 0,
      failed: record?.failed ?? 0,
      unconfirmed: record?.unconfirmed ?? 0,
      batchId: record?.batchId ?? '—',
      at: stamp(record?.at),
      note: record?.note ?? '',
    }
  })

  const doneCrops = rows.filter((row, index) => state.crops[crops[index].crop]?.state === 'done').length
  const readyTotal = rows.reduce((total, row) => total + row.ready, 0)
  const failedTotal = rows.reduce((total, row) => total + row.failed, 0)
  const unconfirmedTotal = rows.reduce((total, row) => total + row.unconfirmed, 0)
  const uploadedCrops = rows.filter((row, index) => state.crops[crops[index].crop]).length
  const totalImages = rows.reduce((total, row) => total + row.images, 0)

  const lines = [
    '# SeedShelf 上传台账',
    '',
    `> 由 \`tools/push-all-to-seedshelf.mjs\` 自动维护，每传完一个作物重写一次。`,
    `> 目标站点：${meta.origin}`,
    `> 本次开始：${meta.startedAt}`,
    `> 最后更新：${new Date().toISOString().replace('T', ' ').slice(0, 19)}`,
    '',
    '## 总览',
    '',
    '| 项目 | 数值 |',
    '| --- | ---: |',
    `| 作物数 | ${doneCrops} / ${rows.length} 完成 |`,
    `| 图片数 | ${readyTotal} / ${totalImages} 入库 |`,
    `| 失败数 | ${failedTotal} |`,
    `| 未确认数 | ${unconfirmedTotal} |`,
    `| 已尝试作物 | ${uploadedCrops} / ${rows.length} |`,
    '',
    '## 逐作物明细',
    '',
    '| 作物 | 图片 | 体积 | 状态 | 入库 | 失败 | 未确认 | 批次 ID | 完成时间 | 备注 |',
    '| --- | ---: | ---: | --- | ---: | ---: | ---: | --- | --- | --- |',
    ...rows.map((row) =>
      `| ${row.crop} | ${row.images} | ${row.size} | ${row.status} | ${row.ready} | ${row.failed} | ${row.unconfirmed} | \`${row.batchId}\` | ${row.at} | ${row.note} |`),
    '',
    '## 说明',
    '',
    '- **入库** = SeedShelf 返回 `state=ready` 的组数，只有 ready 才算真正入库。',
    '- **未确认** = 轮询到 5 分钟上限时上游仍在处理（`pending`/`processing`）。**这不是失败**，',
    '  用 `--recheck` 复查批次即可确认真实状态。',
    '- **入库 ≠ 公开可见**：`/public/assets` 只列 `ready` **且** `review=accepted` 的标本，',
    '  而审核只能在站端管理后台做。所以刚传完时站端公开列表可能是 0，',
    '  这不代表上传失败 —— 以上传过程中的 ready 计数和批次 ID 为准。',
    '- 图片与同名 `.txt`（YOLO polygon，首列 `0`）成对上传；`.json` 会在缺 txt 时现场转换。',
    '- 单张上限 20 MiB、单个标注上限 4 MiB，超限计入「失败」并写明原因。',
    '- 断点续传：已完成（`state=done`）的作物在 `--resume` 下跳过，状态存于 `output/seedshelf-upload-state-v2.json`。',
    '- 空标注（无目标的背景负例，如 `Package1_Corn/inc29_c21__IMG_20261106_210209`）会被跳过，属预期。',
    '',
  ]
  mkdirSync(resolve(LEDGER, '..'), { recursive: true })
  writeFileSync(LEDGER, lines.join('\n'), 'utf8')
}

async function main() {
  const allCrops = listCrops()
  const crops = only ? allCrops.filter((item) => only.includes(item.crop)) : allCrops
  if (!crops.length) {
    console.error('no crops selected')
    process.exit(1)
  }

  const state = readState()
  const meta = {
    origin: config.seedshelf?.origin ?? process.env.SEEDSHELF_ORIGIN ?? '(default)',
    startedAt: new Date().toISOString().replace('T', ' ').slice(0, 19),
  }

  // ---- recheck: ask the upstream for the real state of every batch we recorded
  if (recheck) {
    const origin = (config.seedshelf?.origin ?? 'https://seedrbs.smarttwig.cn').replace(/\/+$/, '')
    console.log(`rechecking ${Object.keys(state.crops).length} recorded batch(es) against ${origin}`)
    for (const [crop, record] of Object.entries(state.crops)) {
      if (!record?.batchId) continue
      try {
        const response = await fetch(`${origin}/api/v1/uploads/batches/${record.batchId}`,
          { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(30000) })
        if (!response.ok) {
          console.log(`  ${crop}: HTTP ${response.status}`)
          continue
        }
        const status = await response.json()
        const counts = status.counts ?? { total: 0, ready: 0, failed: 0 }
        const groups = status.groups ?? []
        const stillPending = groups.filter((group) => !['ready', 'failed', 'expired'].includes(group.state))
        const failedGroups = groups.filter((group) => group.state === 'failed' || group.state === 'expired')
        state.crops[crop] = {
          ...record,
          state: counts.failed === 0 && stillPending.length === 0 ? 'done'
            : counts.ready === 0 ? 'failed' : 'partial',
          ready: counts.ready,
          failed: counts.failed,
          unconfirmed: stillPending.length,
          at: new Date().toISOString(),
          note: [
            stillPending.length ? `${stillPending.length} 组仍未确认` : '',
            ...failedGroups.slice(0, 5).map((group) => `${group.client_group_id}: ${group.error ?? 'failed'}`),
          ].filter(Boolean).join('；').slice(0, 300),
        }
        const delta = counts.ready - (record.ready ?? 0)
        const mark = delta === 0 ? '' : `  (${delta > 0 ? '+' : ''}${delta})`
        console.log(`  ${crop}: ready=${counts.ready} failed=${counts.failed} pending=${stillPending.length}${mark}`)
        saveState(state)
      } catch (error) {
        console.log(`  ${crop}: ERROR ${error.message}`)
      }
    }
    writeLedger(allCrops, state, meta)
    const readyTotal = Object.values(state.crops).reduce((total, record) => total + (record.ready ?? 0), 0)
    const failedTotal = Object.values(state.crops).reduce((total, record) => total + (record.failed ?? 0), 0)
    console.log(`\nrecheck finished: ${readyTotal} ready, ${failedTotal} failed`)
    return
  }

  const totalImages = crops.reduce((total, item) => total + item.images, 0)
  const totalBytes = crops.reduce((total, item) => total + item.bytes, 0)
  console.log(`crops   : ${crops.length}`)
  console.log(`images  : ${totalImages}`)
  console.log(`size    : ${mb(totalBytes)}`)
  console.log(`ledger  : ${LEDGER}`)
  console.log(`mode    : ${dryRun ? 'DRY-RUN' : 'UPLOAD'}`)

  // Write the ledger up front so "what will be uploaded" is visible immediately.
  writeLedger(allCrops, state, meta)

  if (dryRun) {
    for (const item of crops) {
      const plan = planUpload(root, { crop: item.crop })
      console.log(`  ${item.crop}: ${plan.summary.ready}/${plan.summary.total} ready, ${plan.summary.skipped} skipped`)
      for (const skipped of plan.skipped.slice(0, 3)) {
        console.log(`      skipped ${skipped.name}: ${skipped.reason}`)
      }
    }
    console.log('\n(dry run: nothing uploaded)')
    return
  }

  const bridge = createSeedShelfBridge(config.seedshelf ?? {})
  let index = 0
  for (const item of crops) {
    index += 1
    const existing = state.crops[item.crop]
    if (resume && existing?.state === 'done') {
      console.log(`[${index}/${crops.length}] ${item.crop}: already done, skipping (--resume)`)
      continue
    }

    console.log(`\n[${index}/${crops.length}] ${item.crop}  ${item.images} images  ${mb(item.bytes)}`)
    state.crops[item.crop] = {
      state: 'running',
      ready: 0,
      failed: 0,
      batchId: existing?.batchId ?? null,
      at: new Date().toISOString(),
      note: '',
    }
    saveState(state)
    writeLedger(allCrops, state, meta)

    try {
      const result = await bridge.push(root, { crop: item.crop, species: item.crop }, {
        onProgress: (progress) => {
          if (progress.phase === 'files' && progress.done % 25 === 0) {
            console.log(`    files ${progress.done}/${progress.total}`)
          }
          if (progress.phase === 'checking') {
            console.log(`    checking ready=${progress.ready ?? 0} failed=${progress.failed ?? 0}`)
          }
        },
      })
      const ready = result.summary.ready
      const failed = result.summary.failed
      const unconfirmed = result.summary.unconfirmed ?? 0
      const failedNames = result.groups.filter((group) => !group.ok && !group.unconfirmed).slice(0, 5)
      // `unconfirmed` means the poll deadline passed while the upstream was still
      // working. It is NOT a failure -- a batch reported this way finished 95/95
      // ready a minute later. Record it separately so nobody chases ghosts.
      state.crops[item.crop] = {
        state: failed === 0 && unconfirmed === 0 ? 'done'
          : ready === 0 && failed > 0 ? 'failed'
            : 'partial',
        ready,
        failed,
        unconfirmed,
        batchId: result.batchId ?? null,
        at: new Date().toISOString(),
        note: [
          unconfirmed ? `${unconfirmed} 组超时未确认（上游仍在处理，稍后复查批次）` : '',
          ...failedNames.map((group) => `${group.imageName}: ${group.reason}`),
        ].filter(Boolean).join('；').slice(0, 300),
      }
      console.log(`    => ready=${ready} failed=${failed} unconfirmed=${unconfirmed}`)
    } catch (error) {
      state.crops[item.crop] = {
        state: 'failed',
        ready: 0,
        failed: item.images,
        batchId: existing?.batchId ?? null,
        at: new Date().toISOString(),
        note: String(error.message ?? error).slice(0, 300),
      }
      console.error(`    => ERROR ${error.message}`)
    }
    saveState(state)
    writeLedger(allCrops, state, meta)
  }

  const done = Object.values(state.crops).filter((record) => record.state === 'done').length
  const readyTotal = Object.values(state.crops).reduce((total, record) => total + (record.ready ?? 0), 0)
  console.log(`\nfinished: ${done} crops fully uploaded, ${readyTotal} images ready`)
  console.log(`ledger: ${LEDGER}`)
}

if (!existsSync(join(root, 'data', 'labeled_dataset'))) {
  console.error(`workspace root looks wrong: ${root}`)
  process.exit(1)
}
await main()
