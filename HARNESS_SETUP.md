# Harness 助手：API Key 怎么接、写哪里

右侧的 **Harness 助手**（页头 `Harness` 按钮）只有一条路由：**官方 API Key**。

| 路由 | `provider` 值 | 需要 Key | 说明 |
| --- | --- | --- | --- |
| 官方 API Key（唯一） | `deepseek-official` | ✅ 需要 | 按 token 计费，Key 由你自己提供 |

> **为什么没有免 Key 的「桌面账号」路由了**：`deepseek-account` 是用装它那个人自己的账号额度跑的。
> 对外分发时留着它，等于把分发者的额度开放给任何能打开同一个 Harness 桌面端的人，所以 2026-12-03 起只留官方路由。
> 旧 `config.json` 里写着 `deepseek-account` 也会被归一到官方路由，仍然需要 Key。
>
> 除了 Key，这一功能还要求本机装好 **DeepSeek Harness 桌面端**（不随本仓库分发）。
> 缺任一样时，右侧助手不可用，但平台其余部分（标注、建数据集、训练、预测、测量、GWAS）照常工作。

---

## Key 写在哪里：三种位置，优先级从高到低

### ① 环境变量 `DEEPSEEK_API_KEY`（优先级最高）

临时试一下、或不想让 Key 落盘时用。

**PowerShell（当前窗口有效）**

```powershell
$env:DEEPSEEK_API_KEY = 'sk-你的key'
npm run dev
```

**双击启动的场景**：`启动.cmd` → `tools/launch.ps1`，在 `launch.ps1` 里 `npm run start` 之前加一行同样能生效。

> ⚠️ 不要把 Key 写进 `.cmd` 文件。`cmd.exe` 对非 ASCII 和特殊字符的处理很脆弱，这个项目已经因为这个坑改过一轮启动脚本。

### ② `config.json` 的 `harness.apiKey`（推荐：长期生效）

`config.json` 里加上 `harness` 段（完整示例见 `config.example.json`）：

```json
{
  "dataRoot": "workspace",
  "python": "C:/path/to/python.exe",

  "harness": {
    "provider": "deepseek-official",
    "model": "deepseek-flash",
    "reasoningEffort": "high",
    "apiKey": "sk-你的key"
  }
}
```

- `config.json` **不会**被 git 跟踪，适合放密钥。
- 改完要重启服务（`npm run dev` 或 `启动.cmd`）。
- `provider` 写 `deepseek-official`（写别的值也会被归一到官方路由）。`apiKey` 不填就解析 `DEEPSEEK_API_KEY`，两者都没有时面板会给出黄色提示。

### ③ 面板齿轮里临时填（优先级最低，只存当前浏览器）

助手面板右上角 **⚙ 模型与凭证设置** → 认证方式选「API Key（官方）」→ 填 `sk-…` → **应用设置**。

- 不勾「记住 Key」时只写 `sessionStorage`，**关掉标签页就没了**。
- 勾上「记住 Key」才写 `localStorage`，但**换浏览器、清缓存、换机器都会丢**。

所以：**要长期用官方路由，请写 `config.json`；只是想试一次，用齿轮或环境变量。**

---

## 输出语言：让 Harness 用中文还是英文回答

助手面板右上角 **⚙ 模型与凭证设置** → **输出语言**：

| 选项 | 行为 |
| --- | --- |
| **跟随界面 / Follow UI**（默认） | 界面是中文就用中文回答；**把界面切到 English，回答也自动变英文** |
| **中文 / Chinese** | 固定用简体中文回答，与界面语言无关 |
| **English** | 固定用英文回答，与界面语言无关 |

选项名本身也跟着界面语言走：中文界面显示「跟随界面 / 中文 / English」，英文界面显示「Follow UI / Chinese / English」。

选了「跟随界面」时，标题旁边会显示 `当前：中文` / `now: English`，让你看到实际生效的是哪个。

几个实现上的约定：

- 这是**纯前端设置**，存在 `localStorage` 的 `seeds.harness.settings` 里，不写 `config.json`、也不推给后端。
- 语言约束**每条消息都会带上**（不是只在建会话时发一次）—— 换模型、重启运行时、`resume` 之后约束容易丢。
- 指令里明确要求**标识符保留原文**：`deepseek-flash`、`mAP50-95`、`data/run/train04`、`--selective` 这些不会被翻译成中文，否则没法照着敲命令。
- 切换界面语言时，回答语言会跟着变，但**已经产生的历史消息不会重译**。

---

## Key 会不会泄露

- 桥接层对外只返回 `hasApiKey: true/false`（`harnessBridge.js` 的 `maskConfig`），**Key 本身永不出后端**。
- Key 只注入到本机拉起的 DSH 子进程的 `DEEPSEEK_API_KEY` 环境变量里。
- `/api/harness/*` 全部挂在 `localRequest()` 守卫后面：只接受本机回环地址 + 同源请求，局域网内其它机器打不到。

---

## 怎么确认配好了

```powershell
# 1) 运行时状态（provider / model / 是否已拿到 Key）
Invoke-WebRequest http://127.0.0.1:5178/api/harness/health -UseBasicParsing | Select-Object -Expand Content
```

输出里关注两项：

- `ok: true` + `error: null` → 已找到 DeepSeek Harness 桌面端
- `defaultConfig.hasApiKey: true` → 后端确实拿到 Key 了

```powershell
# 2) 环境自检（数据目录 / 数据集清单 / Python / Harness 四项）
Invoke-WebRequest http://127.0.0.1:5178/api/environment -UseBasicParsing | Select-Object -Expand Content
```

`harness` 那一项在「官方路由但没有 Key」时会明确告诉你该填哪个字段。

页面内也能看：面板右上角的**状态徽标**。

| 徽标 | 含义 |
| --- | --- |
| 空闲 / 运行中 | 正常 |
| 连接中断，正在重试 + 「重连」按钮 | 事件流断了，会自动按 1→2→4→8→10 秒退避重连；也可以点「重连」立刻重试 |
| 输入框下方的黄色提示 | 官方路由缺 Key，提示里写了上面三种填法 |

---

## 常见「用不了」及对应处理

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 徽标「连接中断，正在重试」很久不恢复 | 服务进程被重启 / 端口变了 | 点「重连」；还不行就确认 `http://127.0.0.1:5178/api/harness/health` 能打开 |
| 回复里出现 `运行失败：Authentication Fails, Your api key: ****xxxx is invalid` | Key 错、过期、或余额为 0 | 换一个有效的 Key（三条填法见上） |
| 回复里出现 `运行失败：… quota …` / `429` | 官方额度用尽 | 同上 |
| `defaultConfig.hasApiKey: false` 但你填过 | Key 只写进了浏览器，后端没收到 | 重启服务并在面板里重新「应用设置」，或改用 `config.json` |
| 面板里连目录都列不出来 | 权限模式被收紧成 `workspace-write`（该沙箱下 pwsh 起不来） | 删掉 `SEEDS_HARNESS_PERMISSION_MODE`，默认是 `danger-full-access`（接口仍只对本机开放） |
| `未找到 DeepSeek Harness 安装目录` | 桌面端没装或装在非默认位置 | 装桌面端，或在 `config.json` 的 `harness.home` 填安装根目录 |

---

## 五个页面技能

面板里有五个技能，各自对应一个业务页：

| 技能 | 页面 | 文件 |
| --- | --- | --- |
| `seeds-model-workbench` 训练算法与模型工作台 | 模型工作台 | `harness/skills/seeds-model-workbench/SKILL.md` |
| `seeds-annotation` 标定页面 | 标定（含轻标注 / LabelMe / 后处理 / 种子标本架） | `harness/skills/seeds-annotation/SKILL.md` |
| `seeds-dataset` 制作数据集 | 制作数据集 | `harness/skills/seeds-dataset/SKILL.md` |
| `seeds-measurement` 表型测量 | 表型测量 | `harness/skills/seeds-measurement/SKILL.md` |
| `seeds-gwas` GWAS 分析 | GWAS 分析 | `harness/skills/seeds-gwas/SKILL.md` |

标定页有四个子页，但**只算一份技能** —— 「标签从样本读」和「归档写进样本」是同一条链，
拆开讲反而散。所以切到标定页的任一子页，选中的都是同一份 `seeds-annotation`。

技能是**「Harness 助手」头部下方的一个可折叠二级菜单**（默认展开，折叠状态记住）：

- 标题行：`⌄ 技能` + 右侧显示当前选中的技能名（未选时「未选择」）；
- 展开后一格一个技能，横向排列，点一下选中、再点取消；
- **切板块自动选技能**——切换页签时，对应技能自动被选中；
- 选中的技能挂在下一条消息上，发送时把说明摆在正文前面，气泡上标 `技能 · GWAS 分析`。

空对话时消息区**完全留白**（介绍框、快捷指令卡片、占位句都已按用户要求删掉）。

另外：改模型 / 推理强度导致的运行时重启**不再弹提示**（重启是预期行为，不是事件），
历史里存过的旧提示载入时会自动清掉。

把技能挂到消息上时，正文前面会加上下面这段：

```
请先读一遍 harness/skills/seeds-gwas/SKILL.md（GWAS 分析的技能说明），再按里面的约束回答我。
这个技能讲的是：……
涉及接口：
  - POST /api/gwas/validate
  ...
我的问题：
```

提示词只附说明文件的路径和摘要，Harness 可以读取当前版本的完整说明。遇到说明和软件行为不一致时，核对相应页面、接口与实际产物。
技能里还带一句「如果技能里的规则和现场情况不符，直接说清楚，不要硬套」——
避免它把技能当成教条。

技能文件格式与新增方式见 `FRONTEND.md` §4.10。两个只读接口：

```bash
H='Origin: http://127.0.0.1:5178'
curl -s -H "$H" 'http://127.0.0.1:5178/api/harness/skills'          # 列表
curl -s -H "$H" 'http://127.0.0.1:5178/api/harness/skills?id=seeds-gwas'   # 正文
```

安装包带五份 Skill 说明，不带开发机的助手对话或工具调用轨迹。对具体任务，可查看界面返回的状态和结果，并核对相应输出文件；历史摘要不会保留全部实时警告与调用记录。

## 相关文件

| 文件 | 作用 |
| --- | --- |
| `serverConfig.js` | 读 `config.json` + 环境变量，合成 `harness` 配置；`inspectEnvironment()` 做自检 |
| `harnessBridge.js` | DSH stdio → HTTP/SSE 桥接；`maskConfig()` 保证 Key 不外泄 |
| `harnessSkills.js` | 读 `harness/skills/<id>/SKILL.md`，解析 frontmatter，只读 |
| `harness/skills/` | 五个工作区的技能说明，供 Harness 查阅 |
| `vite.config.js` | `createHarnessBridge({ ...runtimeConfig.harness })` 把配置传进桥 |
| `src/HarnessPanel.vue` | 面板 UI；头部下方技能条（切板块自动选技能）、齿轮里的临时 Key、SSE 断线自愈 |
| `config.example.json` | 配置模板（含 `harness` 段的注释说明） |
