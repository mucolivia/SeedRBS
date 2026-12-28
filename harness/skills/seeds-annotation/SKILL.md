---
name: seeds-annotation
title: 标定页面
page: annotation
order: 1
summary: 用轻标注或 LabelMe 绘制单粒轮廓，在后处理页转换标注并归档样本，通过 SeedShelf 检索和分享标本。
when_to_use: 绘制或校正实例轮廓、检查空图、转换 LabelMe 与 YOLO 标注、归档样本或使用种子标本架时。
apis:
  - GET /api/environment
  - GET /api/labeled-samples
  - GET /api/labeled-library
  - GET /api/labeled-library-image/<作物>/<文件名>
  - GET /api/labeled-library-image/<数据集>/<作物>/<split>/<文件名>
  - GET /api/annotation-folders?path=
  - POST /api/labelme
  - POST /api/annotation-convert
  - POST /api/labeled-archive/audit
  - POST /api/labeled-archive/apply
  - GET /api/seedshelf/config
  - GET /api/seedshelf/health
  - POST /api/seedshelf/plan
  - POST /api/seedshelf/push
  - GET /api/seedshelf/push
  - GET /api/seedshelf/public/species
  - GET /api/seedshelf/public/assets
  - POST /api/seedshelf/public/selection
  - POST /api/seedshelf/public/exports
  - GET /api/seedshelf/public/exports
---

# 种子实例标注与样本归档

一粒种子对应一个实例和一条闭合轮廓。标定页将图像与实例标注配对，供数据集制作、分割训练和表型测量使用。论文 §2.2 说明标注与划分方法，§4.7 和图 11a 描述平台中的操作顺序。

## 选择图像与类别

使用当前应用地址下的相对接口。通过 `GET /api/environment` 核对工作区和解释器。下文的 `data/` 相对于当前数据根目录。

1. 从 `GET /api/annotation-folders?path=` 浏览标注目录。`GET /api/labeled-library` 列出平铺样本及带清单的数据集。记录当前目录、作物名、图像数和已有标注数。
2. 从 `GET /api/labeled-samples` 读取样本库的作物名。轻标注的自定义标签保存在浏览器中。写入 JSON 的 `label` 使用类别键，中文显示名用于界面展示。
3. 根据数据集的类别表解释类 ID。论文中的公开黄瓜 `Cucumber` 与自采黄瓜 `HG` 分属不同来源，主实验分别使用 ID 3 和 17。新项目按本项目的类别表处理。

## 绘制和复核轮廓

在轻标注中逐粒描绘多边形，或经用户确认后通过 `POST /api/labelme` 打开本机 LabelMe。保存位置是实际选择的标注目录。检查图像尺寸、类别和实例数量，再将轮廓叠加到原图，重点查看相接种子、阴影和边缘截断处。

| 文件状态 | 含义与处理 |
| --- | --- |
| 图片没有同名标注 | 待标注或配对缺失。先核对文件主名和目录。 |
| `shapes: []` 或空 TXT | 空图记录。纳入数据集前确认图中确实没有目标。 |
| LabelMe JSON | 核对 `imageWidth`、`imageHeight`、`shapes`。每个 `polygon` 至少有 3 个有效顶点。 |
| YOLO 分割 TXT | 每行由整数类 ID 和至少 3 对归一化坐标组成，坐标范围为 `[0, 1]`。 |

同名 JSON 和 TXT 同时存在时，先比较轮廓和修改时间，确认采用的标注版本。保存失败时保留当前编辑内容，核对写入位置和权限后重试。

## 后处理与本地归档

格式转换使用 `POST /api/annotation-convert`。指定转换方向和目标目录。默认跳过已有目标，覆盖前确认文件范围。转换后核对轮廓数量、坐标尺度和类别映射。

归档可选择单个作物的平铺目录，也可选择包含多个作物子目录的上级目录。

1. 向 `POST /api/labeled-archive/audit` 提交所选 `path`，读取 `ok`、`crops`、`blockers` 和 `warnings`。缺配对、无效坐标或类别名冲突时，列出涉及的文件和修正方法。
2. 核对空标签、多类别标注、重复图像和同名文件。归档按每个作物目录一个类别组织。源图中有多类时，先确认各实例的类别归属，再决定如何分组。
3. 审计通过且用户确认归档后，调用 `POST /api/labeled-archive/apply`。服务重新审计，将图片和同名分割 TXT 写入 `data/labeled_dataset/<作物>/`。新归档的单类标签使用局部 ID 0。跨数据集使用时，通过作物名映射到目标类 ID。
4. 核对目标文件、图片 SHA-256 和 `.archive-manifest.json`。列出复制、跳过及失败数量。回到轻标注，点击标签栏的“刷新”读取新增作物。

## 种子标本架 SeedShelf

**获取公开标本。** 公开检索、预览和下载均不需要管理会话。通过 `GET /api/seedshelf/public/species` 选择物种，使用 `GET /api/seedshelf/public/assets` 查询 `state=ready` 且 `review=accepted` 的标本。用 `POST /api/seedshelf/public/selection` 保存选择快照，再向 `POST /api/seedshelf/public/exports` 提交导出任务。分包就绪后下载，核对大小和 SHA-256。保留标本来源、物种名及标注版本。

**分享本地标本。** 先检查 `GET /api/seedshelf/config` 返回的服务地址，以及 `GET /api/seedshelf/health` 返回的 `live` 和 `ready`。`POST /api/seedshelf/plan` 在本地检查 JPG、JPEG 或 PNG 与非空 YOLO 多边形的配对情况。列出物种、待提交文件和跳过原因，取得针对这批图片与标注的明确上传授权后，再调用 `POST /api/seedshelf/push`。本地归档与外部分享分别确认，不为截图或格式检查提交样本。

通过 `GET /api/seedshelf/push` 查询处理结果。`ready` 表示服务已接收，仍需由 SeedShelf 管理端审核。Seed Vision Lab 不提供管理员登录或审核功能。交付时分别列出本地归档位置、上传结果和公开审核状态。
