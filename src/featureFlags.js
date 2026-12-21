// test 相关功能的开关。
//
// 为什么用开关而不是删代码：
//   · 「暂时去掉」意味着随时可能要回来。删文件之后恢复成本高，还容易漏掉某处
//     （路由挂了、页面还在；页面藏了、onMounted 还在轮询 —— 都会留下半死状态）。
//   · 三个 test 入口分别落在「后端路由 / 训练页区块 / 独立页签」三处，
//     用同一个常量控制，切换时只需改 `true`/`false`，不必再读一遍代码。
//
// 历史：2026-12-02 一度全部关闭；2026-12-06 按要求重新开启。
// 关闭时的表现是「路由不挂载（请求 404）+ 页面区块不渲染」，不是返回错误码 ——
// 挂一个永远报错的空路由会让前端以为服务在、只是参数不对。
//
// ⚠️ 这些开关只影响「对外的 test 接口与入口」：
//   · 训练**从不读 test**，训练产物里 `plan.test` 的「测试集已登记 N 张」与它们无关
//     （trainingTestSplit.test.js 守的正是这条契约 —— 训练不读 test、但 test 张数要登记）。
//   · test 数据集与 `/api/model-test` 的类别覆盖校验都在 runner 内部，开关只管挂不挂。
export const FEATURES = {
  // 「模型测试」：GET/POST /api/model-test（模型库某个权重 × 一个 test 集）
  modelTest: true,
  // 「逐阶段 test 评估」：/api/test-eval
  testEval: true,
  // 「GL 测试集核验」页（App.vue 的 activeTab === 'test' 分支）
  glTestPanel: true,
}

/** 任一 test 接口是否还开着 —— 路由层用它决定是否挂载。 */
export const ANY_TEST_API = FEATURES.modelTest || FEATURES.testEval
