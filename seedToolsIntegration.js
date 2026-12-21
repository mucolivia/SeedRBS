/** Build an invocation-local DSH patch. Never edits the user's global DSH profile. */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createHash } from 'node:crypto'
import YAML from 'yaml'

export function createSeedToolsPatch({ cwd, python, restricted = false, outputRoot, registry } = {}) {
  const root = resolve(cwd)
  const output = resolve(outputRoot ?? resolve(root, 'output/seed-tools'))
  const config = { serverName: 'seed_cil', transport: 'stdio', command: process.execPath,
    args: [resolve(root, 'seedToolServer.js')], cwd: root,
    env: { SEED_TOOLS_PYTHON: python, SEED_TOOLS_OUTPUT: output,
      ...(registry ? { SEED_TOOLS_REGISTRY: resolve(registry) } : {}),
      ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) },
    toolCallTimeoutMs: 150000, failOnStartupError: true,
    reconnect: { enabled: false } }
  const patch = [{ insert: [{ id: 'seed-cil-mcp', name: '@deepseek-ai/dsh-mcp-client', config }] }]
  if (restricted) {
    // sdk/base row IDs verified against installed 0.2.1-rc.2. Discovery is checked in experiments.
    for (const id of ['tool-bash','tool-pwsh','tool-fs','tool-fs-search','tool-jobs','tool-working-directory',
      'tool-subagent','tool-subagent-fork','tool-subagent-control','tool-subagent-list-agents',
      'tool-workflow','tool-web','tool-plugin-manager','tool-skill','tool-todo','tool-goal',
      'plan-mode','mcp-resources']) patch.push({ id, disabled: true })
  }
  const text = YAML.stringify(patch)
  const hash = createHash('sha256').update(text).digest('hex')
  const folder = resolve(output, 'integration')
  mkdirSync(folder, { recursive: true })
  const path = resolve(folder, `dsh-${hash.slice(0, 16)}.patch.yml`)
  try { if (readFileSync(path, 'utf8') === text) return { path, hash, restricted } } catch { /* new file */ }
  writeFileSync(path, text, { encoding: 'utf8', flag: 'wx' })
  return { path, hash, restricted }
}
