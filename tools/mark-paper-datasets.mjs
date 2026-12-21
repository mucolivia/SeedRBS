// 把论文数据集正式登记进 data/datasets，并逐个标注用途。
// 只改清单字段（dataset.json / protocol.json），不动图片与标签。
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'

const workspace = resolve(import.meta.dirname, '..', 'workspace')
const datasets = join(workspace, 'data', 'datasets')
const now = new Date().toISOString()

const hb19 = join(workspace, '.opencode', 'hb19-relabel-3seed-20261109')
const protocol = JSON.parse(readFileSync(join(hb19, 'protocol.json'), 'utf8'))

function writeJson(path, doc) {
  writeFileSync(path, JSON.stringify(doc, null, 2) + '\n', 'utf8')
  console.log('wrote', path.replace(workspace, 'workspace'))
}

// 1) 十九类主线库副本：清单由 protocol.json 的 19 类表生成
const paper19 = join(datasets, 'hb19_paper19_20261109')
const paper19Manifest = {
  id: 'hb19_paper19_20261109',
  note: '【论文用 · A3/A4 十九类主线】s00–s18 训练池；nc=19，GL 是第 19 类（s18）。'
    + '本目录是从 .opencode/hb19-relabel-3seed-20261109/data 复制的可写副本（2597 train / 732 val），'
    + '权威快照与 730 图评估面板仍在该 .opencode 目录（panels/p00–p18）。',
  names: protocol.names,
  order: protocol.names,
  seed: null,
  createdAt: now,
  state: 'complete',
  paper: true,
  paperRole: 'A3/A4 十九类主线（论文附录 E.1 / K.1）',
  restoredFrom: '.opencode/hb19-relabel-3seed-20261109/data',
  authoritativeSnapshot: '.opencode/hb19-relabel-3seed-20261109',
}
writeJson(join(paper19, 'dataset.json'), paper19Manifest)

// 2) B08 四类全图池：补 createdAt 让它成为可写数据集，并标论文用途
const cleanSource = join(datasets, 'clean_source', 'dataset.json')
const cs = JSON.parse(readFileSync(cleanSource, 'utf8'))
cs.createdAt = cs.createdAt ?? now
cs.note = '【论文用 · B08 四类历史主线】GL→FQ→HL→HG 全图池（20 类表，含 Faba Bean）。'
  + '2026-12-02 从 backup/nc-unified-20261127/datasets/clean_source 还原并登记为可写数据集。'
cs.paper = true
cs.paperRole = 'B08 四类历史主线（GL/FQ/HL/HG）'
cs.restoredFrom = 'backup/nc-unified-20261127/datasets/clean_source'
writeJson(cleanSource, cs)

// 3) 22 类测试集：protocol.json 是它唯一的清单
const test22 = join(datasets, 'seed8_test22_20261122', 'protocol.json')
const t22 = JSON.parse(readFileSync(test22, 'utf8'))
t22.createdAt = t22.createdAt ?? t22.builtAt ?? now
t22.note = '【论文用 · 22 类测试集】129 图 / 1961 实例；Faba Bean 62（class 19，既有 YOLO 多边形）、'
  + 'Grape_Portuguese 67（class 20，MobileSAM 自动掩膜转多边形，属自动标注而非人工真值）；'
  + 'Rice_MetriFuse 623 张只有特征向量、无像素掩膜，未收录。评估时必须显式传 split=\'test\'，不要拿它训练。'
t22.paper = true
t22.paperRole = '22 类独立测试集（seed8 三作物实验）'
t22.restoredFrom = 'backup/nc-unified-20261127/datasets/seed8_test22_20261122'
writeJson(test22, t22)

// 4) 26 类样本库：已有 createdAt，只补论文标注
const m26 = join(datasets, 'metrifuse26_20261127', 'dataset.json')
const m = JSON.parse(readFileSync(m26, 'utf8'))
m.paper = true
m.paperRole = '26 类样本库（原 19 类 + Faba Bean + 新增 4 类 + Rice + Grape）'
m.note = '【论文用 · 26 类样本库】' + String(m.note ?? '')
writeJson(m26, m)

// 5) 数据集目录总览
const readme = join(datasets, 'README_论文数据集.md')
const lines = [
  '# 论文数据集清单（data/datasets）',
  '',
  '> 2026-12-02 整理：论文相关数据集已从 `.opencode` 快照与 `backup/nc-unified-20261127` 备份',
  '> 正式登记到 `data/datasets/`，均可写、可在「制作数据集 / 训练」页选择。',
  '> 权威快照仍保留在 `.opencode`，本目录是可用于浏览/训练的可写副本。',
  '',
  '| 数据集 id | 用途 | nc | train / val / test | 来源 |',
  '| --- | --- | ---: | --- | --- |',
  '| `hb19_paper19_20261109` | **论文 A3/A4 十九类主线**（附录 E.1 / K.1） | 19 | 2597 / 732 / 0 | `.opencode/hb19-relabel-3seed-20261109/data` 副本 |',
  '| `metrifuse26_20261127` | **论文 26 类样本库**（原 19 类 + Faba Bean + 新增 4 类 + Rice + Grape） | 26 | 2872 / 720 / 73 | 论文同步包 |',
  '| `seed8_test22_20261122` | **论文 22 类测试集**（129 图 / 1961 实例） | 22 | 0 / 0 / 129 | `backup/nc-unified-20261127` 还原 |',
  '| `clean_source` | **论文 B08 四类历史主线**（GL/FQ/HL/HG 全图池） | 20 | 2686 / 732 / 0 | `backup/nc-unified-20261127` 还原 |',
  '',
  '## 注意',
  '',
  '- `hb19_paper19_20261109` 的类 ID 是**增量引入顺序**：`Bitter Gourd=0 … Wax Gourd=14, FQ=15, HL=16, HG=17, GL=18`。'
    + '与四类固定表（`GL=0/FQ=1/HL=2/HG=3`）**完全不同**，不要混用。',
  '- `clean_source` 里 `Faba Bean` 只有 train 78 / val 0，训练顺序含它会被如实拦下。',
  '- `seed8_test22_20261122` 只用于评估（`split=test`），且葡萄籽标签是 MobileSAM 自动掩膜转多边形，引用时要写明。',
  '- 训练只读 train/val，永远不读 test（见 `harness/skills/seeds-model-workbench/SKILL.md`）。',
  '',
]
writeFileSync(readme, lines.join('\n'), 'utf8')
console.log('wrote', readme.replace(workspace, 'workspace'))
