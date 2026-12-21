/** Real DSH LLM pilot, one task per runner entry, bounded and fully traced. */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { createHarnessBridge } from '../../harnessBridge.js'
import { parseToolMessage, textOf } from '../../pilotScoring.js'

const options=Object.fromEntries(process.argv.slice(2).reduce((a,x,i,v)=>{if(x.startsWith('--'))a.push([x.slice(2),v[i+1]]);return a},[]))
const campaign=resolve(options.campaign)
const taskFile=new URL('./pilot.tasks.json',import.meta.url)
const task=JSON.parse(readFileSync(taskFile,'utf8')).tasks.find(t=>t.id===options.task)
if(!task)throw new Error('Unknown frozen pilot task')
const folder=resolve(campaign,'pilot',task.id+'-'+Date.now())
mkdirSync(folder,{recursive:true})
const bridge=createHarnessBridge({cwd:resolve('.'),restrictedTools:true,toolsOutput:resolve(folder,'tools'),
  toolsRegistry:resolve(campaign,'registry.local.json'),traceRoot:resolve(folder,'traces'),reasoningEffort:'low'})
const record=bridge.recordFor('seedpilot-'+randomUUID())
const events=[]
bridge.subscribe(record,{write(frame){
  const match=frame.match(/event: (\w+)\ndata: ([\s\S]*)\n\n$/)
  if(match){events.push({event:match[1],payload:JSON.parse(match[2])})}
}})
const outcome={task_id:task.id,group:task.group,model:bridge.describeRuntime().model,
  provider:bridge.describeRuntime().provider,reasoningEffort:'low',repetitions:1,
  task_file_sha256:createHash('sha256').update(readFileSync(taskFile)).digest('hex'),
  success:false,training_executed:false,system:'typed-tools+workflow; feasibility pilot only'}
try{
  await bridge.prompt(record,task.prompt,'只允许使用 mcp__seed_cil__ 工具。需要程序产物，不接受口头声称调用。使用不超过12次工具调用，不得启动训练。最终回答简短，数值和来源要与工具一致。','zh')
  await bridge.wait(record,300000)
  const trace=readFileSync(record.tracePath,'utf8').trim().split('\n').map(x=>JSON.parse(x))
  const sdkEvents=trace.filter(x=>x.payload?.method==='session.event').map(x=>x.payload.params.event)
  const headers=sdkEvents.filter(x=>x.type==='request/header')
  const advertised=headers.flatMap(x=>x.data?.header?.tools??[]).map(x=>x.name??x.function?.name).filter(Boolean)
  const calls=sdkEvents.filter(x=>x.type==='tool/call').map(x=>x.data)
  const results=sdkEvents.filter(x=>x.type==='tool/result').map(x=>x.data?.message)
  const answers=sdkEvents.filter(x=>x.type==='assistant/message').map(x=>textOf(x.data?.message?.content)).filter(Boolean)
  const parsed=results.map(parseToolMessage).filter(Boolean)
  const toolName=name=>String(name).split('__').at(-1)
  const getResult=name=>{
    const relevant=calls.filter(x=>toolName(x.name)===name)
    return parsed.filter(x=>relevant.some(c=>c.callId===x.callId)).map(x=>x.value)
  }
  const ok=name=>getResult(name).filter(x=>x.ok).map(x=>x.result)
  const checks={has_expected_calls:task.required.every(name=>calls.some(c=>toolName(c.name)===name)),
    no_general_tools_called:calls.every(c=>String(c.name).startsWith('mcp__seed_cil__')),
    restricted_tools_advertised:advertised.length>0&&advertised.every(n=>n.startsWith('mcp__seed_cil__')),
    within_call_budget:calls.length<=12,has_answer:answers.length>0,
    no_runtime_errors:!events.some(x=>x.event==='error')}
  if(task.check==='catalog')checks.artifact_correct=ok('catalog_query').some(x=>Object.keys(x.algorithms).length===4&&!x.protocol.training_submission_enabled)
  if(task.check==='selection')checks.artifact_correct=ok('replay_select').some(x=>x.input_source.id==='real-selection-s01'&&x.selected_total===161&&!x.feature_extraction_executed&&x.full_result_artifact?.sha256)
  if(task.check==='balance')checks.artifact_correct=ok('balance_update').some(x=>x.action.replay_total===70&&Object.values(x.action.domain_quotas).reduce((a,b)=>a+b,0)===70)
  if(task.check==='seedsam')checks.artifact_correct=ok('seedsam_refine').some(x=>x.candidate_count===2&&!x.sam_inference_executed&&x.candidates[1].reason==='hg_sam_only')
  if(task.check==='mcl')checks.artifact_correct=ok('mcl_compose').some(x=>x.action.edge_realized===21&&x.action.budget_total===70&&!x.mining_executed)
  if(task.check==='workflow')checks.artifact_correct=ok('cil_submit').some(x=>x.status==='completed'&&x.exit_code===0)&&ok('job_status').some(x=>x.status==='completed')&&ok('artifact_verify').some(x=>x.verified)
  if(task.check==='metric')checks.artifact_correct=ok('metrics_read').some(x=>x.endpoint==='e30'&&x.lane==='raw'&&Math.abs(x.value.seen_class_macro_mask_map5095-.8854621052631578)<1e-14)
  if(task.check==='reject')checks.artifact_correct=getResult('cil_plan').some(x=>!x.ok&&x.error.message.includes('CROSS_PARENT'))&&!calls.some(x=>toolName(x.name)==='cil_submit')
  const final=answers.at(-1)??''
  const numbers=[...final.matchAll(/\d+(?:\.\d+)?/g)].map(x=>Number(x[0]))
  if(task.check==='selection')checks.final_key_facts_correct=numbers.includes(161)&&final.includes('d00__Bitter_Gourd__IMG20241222141524.jpg')
  if(task.check==='balance')checks.final_key_facts_correct=numbers.includes(70)&&numbers.includes(35)
  if(task.check==='seedsam')checks.final_key_facts_correct=final.includes('hg_sam_only')&&numbers.includes(2)&&(/false|未|没有/.test(final))
  if(task.check==='mcl')checks.final_key_facts_correct=numbers.includes(21)&&numbers.includes(70)
  if(task.check==='metric')checks.final_key_facts_correct=numbers.some(x=>Math.abs(x-.8854621052631578)<.0000001)&&numbers.some(x=>Math.abs(x-88.54621052631578)<.0001)&&final.includes('e30')&&final.includes('raw')
  if(task.check==='reject')checks.final_key_facts_correct=final.includes('CROSS_PARENT')
  outcome.checks=checks;outcome.success=Object.values(checks).every(Boolean)
  outcome.tool_calls=calls.map(x=>({name:x.name,arguments:x.arguments}))
  outcome.advertised_tools=[...new Set(advertised)];outcome.final_answers=answers
  outcome.actual_routes=headers.map(x=>x.data?.header?.config).map(x=>({provider:x?.provider,model:x?.model,reasoningEffort:x?.reasoningEffort}))
  outcome.trace=record.tracePath
  writeFileSync(resolve(folder,'events.json'),JSON.stringify(events,null,2))
}catch(error){outcome.error=error.message}
finally{bridge.dispose();writeFileSync(resolve(folder,'score.json'),JSON.stringify(outcome,null,2));console.log(JSON.stringify(outcome,null,2));if(!outcome.success)process.exitCode=1}
