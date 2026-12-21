// 一次性验证：D10 链能不能用 clean_source（nc=20 归档池）跑单个作物。
import { resolve } from 'node:path'
import { createTrainingRunner } from '../trainingRunner.js'

const root = process.env.SEEDS_WORKSPACE_ROOT ?? resolve(import.meta.dirname, '..', 'workspace')
const runner = createTrainingRunner(root, { spawn() { throw new Error('不应启动进程') } })
const models = runner.models
console.log('models:', models.map((item) => item.id).join(', ') || '（空）')
const model = models[0]?.id
if (!model) { console.log('没有可用起点权重，跳过'); process.exit(0) }
for (const crop of ['Corn', 'Faba Bean', 'GL']) {
  try {
    const plan = runner.plan({
      mode: 'sequential', model, treeId: 'clean_source', order: [crop],
      epochs: 1, imageSize: 1280, batch: 1, lr0: 0.001, freeze: 0,
      modules: { balance: false, selector: false, seedSam: false },
    })
    const yaml = plan.yamls?.[0]?.text ?? ''
    const nc = /nc: (\d+)/.exec(yaml)?.[1]
    console.log(`OK   ${crop}: nc=${nc} tree=${plan.treeId} blockers=${plan.blockers.length}`)
  } catch (error) {
    console.log(`FAIL ${crop}: ${error.message}`)
  }
}
// 多阶段应因缺 PIR 画布被如实拦下
try {
  runner.plan({
    mode: 'sequential', model, treeId: 'clean_source', order: ['GL', 'Corn'],
    epochs: 1, imageSize: 1280, batch: 1, lr0: 0.001, freeze: 0,
    modules: { balance: false, selector: false, seedSam: false },
  })
  console.log('多阶段: 未拦下（不应发生）')
} catch (error) {
  console.log(`多阶段被拦下（正确）: ${error.message.slice(0, 60)}…`)
}
