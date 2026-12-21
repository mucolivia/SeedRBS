// Harness 的「技能」注册表。
//
// 为什么要有这个东西：四个页面各自有一套真实约束（源目录怎么解析、类 ID 怎么换算、
// 哪些参数是写死的、哪些接口必须先调校验……），这些事实散在代码注释里，Harness
// 光看界面看不出来。把这些压成四份 SKILL.md 放在 harness/skills/ 下，
// 一是给 Harness 当说明书（它就在 Seeds_app 里工作，能直接读文件），
// 二是让面板默认就能列出「这个应用能干什么、该找谁问」。
//
// 文件格式：YAML frontmatter + Markdown 正文。
//   name / title / page / summary / when_to_use / apis
// 正文就是总结本身。frontmatter 只用于列表展示，正文才是给模型看的内容。
//
// 四条硬规则：
//   ① 只读。这个模块不写任何文件 —— 技能是代码的一部分，不该被运行时改。
//   ② 没有 frontmatter 的 md 直接忽略，不当技能（避免把随手放的笔记当成技能列出来）。
//   ③ 目录名必须与 name 一致，防止两个技能抢同一个标识。
//   ④ 读不到就返回空数组，不抛错：技能缺失不该让整个面板打不开。
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

export const SKILLS_DIR = 'harness/skills'

/** 极简 frontmatter 解析：只支持 `key: value` 与 `key:` 后跟 `- item` 列表。 */
export function parseFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text)
  if (!match) return { meta: null, body: text }
  const meta = {}
  let currentKey = null
  for (const rawLine of match[1].split(/\r?\n/)) {
    const line = rawLine.replace(/\s+$/, '')
    if (!line.trim() || line.trim().startsWith('#')) continue
    const listItem = /^\s*-\s+(.*)$/.exec(line)
    if (listItem && currentKey) {
      if (!Array.isArray(meta[currentKey])) meta[currentKey] = []
      meta[currentKey].push(listItem[1].trim())
      continue
    }
    const pair = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line)
    if (!pair) continue
    currentKey = pair[1]
    const value = pair[2].trim()
    // `key:` 后面没值 → 可能是接下来的列表
    meta[currentKey] = value === '' ? [] : value.replace(/^['"]|['"]$/g, '')
  }
  return { meta, body: text.slice(match[0].length) }
}

/** 技能的初始提示语：让 Harness 先读文件再干活，而不是凭猜测回答。 */
export function skillBrief(skill) {
  const apis = (skill.apis ?? []).map((item) => `  - ${item}`).join('\n')
  return [
    `请先读一遍 ${skill.path}（${skill.title}的技能说明），再按里面的约束回答我。`,
    '',
    `这个技能讲的是：${skill.summary}`,
    skill.whenToUse ? `适用的情形：${skill.whenToUse}` : '',
    apis ? `涉及接口：\n${apis}` : '',
    '',
    '读完之后：先把我这次的问题对应到技能里的哪一节，再动手；',
    '如果技能里的规则和现场情况不符（例如目录里没有它说的文件），直接说清楚，不要硬套。',
  ].filter((line) => line !== '').join('\n')
}

/**
 * 列出全部技能。root 是工作区根（Seeds_app）。
 * 返回顺序按 SKILL.md 里的 `order` 升序，其次按目录名 —— 面板要稳定顺序，
 * 不能每次刷新都换位置。
 */
export function listSkills(root) {
  const base = resolve(root, SKILLS_DIR)
  if (!existsSync(base) || !statSync(base).isDirectory()) return []
  const skills = []
  for (const entry of readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const file = join(base, entry.name, 'SKILL.md')
    if (!existsSync(file)) continue
    let text
    try { text = readFileSync(file, 'utf8') } catch { continue }
    const { meta, body } = parseFrontmatter(text)
    // 没有 frontmatter 就不是技能，忽略
    if (!meta || !meta.name || !meta.title) continue
    // 目录名与 name 必须一致，否则列表里会出现两个同 id 的条目
    if (meta.name !== entry.name) continue
    skills.push({
      id: entry.name,
      name: meta.name,
      title: meta.title,
      page: meta.page || '',
      summary: meta.summary || '',
      whenToUse: meta.when_to_use || '',
      apis: Array.isArray(meta.apis) ? meta.apis : (meta.apis ? [meta.apis] : []),
      order: Number.isFinite(Number(meta.order)) ? Number(meta.order) : 99,
      // 相对 Seeds_app 的路径：Harness 的 cwd 就是这里，能直接读
      path: `${SKILLS_DIR}/${entry.name}/SKILL.md`,
      bytes: Buffer.byteLength(text, 'utf8'),
      lines: body.split(/\r?\n/).length,
    })
  }
  return skills.sort((left, right) => left.order - right.order || left.id.localeCompare(right.id))
}

/** 读一个技能的完整正文（面板要展示时用；Harness 用 skillBrief 就够了）。 */
export function readSkill(root, id) {
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/i.test(id)) throw new Error('技能名只允许字母、数字与短横线')
  const file = resolve(root, SKILLS_DIR, id, 'SKILL.md')
  // 防路径穿越：解析后必须仍在技能目录下
  const base = resolve(root, SKILLS_DIR)
  if (!file.startsWith(base + (process.platform === 'win32' ? '\\' : '/'))) throw new Error('技能名不合法')
  if (!existsSync(file)) throw new Error(`没有这个技能：${id}`)
  const text = readFileSync(file, 'utf8')
  const { meta, body } = parseFrontmatter(text)
  if (!meta || meta.name !== id) throw new Error(`技能文件与名称不符：${id}`)
  return { id, title: meta.title, path: `${SKILLS_DIR}/${id}/SKILL.md`, body: body.trim() }
}
