import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { resolve } from 'node:path'
import assert from 'node:assert/strict'

const campaign=resolve(process.argv[2])
const child=spawn(process.execPath,['seedToolServer.js'],{stdio:['pipe','pipe','pipe'],windowsHide:true,
  env:{...process.env,SEED_TOOLS_OUTPUT:resolve(campaign,'mcp-contract'),SEED_TOOLS_REGISTRY:resolve(campaign,'registry.local.json')}})
const pending=new Map();let id=0,stderr=''
child.stderr.on('data',x=>stderr+=x)
createInterface({input:child.stdout}).on('line',line=>{
  const message=JSON.parse(line);const entry=pending.get(message.id)
  if(entry){pending.delete(message.id);clearTimeout(entry.timer);message.error?entry.reject(new Error(message.error.message)):entry.resolve(message.result)}
})
const request=(method,params={})=>new Promise((resolvePromise,reject)=>{
  const key=++id;const timer=setTimeout(()=>{pending.delete(key);reject(new Error('MCP timeout '+stderr))},160000)
  pending.set(key,{resolve:resolvePromise,reject,timer});child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:key,method,params})+'\n')
})
try{
  const init=await request('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'seed-test',version:'1'}})
  assert.equal(init.serverInfo.name,'seed-cil-tools')
  const list=await request('tools/list');assert.equal(list.tools.length,13)
  for(const [name,args] of [['catalog_query',{}],['balance_update',{fixture_id:'demo-balance'}],
    ['replay_select',{artifact_id:'real-selection-s01'}],['seedsam_refine',{fixture_id:'demo-seedsam'}],
    ['mcl_compose',{fixture_id:'demo-mcl',version:'mcl_v31_dynamic_edges_guard_recovery_boundary_v1'}]]){
    const result=await request('tools/call',{name,arguments:args})
    assert.equal(result.isError,false);assert.equal(JSON.parse(result.content[0].text).ok,true)
  }
  const rejected=await request('tools/call',{name:'mcl_compose',arguments:{fixture_id:'demo-mcl'}})
  assert.equal(rejected.isError,true)
  console.log('MCP CONTRACT PASS: 13 discovered, 5 real program calls, version rejection')
}finally{
  child.stdin.end()
  const closed=new Promise(r=>child.once('close',r))
  const timer=setTimeout(()=>child.kill(),5000)
  await closed;clearTimeout(timer)
}
