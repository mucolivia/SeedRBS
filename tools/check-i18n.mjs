// 一次性检查：某组件里 t('...') 的字面量是否都有英文词条。
// 用法：node tools/check-i18n.mjs src/SeedShelfWorkbench.vue
import { readFileSync } from 'node:fs'

const file = process.argv[2]
if (!file) {
  console.error('用法：node tools/check-i18n.mjs <组件.vue>')
  process.exit(2)
}
const panel = readFileSync(file, 'utf8')
const i18n = readFileSync('src/i18n.js', 'utf8')

// t('...') 里的字面量；模板里可能用双引号，两种都收
const keys = [...panel.matchAll(/\bt\(\s*'((?:[^'\\]|\\.)*)'/g)].map((m) => m[1].replace(/\\'/g, "'"))
const unique = [...new Set(keys)]
const missing = unique.filter((key) => !i18n.includes(`'${key}':`))

console.log(`组件里 t() 字面量 ${unique.length} 个，缺英文 ${missing.length} 个`)
if (missing.length) {
  console.log('\n缺失（可直接粘进 i18n.js 的 en 字典）：')
  for (const key of missing) console.log(`  '${key}': '',`)
  process.exitCode = 1
}
