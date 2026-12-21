---
name: seeds-dataset
title: 制作数据集
page: data
order: 2
summary: 从一个标注源目录按作物抽样，生成 data/datasets/<id>（flat 布局 + 类别表）；去重、可复现、类 ID 有固定规则。
when_to_use: 需要新建训练数据集、核对某个数据集的 nc/类别表/切分数量、排查「某个作物为什么没出现在列表里」时。
apis:
  - GET /api/dataset-build?source=
  - POST /api/dataset-build
  - DELETE /api/dataset-build/<id>
---

# 制作数据集 · 总结

> **路径基准**：本页所有相对路径都相对**数据根**（自包含包里就是 `Seeds_app/workspace/`），
> 不是代码目录。照字面在代码目录下找会全部落空。

## 它做什么

从一个标注源目录抽样，产出 `data/datasets/<id>/`。三步：选源 → 配作物与份额 → 建集。

目录名是**复数** `datasets`（`dataLayout.datasetsRootOf()`，`GET /api/dataset-trees` 也自报
`directory: "data/datasets"`）。旧文档写成 `data/dataset`（单数），那是迁移前的布局，按单数找必然落空。

## 源目录：两种布局都认

- **平铺**：`<作物>/<名>.jpg` + 同名 `.json`(LabelMe) / `.txt`(YOLO)
  —— `data/labeled_dataset` 就是这种，标注写回的地方，现在 20 个作物都在这里。
- **分栏**：`<作物>/images/<train|val>/<名>.jpg` + `<作物>/labels/<train|val>/<名>.txt`
  —— `data/datasets/clean_source` 这种归档全图池，train 与 val 会合并成一个池子供抽样。

源只有**一处**：输入框里那条路径（默认 `data/labeled_dataset`）。

## 输出布局

```
data/datasets/<id>/
├── <作物>/images|labels/{train,val,test}
├── <作物>/<作物>.yaml           # path/train/val 全为相对本目录
├── test/                        # 顶层占位，允许为空
└── dataset.json                 # 类别表、切分、种子、来源、逐文件清单
```

## 类别编号规则（最容易出错的地方）

新数据集用本应用的**固定编号**：

```
GL=0  FQ=1  HL=2  HG=3   → 额外类别从 4 开始，按源目录里出现的顺序
```

**源标签里的类 ID 不能直接搬。** 归档池用它自己的 20 类表
（`Bitter Gourd=0 … Wax Gourd=14 FQ=15 HL=16 HG=17 GL=18 Faba Bean=19`），
直接搬会让 `GL` 的多边形被写成 `Bitter Gourd`。
所以建集时走「源 ID → 类名 → 本数据集 ID」，并把源类别表存进 `dataset.json` 的 `sourceNames`；
表里查不到的 ID 直接报错，**不猜**。

## 抽样与去重

- `seed` 固定 → 抽样可复现；同一 seed 同一源，结果一致。
- 内容重复的图片按 `sha256` 检出后**跳过并继续往下取**，凑够目标张数；凑不齐会在
  `dataset.json` 的 `shortfalls` 里如实记账，不静默丢。
- 切分按**实际拿到的张数**重算，所以 `train+val+test` 一定等于实际图片数。
- `test` 权重为 0 时不出测试图，但空目录仍保留（维持约定结构）。

### 源里已划为 test 的图默认不进池

拿一份**已划分**的数据集（`<作物>/images|labels/{train,val,test}`）重建时，
源 `test/` 下的图**不参与重新划化**——这是论文 §2.3 的口径：测试集在训练与选模
全程不可见。

- 以前三档会一起倒进池子再随机切，于是原有 test 图被分到 train/val，
  测试集漏进训练，而页面照常显示「建集完成」。
- 被挡下的张数写进 `dataset.json` 的 `sourceTestExcluded`，规则写进 `sourceTestRule`。
- 因此可抽张数 = `samples - 源 test 张数`。样本不够时报错会点明
  「另有 N 张是源里的 test」，不要误判成「样本真的只有这么几张」。
- 确实要把 test 图重新纳入时，在 plan 项里传 `includeSourceTest: true`（显式意图）。

## 常用命令

```bash
# 看源里有哪些作物、各多少张
curl -s -H 'Origin: http://127.0.0.1:5178' 'http://127.0.0.1:5178/api/dataset-build?source=data/labeled_dataset'

# 建集
curl -s -X POST -H 'Origin: http://127.0.0.1:5178' -H 'Content-Type: application/json' \
  -d '{"id":"train03","seed":42,"sourceRoot":"data/labeled_dataset",
       "plan":[{"crop":"GL","total":40,"trainRatio":8,"valRatio":2,"testRatio":0}]}' \
  'http://127.0.0.1:5178/api/dataset-build'
```

## 端到端自查

`node tools/verify-dataset-build.mjs`：真实建一个小集、核对类别表与类 ID、YAML 的 `nc`、
目录结构，跑完自动删除，不留垃圾。报告写到 `workspace/data/verify-build.txt`。

默认用应用自带的 `workspace/`；数据根在别处时加 `--root=<数据根>`。
（这两个脚本以前写死了开发机的绝对路径与 `data/dataset`（单数），
换台机器必然崩或必然 FAIL，已改成按 `dataLayout.js` 取路径。）

## 常见问题

**问：为什么只有四类？**
源目录里当时只有四个作物文件夹。现在 `data/labeled_dataset` 有 20 个（3418 张、0 缺标注），
重新读一次就全了。如果某个作物仍缺失，用 `node tools/check-labeled-label-ids.mjs` 复查
（报告写到 `workspace/output/label-ids.txt`），
必要时用 `node tools/fill-labeled-dataset.mjs`（默认预演，`--apply` 才写）把归档池的作物铺进源目录。

**问：预览弹窗里 nc 和作物行数为什么可能不等？**
`nc` 是**类别表长度**，作物行是目录里**实际有样本**的作物。缺 val 的作物照样算一类，所以两者不总是相等。
