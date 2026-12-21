/** Real LLM submits approved GPU jobs, then supervision waits for terminal evidence. */
import { readFileSync, writeFileSync, mkdirSync, appendFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { createHarnessBridge } from '../../harnessBridge.js'
import { callTool } from '../../seedToolServer.js'
import { parseToolMessage,textOf } from '../../pilotScoring.js'

const task=process.argv[2]
const campaign=resolve('output/seed-tools-real-gpu-20261114')
const registry=resolve(campaign,'registry.local.json')
const item=JSON.parse(readFileSync(registry,'utf8')).executions[task]
if(!item)throw new Error('Unregistered GPU pilot task')
process.env.SEED_TOOLS_REGISTRY=registry
const folder=resolve(campaign,'harness',task+'-'+Date.now());mkdirSync(folder,{recursive:true})
const bridge=createHarnessBridge({cwd:process.cwd(),restrictedTools:true,toolsRegistry:registry,
  toolsOutput:resolve(folder,'tools'),traceRoot:resolve(folder,'traces'),reasoningEffort:'low'})
const record=bridge.recordFor('gpu-pilot-'+randomUUID());const events=[]
bridge.subscribe(record,{write(frame){const m=frame.match(/event: (\w+)\ndata: ([\s\S]*)\n\n$/);if(m)events.push({event:m[1],payload:JSON.parse(m[2])})}})
const result={task,operation:item.operation,success:false,actual_submission_via_llm:false,
  not_paper_replication:true,trace:null,stages:[]}
function traceEvents(){return readFileSync(record.tracePath,'utf8').trim().split('\n').map(x=>JSON.parse(x)).filter(x=>x.payload?.method==='session.event').map(x=>x.payload.params.event)}
try{
  const operation=item.operation==='sam-infer'?'seedsam_infer':item.operation==='mcl-mine'?'mcl_mine':'cil_plan(kind=registered-gpu)+cil_submit'
  await bridge.prompt(record,`请用真实工具执行已由用户授权的一次性任务 ${task}，operation=${item.operation}。先catalog_query读取精确spec_sha256，再使用${operation}实际提交。不要调用shell，不改任务/epoch/数据，也不要启动其他ID。提交后查询一次job_status，仍在运行就如实说正在运行，不能把submitted称completed。idempotency_key用real-${task}。这是工程验证，不是论文完整链。`,'只有已登记任务被授权；训练任务必须30实际epoch，无早停。不要用CPU示例替代真实GPU。','zh')
  await bridge.wait(record,300000)
  const initialEvents=traceEvents();const calls=initialEvents.filter(x=>x.type==='tool/call').map(x=>x.data)
  const required=item.operation==='sam-infer'?'seedsam_infer':item.operation==='mcl-mine'?'mcl_mine':'cil_submit'
  const submitCalls=calls.filter(x=>x.name==='mcp__seed_cil__'+required)
  const parsed=initialEvents.filter(x=>x.type==='tool/result').map(x=>parseToolMessage(x.data.message)).filter(Boolean)
  const receipts=parsed.filter(x=>submitCalls.some(c=>c.callId===x.callId)&&x.value.ok).map(x=>x.value.result)
  if(!receipts.some(x=>x.task_id===task&&x.submitted&&!x.duplicate))throw new Error('No unique real LLM submission receipt; do not launch from observer')
  result.actual_submission_via_llm=true;result.submission=receipts
  writeFileSync(resolve(folder,'submission.json'),JSON.stringify(result,null,2))
  const began=Date.now();const limit=item.operation==='train30'?7200000:600000
  let status
  while(Date.now()-began<limit){
    const response=await callTool('job_status',{job_id:'gpu:'+task},{outputRoot:resolve(folder,'tools')})
    if(!response.ok)throw new Error(response.error.message)
    status=response.result
    appendFileSync(resolve(folder,'watch.jsonl'),JSON.stringify({time:new Date().toISOString(),status:status.status,exit:status.exit_code,log:status.log})+'\n')
    if(status.status==='completed')break
    if(['failed','killed','timeout'].includes(status.status))throw new Error('Real GPU task failed; inspect '+status.log)
    console.log(JSON.stringify({task,status:status.status,log:status.log,wait_seconds:Math.round((Date.now()-began)/1000)}))
    await delay(10000)
  }
  if(status?.status!=='completed'||status.exit_code!==0)throw new Error('Observation timeout; job may still be running, do not resubmit')
  result.actual_job=status
  await bridge.prompt(record,`监督器确认 ${task} 已出现终态。请重新实际调用job_status，job_id=gpu:${task}，再用artifact_verify核验返回artifact_id。报告真实图数、SAM调用或挖掘量；训练任务报告epoch和optimizer_steps，并区分smoke和满30epoch。不要只引用我这句话，不提交新任务。`,'报告19图小面板与论文730图不同，不将工程验收成绩当作泛化指标。','zh')
  await bridge.wait(record,300000)
  const all=traceEvents();const toolCalls=all.filter(x=>x.type==='tool/call').map(x=>x.data)
  const headers=all.filter(x=>x.type==='request/header')
  const names=headers.flatMap(x=>x.data?.header?.tools??[]).map(x=>x.name??x.function?.name).filter(Boolean)
  const messages=all.filter(x=>x.type==='tool/result').map(x=>parseToolMessage(x.data.message)).filter(Boolean)
  const verifyCalls=toolCalls.filter(x=>x.name==='mcp__seed_cil__artifact_verify')
  const verified=messages.some(x=>verifyCalls.some(c=>c.callId===x.callId)&&x.value.ok&&x.value.result.verified)
  result.checks={actual_llm_submission:true,terminal_exit0:status.exit_code===0,artifact_verified_by_llm:verified,
    restricted_tools:new Set(names).size===13&&names.every(n=>n.startsWith('mcp__seed_cil__')),
    no_shell_calls:toolCalls.every(x=>x.name.startsWith('mcp__seed_cil__'))}
  result.success=Object.values(result.checks).every(Boolean)
  result.final_answers=all.filter(x=>x.type==='assistant/message').map(x=>textOf(x.data?.message?.content)).filter(Boolean)
  result.tool_calls=toolCalls;result.actual_route=headers.map(x=>x.data.header.config).map(x=>({provider:x.provider,model:x.model,reasoningEffort:x.reasoningEffort}))
  if(!result.success)throw new Error('Actual execution completed but Harness verification checks failed')
  console.log('GPU HARNESS PASS')
}catch(error){result.error=error.message;process.exitCode=1}
finally{result.trace=record.tracePath;bridge.dispose();writeFileSync(resolve(folder,'events.json'),JSON.stringify(events,null,2));writeFileSync(resolve(folder,'score.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result,null,2))}
