// 把本地标注库**全量**推到 SeedShelf（匿名上传，不需要管理账号）。
//
// 为什么要单独一个脚本、而不是在页面上点 20 次：
//   ① 页面一次只能传一个作物，20 个作物点 20 轮，中途断了没法续；
//   ② 全量 3418 张 / 1.5 GB，必须能看到逐作物进度与失败明细；
//   ③ 断线重来要能跳过已完成的作物（靠 --resume 读进度文件）。
//
// 走的是本机已有的同一套接口（/api/seedshelf/plan 与 /push），
// 不另写一条上传通道 —— 否则「页面能传、脚本传不了」这种分叉迟早出问题。
//
// ⚠ 上传任务存在**服务端内存**里。所以别对着 `npm run dev` 跑这个脚本：
//    dev server 在你改任何源文件时都会自动重启，重启就把任务丢了。
//    正确做法是另起一个 `npm run start -- --port 5180`（preview，不监听文件），
//    再用 SEEDS_BASE=http://127.0.0.1:5180 指过去。
//
// 用法：
//   node tools/upload-all.mjs                      # 预演，只打印每个作物会传多少
//   node tools/upload-all.mjs --apply              # 真传
//   node tools/upload-all.mjs --apply --resume     # 跳过已经全部入库的作物
//   node tools/upload-all.mjs --apply --crop=FQ    # 只传一个作物（先试水）
//   SEEDS_BASE=http://127.0.0.1:5180 node tools/upload-all.mjs --apply --resume
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const APP = resolve(import.meta.dirname, '..')
const STATE_FILE = join(APP, 'output', 'seedshelf-upload-state.json')
const BASE = (process.env.SEEDS_BASE || 'http://127.0.0.1:5178').replace(/\/+$/, '')

const args = process.argv.slice(2)
const APPLY = args.includes('--apply')
const RESUME = args.includes('--resume')
const ONLY = args.find((a) => a.startsWith('--crop='))?.slice('--crop='.length)

// 与本机服务同源：所有接口都要求 Origin 与 Host 一致（localOrigin 守卫）
const headers = { Origin: BASE, 'Content-Type': 'application/json' }

async function call(path, init = {}) {
  // body 传对象时要自己 stringify：直接把对象交给 fetch 会变成 "[object Object]"，
  // 服务端 JSON.parse 立刻报错（踩过一次，报错信息还很误导）。
  const body = init.body && typeof init.body === 'object' ? JSON.stringify(init.body) : init.body
  const response = await fetch(`${BASE}${path}`, { ...init, body, headers })
  const payload = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(`${path} → HTTP ${response.status}：${payload.error ?? '未知错误'}`)
  return payload
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

function readState() {
  try {
    const parsed = JSON.parse(readFileSync(STATE_FILE, 'utf8'))
    return { crops: parsed?.crops ?? {} }
  } catch { return { crops: {} } }
}
function writeState(state) {
  mkdirSync(dirname(STATE_FILE), { recursive: true })
  writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
}

/**
 * 等上传任务跑完，期间打印进度。上游扫描要几分钟，所以超时给到 30 分钟。
 *
 * `idle` 一律当失败：服务端把上传任务放在**内存**里，dev server 因改文件重启
 * 就会把任务丢掉、轮询立刻看到 idle。以前这里把 idle 当「已完成」，
 * 于是整批作物被标成「done / 入库 0 / 失败 0」—— 明明一张都没传（踩过）。
 */
async function waitJob(label, timeoutMs = 30 * 60 * 1000) {
  const deadline = Date.now() + timeoutMs
  let last = ''
  let sawRunning = false
  while (Date.now() < deadline) {
    const job = await call('/api/seedshelf/push')
    const line = `${job.state} ${job.phase ?? ''} ${job.progress?.done ?? 0}/${job.progress?.total ?? 0}`
    if (line !== last) { console.log(`    ${line}`); last = line }
    if (job.state === 'running') { sawRunning = true; await sleep(3000); continue }
    if (job.state === 'idle') {
      throw new Error(`上传任务丢了（服务端返回 idle）${sawRunning ? '，很可能是服务重启打断了它' : ''}`)
    }
    return job
  }
  throw new Error(`${label} 等待超时（30 分钟）`)
}

async function main() {
  console.log(`服务地址：${BASE}`)
  const health = await call('/api/seedshelf/health')
  console.log(`上游：live=${health.live?.status} ready=${health.ready?.status}`)
  if (health.live?.status !== 'alive' || health.ready?.status !== 'ready') {
    throw new Error('上游不可用，先确认网络与 https://seedrbs.smarttwig.cn 状态')
  }

  const inventory = await call('/api/labeled-samples')
  // 返回形状是 { root, crops: [{ name, images, annotated, labelKinds }] }
  const crops = (inventory?.crops ?? []).map((row) => row.name).filter(Boolean)
  console.log(`标注库作物：${crops.length} 个`)

  const state = readState()

  // 先整体预演一遍：看清每个作物能传多少、会被跳过多少
  const rows = []
  for (const crop of crops) {
    if (ONLY && crop !== ONLY) continue
    const one = await call('/api/seedshelf/plan', { method: 'POST', body: { crop } })
    rows.push({ crop, total: one.total, ready: one.summary.ready, skipped: one.summary.skipped })
  }
  const readyTotal = rows.reduce((sum, row) => sum + row.ready, 0)
  console.log('')
  for (const row of rows) {
    const prev = state.crops[row.crop]
    const mark = prev?.state === 'done' ? ` [已传 ${prev.ready}]` : prev?.state ? ` [上轮 ${prev.state} ${prev.ready ?? 0}]` : ''
    console.log(`  ${row.crop.padEnd(18)} 总 ${String(row.total).padStart(4)}  可传 ${String(row.ready).padStart(4)}  跳过 ${String(row.skipped).padStart(3)}${mark}`)
  }
  console.log(`\n合计可传 ${readyTotal} 组`)

  if (!APPLY) {
    console.log('\n这是预演。加 --apply 才会真正上传。')
    return
  }

  console.log('')
  let uploaded = 0
  let failedCrops = 0
  let skippedCrops = 0

  for (const row of rows) {
    // 只有「真的全部入库过」才跳过；被中断的那批会重传。
    const previous = state.crops[row.crop]
    if (RESUME && previous?.state === 'done' && (previous.ready ?? 0) > 0 && (previous.failed ?? 0) === 0) {
      console.log(`跳过 ${row.crop}（已传 ${previous.ready} 组）`)
      skippedCrops += 1
      continue
    }
    if (!row.ready) { console.log(`跳过 ${row.crop}（没有可传的组）`); skippedCrops += 1; continue }

    console.log(`\n▶ ${row.crop}：${row.ready} 组${previous ? `（上轮 ${previous.state ?? '未完成'}，重传）` : ''}`)
    let job
    try {
      const started = await call('/api/seedshelf/push', { method: 'POST', body: { crop: row.crop, species: row.crop } })
      if (started.state === 'running') await waitJob(row.crop)
      job = await call('/api/seedshelf/push')
    } catch (error) {
      failedCrops += 1
      state.crops[row.crop] = { state: 'interrupted', error: error.message, at: new Date().toISOString() }
      writeState(state)
      console.log(`  ✗ ${error.message}`)
      console.log('  （继续下一个作物；下次加 --resume 会重传这一个）')
      continue
    }

    if (job.state !== 'done' || !job.result) {
      failedCrops += 1
      state.crops[row.crop] = { state: 'error', error: job.error ?? `未知状态 ${job.state}`, at: new Date().toISOString() }
      writeState(state)
      console.log(`  ✗ 失败：${job.error ?? job.state}`)
      continue
    }

    const summary = job.result.summary ?? {}
    const ready = summary.ready ?? 0
    const bad = summary.failed ?? 0
    uploaded += ready
    if (bad) failedCrops += 1
    state.crops[row.crop] = {
      state: bad === 0 ? 'done' : 'partial',
      batchId: job.result.batchId ?? null,
      ready,
      failed: bad,
      at: new Date().toISOString(),
    }
    writeState(state)
    console.log(`  ✓ 批次 ${job.result.batchId ?? '?'}  入库 ${ready} / 失败 ${bad}`)
    if (bad) {
      for (const item of (job.result.groups ?? []).filter((entry) => !entry.ok).slice(0, 8)) {
        console.log(`      失败：${item.imageName} — ${item.reason}`)
      }
    }
  }

  console.log(`\n本轮入库 ${uploaded} 组；失败作物 ${failedCrops} 个；跳过 ${skippedCrops} 个`)
  console.log(`进度记在 ${STATE_FILE}`)

  // 汇总本地账本，直接回答「到底上去多少」
  const totals = Object.entries(state.crops).reduce((acc, [, value]) => {
    acc.ready += value.ready ?? 0
    acc.failed += value.failed ?? 0
    return acc
  }, { ready: 0, failed: 0 })
  console.log(`账本累计：入库 ${totals.ready} 组，失败 ${totals.failed} 组（目标 3418）`)
}

main().catch((error) => { console.error(`\n中断：${error.message}`); process.exit(1) })
