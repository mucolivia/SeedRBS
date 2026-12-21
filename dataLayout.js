// `workspace/data/` 的唯一布局定义。
//
// 为什么要单独一个文件：以前路径是散着写死的 —— `data/model`、`data/run`、
// `datasets/`、`gwas/`、`.opencode/<快照>/data` 五套并存，同一个概念在不同模块里
// 指向不同目录。于是自包含包里出现「GWAS 批次没了」「数据集不见了」「标定样本读不到」
// 这类问题，只能逐个模块翻盘查。现在五个侧边栏各对应一个固定目录，全部从这里取。
//
//   data/model/library/    模型库   —— 标定 / 预测 / 训练可选的权重
//   data/model/process/    过程目录 —— 训练的每一轮每一阶段的原始产物
//   data/datasets/         数据集   —— 制作数据集页的数据来源，训练页的作物池
//   data/labeled_dataset/  标定样本 —— 标定页与制作数据集的默认抽样源
//   data/GWAS/             GWAS     —— VCF / 表型表 / 历史批次
//
// 规则：任何模块要 data/ 下的路径都必须调用这里的函数，不许再自己拼字符串。
//
// 磁盘上的实际排布由 tools/make-standalone.mjs 产出（它把外部数据根里的东西
// 按这份布局拷进 `workspace/data/`）。开发机那 493 GB 数据根**没有**整体搬家 ——
// 其中 104 GB 是历史训练产物，搬一次不值得；所以 `runStore` / `datasetTree` 这类
// 模块在新位置找不到时仍会回退旧位置，保证开发机上原有数据继续可读。

import { join } from 'node:path'

/** `data/` 根本身。 */
export function dataRootOf(root) {
  return join(root, 'data')
}

/** 模型库：模型工作台左侧「模型库」列表、训练起始权重、预测页的模型下拉。 */
export function modelLibraryRootOf(root) {
  return join(root, 'data', 'model', 'library')
}

/** 过程目录：训练产物（每个 run 的每个阶段），归档到模型库的来源。 */
export function processRootOf(root) {
  return join(root, 'data', 'model', 'process')
}

/** 数据集：`<id>/` 一个数据集，flat 布局（`<作物>/images|labels/<split>`）。 */
export function datasetsRootOf(root) {
  return join(root, 'data', 'datasets')
}

/** 标定样本：`<作物>/<文件名>.jpg` 与同名 `.json`/`.txt` 平铺。 */
export function labeledRootOf(root) {
  return join(root, 'data', 'labeled_dataset')
}

/** GWAS：基因型、表型表、历史批次都在这里。 */
export function gwasRootOf(root) {
  return join(root, 'data', 'GWAS')
}

/** GWAS 的基因型缓存目录（页面默认就从这里选）。 */
export function gwasVcfRootOf(root) {
  return join(root, 'data', 'GWAS', 'VCF')
}

/** GWAS 的表型表缓存目录。 */
export function gwasCsvRootOf(root) {
  return join(root, 'data', 'GWAS', 'CSV')
}

/** GWAS 流水线的输出目录（新跑的批次）。 */
export function gwasRunRootOf(root) {
  return join(root, 'data', 'GWAS', 'runs')
}

/** GWAS 的临时输入目录（旧布局沿用，仍可浏览）。 */
export function gwasInputsRootOf(root) {
  return join(root, 'data', 'GWAS', 'inputs')
}

/** 五个子目录的清单：自检、建骨架、迁移脚本共用同一份。 */
export function dataLayoutOf(root) {
  return {
    data: dataRootOf(root),
    library: modelLibraryRootOf(root),
    process: processRootOf(root),
    datasets: datasetsRootOf(root),
    labeled: labeledRootOf(root),
    gwas: gwasRootOf(root),
    vcf: gwasVcfRootOf(root),
    csv: gwasCsvRootOf(root),
    gwasRuns: gwasRunRootOf(root),
  }
}
