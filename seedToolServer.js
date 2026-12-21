/** Local MCP stdio transport. Algorithms execute in a bounded Python child, never a shell. */
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { loadConfig } from './serverConfig.js'

const ROOT = fileURLToPath(new URL('.', import.meta.url))
const string = { type: 'string' }
const object = { type: 'object' }
const schema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false })
const inputSchema = schema({ fixture_id: string, artifact_id: string, input: object, version: string })
export const TOOLS = [
  ['catalog_query', 'List registered algorithm versions, synthetic fixtures, protocol and actual limitations. No training.', schema({})],
  ['module_help', 'Read the complete algorithm calling Markdown. execution documents real GPU approvals, submission, status and 30-epoch scope.', schema({ module: { enum: ['overview','execution', 'replay_select', 'balance_update', 'seedsam_refine', 'mcl_compose'] } }, ['module'])],
  ['replay_select', 'Rank CACHED train features (P4/CNN/Poincare + D3). Returns exact selected_counts/selected_total, top3 preview and full_result_artifact. Report the COUNTS, do not count preview rows. Registered inputs use artifact_id, not fixture_id. No extraction/training.', inputSchema],
  ['balance_update', 'Execute stateful matched-budget WholeBalance/fixed A1 with floor70. Returns next action AND state. demo-balance is synthetic. No teacher forward or training.', inputSchema],
  ['seedsam_refine', 'Execute F3d semantic-HG pixel decision on CACHED SAM/soft crops; candidate attributes unchanged, no GT. demo-seedsam is synthetic. This is NOT SAM neural inference.', inputSchema],
  ['mcl_compose', 'Compose budget-internal MCL. version REQUIRED: mcl_legacy_round_20261110 or mcl_v31_dynamic_edges_guard_recovery_boundary_v1. demo-mcl is v3.1; demo-mcl-legacy is historical. No automatic mining/training.', inputSchema],
  ['cil_plan', 'Plan algorithm-smoke, protected paper-training (blocked), or registered-gpu with task_id. registered-gpu uses admin hash-pinned user approval; no caller-selected epochs/paths. TRAIN30-GL is a NEW 30-epoch one-stage engineering job, not old campaign restart.', schema({ kind: { enum: ['algorithm-smoke', 'paper-training','registered-gpu'] }, task_id:string, arm: string, seed: { type: 'integer' }, start_stage: { type: 'integer' }, parent_arm: string, parent_seed: { type: 'integer' }, protocol_id: string })],
  ['cil_submit', 'Submit approved CPU smoke or registered GPU plan with exact plan_hash. GPU tasks are asynchronous Task Scheduler jobs, globally once-only per registered ID. Poll job_status; running is not completed. Historical paper-training cannot run.', schema({ plan_id: string, plan_hash: string, idempotency_key: string }, ['plan_id', 'plan_hash', 'idempotency_key'])],
  ['seedsam_infer','Run REAL YOLO+MobileSAM/F3d inference from a user-authorized registered sam-infer task. No cached SAM reuse, no GT in refinement. Asynchronous, returns gpu job_id; check job_status. Get exact task spec_sha256 from catalog_query.',schema({task_id:string,spec_sha256:string},['task_id','spec_sha256'])],
  ['mcl_mine','Run REAL YOLO prediction + instance-level MCLv3.1 mining on registered OLD TRAIN pool. Includes misses and boundary lane. No cached prediction reuse. Asynchronous; returns gpu job_id. Use registered task spec_sha256 and poll job_status.',schema({task_id:string,spec_sha256:string},['task_id','spec_sha256'])],
  ['job_status', 'Read persisted actual task state and exit code. Running is NOT completed. Interrupted tasks are not auto-resubmitted.', schema({ job_id: string }, ['job_id'])],
  ['artifact_verify', 'Verify the entire stored SHA256. Small values return directly; large values need a JSON key pointer (not a file path). Lists return a bounded page with exact total. Example pointer=["selected","Bitter Gourd"], offset=0, limit=3.', schema({ artifact_id: string, pointer: { type: 'array', items: string, maxItems: 12 }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 5 } }, ['artifact_id'])],
  ['metrics_read', 'Read a hash-pinned registered real result, requiring explicit best/e30 and raw/deployed. Never guess or substitute metric lanes.', schema({ run_id: string, endpoint: { enum: ['best', 'e30'] }, lane: { enum: ['raw', 'deployed'] } }, ['run_id', 'endpoint', 'lane'])],
].map(([name, description, inputSchema]) => ({ name, description, inputSchema, annotations: { destructiveHint: false, openWorldHint: false } }))

export function callTool(tool, args, options = {}) {
  if (!TOOLS.some(item => item.name === tool)) return Promise.reject(new Error(`Unknown tool ${tool}`))
  const input = JSON.stringify({ tool, arguments: args })
  if (Buffer.byteLength(input) > 4 * 1024 * 1024) return Promise.reject(new Error('Tool request exceeds 4 MiB'))
  const config = loadConfig()
  return new Promise((resolvePromise, reject) => {
    const child = spawn(options.python ?? process.env.SEED_TOOLS_PYTHON ?? config.python.train,
      ['-m', 'seed_tools.cli', 'dispatch'], { cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
        env: { ...process.env, PYTHONUTF8: '1', OMP_NUM_THREADS: '1', MKL_NUM_THREADS: '1',
          OPENBLAS_NUM_THREADS: '1', YOLO_AUTOINSTALL: 'false',
          ...(options.outputRoot ? { SEED_TOOLS_OUTPUT: resolve(options.outputRoot) } : {}) } })
    let stdout = '', stderr = '', timedOut = false
    const timer = setTimeout(() => { timedOut = true; child.kill() }, options.timeout ?? 120000)
    child.stdout.on('data', chunk => {
      stdout += chunk
      if (Buffer.byteLength(stdout) > 20 * 1024 * 1024) { timedOut = true; child.kill() }
    })
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-5000) })
    child.stdin.on('error', () => {})
    child.on('error', error => { clearTimeout(timer); reject(error) })
    child.on('close', code => {
      clearTimeout(timer)
      if (timedOut) return reject(new Error('Bounded algorithm call timed out/output limit exceeded; inspect job status before retrying'))
      try {
        const result = JSON.parse(stdout)
        if (code && result.ok) throw new Error(`Python exited ${code}`)
        resolvePromise(result)
      } catch { reject(new Error(`Tool process failed (${code}): ${stderr || stdout.slice(-1000)}`)) }
    })
    child.stdin.end(input)
  })
}

export function serve() {
  const send = message => process.stdout.write(`${JSON.stringify(message)}\n`)
  // Serialize calls: no concurrent controller windows and no interleaved long operations.
  let chain = Promise.resolve()
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  lines.on('line', line => {
    chain = chain.then(async () => {
      let request
      try { request = JSON.parse(line) } catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } }); return }
      const { id, method, params = {} } = request
      if (id === undefined) return // notifications/initialized, cancellation
      try {
        let result
        if (method === 'initialize') result = { protocolVersion: '2025-03-26', serverInfo: { name: 'seed-cil-tools', version: '0.1.0' }, capabilities: { tools: { listChanged: false } },
          instructions: 'Use catalog_query and module_help. Cached cores and real neural jobs are distinct. seedsam_infer/mcl_mine and registered-gpu plans run ONLY catalog-listed user-authorized tasks. Exact spec hash required, no paths or arbitrary epochs. Submission is not completion; poll job_status then artifact_verify. Never restart historical paper campaigns. MCL version must be explicit.' }
        else if (method === 'ping') result = {}
        else if (method === 'tools/list') result = { tools: TOOLS }
        else if (method === 'tools/call') {
          const value = await callTool(params.name, params.arguments ?? {})
          result = { content: [{ type: 'text', text: JSON.stringify(value) }], isError: !value.ok }
        } else { send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not supported' } }); return }
        send({ jsonrpc: '2.0', id, result })
      } catch (error) { send({ jsonrpc: '2.0', id, error: { code: -32603, message: error.message } }) }
    }).catch(error => { process.stderr.write(`${error.message}\n`) })
  })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) serve()
