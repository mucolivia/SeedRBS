# SeedShelf（种子标本架）接入

和 SeedShelf 双向打通：**推**本地标注好的「图片 + YOLO polygon 标注」上去，**拉**那边已审核通过的标本（打包 ZIP）。

- 上游仓库：`D:\deeplearning\shelf\SeedShelf-main`
- 上游接口文档：[`docs/api/index.md`](D:/deeplearning/shelf/SeedShelf-main/docs/api/index.md)
- 对接版本：**2026-11-18**
- 生产地址：<https://seedrbs.smarttwig.cn>（接口前缀 `/api/v1`）
- 入口：**标定 → 种子标本架**（导航栏「标定」下拉菜单第 4 项）
- 面板两个页签：**上传标注** / **下载**

> 本项目**只用匿名接口**。上游的管理端（`/admin/*`：登录 / 统计 / 浏览 / 审核 / 管理导出）这里不实现，
> 所以页面上没有登录入口，`config.json` 里也没有账号字段。

---

## 为什么是服务端代理

页面并不直接连 SeedShelf，所有请求都打到本机同源 `/api/seedshelf/*`，由 `vite.config.js` 里的 `seedshelfApi()` 中间件转发（开发与打包预览走同一份代码）。三个原因：

1. **上游没有 CORS 放行。** `docs/api/common.md` 明确「管理端按同源部署和调用，应用未提供跨域 CORS 放行机制」。我们的页面在 `127.0.0.1:5178`，直连必被浏览器拦。
2. **上传要先算 sha256 与字节数**（上游声明格式的硬要求）。Node 有 `crypto`；浏览器里只能先把整个文件读进内存再算。
3. **下载要校验收到的字节数与 sha256**。上游状态里带了 `bytes` / `sha256`，代理层先核对再交给浏览器存盘，损坏的分包不会落成坏 ZIP。

---

## 两条链路，都是匿名

| 能力 | 端点族 | 需要账号 | 说明 |
| --- | --- | --- | --- |
| **上传标注** | `/uploads/*` | ❌ 不需要 | 建批要 `Idempotency-Key`，发文件不需要任何凭证 |
| **下载** | `/public/*` | ❌ 不需要 | 选择快照 → 建导出 → 分包 ZIP → 释放，全程无需 Cookie/Origin/CSRF |

所以 `config.json` 什么都不用填，开箱即用。

> **`/public/*` 的请求头要干净。** 公开端点必须**不**带 Cookie / Origin / CSRF，否则上游按管理请求校验并拒绝。
> `seedshelfBridge.js` 里没有任何会话代码，这一点由 `seedshelfV1.test.js` 钉住。

---

## 配置

`config.json`（模板见 `config.example.json`）：

```json
"seedshelf": {
  "origin": "https://seedrbs.smarttwig.cn",
  "timeoutMs": 30000
}
```

| 字段 | 说明 |
| --- | --- |
| `origin` | 源地址，不要带 `/api/v1`，也不要带末尾斜杠（会自动去掉） |
| `timeoutMs` | 单次请求超时，默认 30 秒（文件上传 120 秒，分包下载 120 秒） |

环境变量优先：`SEEDSHELF_ORIGIN`、`SEEDSHELF_TIMEOUT_MS`。

`describe()` 只对外返回 `{ origin, timeoutMs }`，没有任何凭证字段可泄露。

---

## 页签一：上传标注

### 哪些文件会被发上去

规则在 `seedshelfBridge.js` 的 `planUpload()`，**纯本地扫描，不发任何网络请求** —— 界面上先点「扫描可上传」看清单，确认无误再点「开始上传」。

| 规则 | 原因 |
| --- | --- |
| 只收 **JPG / PNG** | 上游 `image` 角色只接受这两种，WebP 会 415；本地直接忽略，不浪费一次请求 |
| 必须有**同名标注**（`.txt` 优先，`.json` 回退） | 上游要求每组必须有 image + annotation |
| `.json`（LabelMe）会**现场转成 YOLO polygon TXT** | 上游只认 YOLO polygon 文本；类别 ID 由 `shape.label` 查表，查不到就让这张图失败（不猜） |
| 图片 ≤ 20 MiB、标注 ≤ 4 MiB | 上游限额 |
| 标注不能为空、≥3 个点、坐标在 [0,1]、面积 ≠ 0、类别是 1~9 位整数 | 上游会拒；本地先拦，坏图不占扫描配额 |
| 作物名不能穿越目录（`../` 之类） | 只允许标注库下的一级子目录 |

被跳过的文件会连同**具体原因**列在界面上，不会静默丢弃。

### 上传流程

```
建批（Idempotency-Key）→ 逐组 PUT image + annotation → 每 3 秒轮询批次状态 → 全部终态
```

只有 `ready` 才算真正入库。`failed` / `expired` 会在界面上逐组列出原因。

**这是长任务，所以不在 HTTP 请求里同步等结果**：`POST /api/seedshelf/push` 只负责启动并立刻返回，前端每 2 秒 `GET /api/seedshelf/push` 拿进度。同一时刻只允许一个上传任务——上游对文件接收有并发与配额限制，并行只会一起 `429`。

---

## 页签二：下载

整条链路全部走 `/public/*`：

```
POST /public/selection                           冻结选择（ids 或 filters）→ selection_id + count
POST /public/exports                             建导出任务 → export_id
GET  /public/exports/:id                         每 3 秒轮询 → parts[] 每项带 state / bytes / sha256
POST /public/exports/:id/parts/:i                分包没就绪就要求重新生成
GET  /public/exports/:id/parts/:i/download      拉 ZIP（代理层校验 bytes + sha256）
POST /public/exports/:id/release                 释放任务
```

界面行为：

- 勾选想下载的标本（或「全选本页」），点**打包下载所选**：先冻结快照，再建导出，然后自动轮询。
- 分包就绪后列表显示大小，点**下载**存盘，文件名优先取上游 `Content-Disposition` 的 `filename*=UTF-8''`（中文名不会变问号）。
- 下载完（或用户点「释放任务」）调 `release`，不占上游配额。
- 轮询上限 15 分钟、间隔 3 秒；超时会停下来提示，不会一直转。

> 上游的一句话很重要：**「流发送完成」不等于「已保存」**。所以代理层在交给你之前就核一遍 `bytes` 与 `sha256`，前端 `saveExportPart()` 再核一次 `buffer.byteLength === part.bytes`，不一致直接报错，不会生成半截 ZIP。

导出的 ZIP 结构（实测）：

```
标本信息.html
<标本名>_原图.jpg
<标本名>_标注.txt
<标本名>_信息.html
```

公开列表只含 `state=ready` 且 `review=accepted` 的标本。**不要给 `/public/assets` 传 `review`**（上游固定 `accepted`，传了给 422）；分页 `page_size` 上限 **100**，超了也 422，bridge 里已经 `clamp`。

---

## 本地接口一览

全部挂在 `localOrigin()` 守卫后：只接受本机回环 + 同源请求。UUID 路径参数先按 `[0-9a-f-]{36}` 粗筛，格式错给 404，而不是把上游的 422 直接透出来。

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/api/seedshelf/config` | 当前配置（只有 `origin` / `timeoutMs`） |
| GET | `/api/seedshelf/health` | `live` + `ready`，会分别返回各自的错误 |
| POST | `/api/seedshelf/plan` | 扫描本地标注库，出可上传清单（不发网络） |
| POST | `/api/seedshelf/push` | 启动上传任务 |
| GET | `/api/seedshelf/push` | 上传进度 |
| GET | `/api/seedshelf/public/species` | 公开物种分组 |
| GET | `/api/seedshelf/public/assets` | 公开资产分页（**不要**传 `review`） |
| GET | `/api/seedshelf/public/assets/:id` | 公开资产详情 |
| GET | `/api/seedshelf/public/assets/:id/file/:role` | 公开文件（image / annotation / metadata / preview / kv，二进制直出） |
| POST | `/api/seedshelf/public/selection` | 冻结公开选择（`{ids}` 或 `{filters}`） |
| POST | `/api/seedshelf/public/exports` | 建公开导出 |
| GET | `/api/seedshelf/public/exports` | 公开导出列表（`?exportId=` 可重复） |
| GET | `/api/seedshelf/public/exports/:id` | 公开导出状态 |
| POST | `/api/seedshelf/public/exports/:id/parts/:i` | 重新生成分包 |
| GET | `/api/seedshelf/public/exports/:id/parts/:i/download` | 下载分包（校验 bytes + sha256） |
| POST | `/api/seedshelf/public/exports/:id/release` | 释放任务 |

---

## 常见问题

| 现象 | 原因 / 处理 |
| --- | --- |
| `就绪：不可用`，错误 `DEPENDENCY_UNAVAILABLE` | 上游自己的依赖（数据库 / 存储 / 扫描器）没就绪。这是**服务端问题，不是接入问题**；等它恢复即可，`live` 仍会显示在线 |
| `SCANNER_UNAVAILABLE` / `SCANNER_STALE` | 上游扫描器挂了或病毒库过期。上游会**停收**新批次，此时无法上传 |
| `RATE_LIMITED` / `QUEUE_FULL` | 上游限流（建批 6 次/分钟）或队列满。按提示的 `Retry-After` 等 |
| 公开接口 422 | 多半是给 `/public/assets` 传了 `review`，或 `page_size` 超过 100 |
| 分包一直「排队中 / 生成中」 | 上游 worker 还在打包。等 `state` 变成就绪（`bytes` / `sha256` 都有值）再下；长期卡住可点「重新生成分包」 |
| 下载报「分包大小不符」/「SHA-256 不一致」 | 传输被截断或上游文件损坏。重新下载；仍失败就点「释放任务」后重新建导出 |
| 中文文件名变乱码 | 上游 `Content-Disposition` 给了两份 `filename`，必须优先读 `filename*=UTF-8''` |
| 点按钮报 `Failed to fetch` | 本机服务端没连上（窗口关了或开的是旧标签页），不是 SeedShelf 的问题。重新「启动.cmd」并刷新 |
| 面板 403 | 请求不是本机同源来的。接口只允许回环地址 + 同源 |

---

## 相关文件

| 文件 | 作用 |
| --- | --- |
| `seedshelfBridge.js` | 上游调用封装：上传规划、匿名上传、公开下载、二进制与校验 |
| `vite.config.js` → `seedshelfApi()` | 同源路由与二进制直出（`sendBinary`） |
| `src/SeedShelfWorkbench.vue` | 两个页签的界面 |
| `seedshelfBridge.test.js` | 13 项：上传规划、polygon 校验、上传任务、无管理接口 |
| `seedshelfV1.test.js` | 13 项：公开端点、导出下载、路径与断言护栏 |
