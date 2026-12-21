<script setup>
// 模型工作台 · 详细信息模块。
//
// 这一页只回答四个问题：这个权重输出多少类、类都是哪些、两个口径各自的 5095 是多少、
// 四个算法模块在它所在的臂里是不是启用。
//
// 依据 .opencode/docs/训练与四模块实现说明_20261110.md 与
// .opencode/docs/提示词_更正模块独立性与累加臂_20261110.md：
// 四模块开关是独立的布尔位，但论文臂 ARMS 是累计阶梯 ——
//   A1_SELECT  = 选图回放
//   A2_BALANCE = 选图回放 + Balance(+IRPD)
//   A3_F3D     = 选图回放 + Balance + SeedSAM
//   A4_FULL    = 选图回放 + Balance + SeedSAM + MCL
// A0_SINGLE 是 19 个独立单类模型（incremental=false），不属于这条阶梯。
import { computed, ref } from 'vue'
import { ChevronDown } from 'lucide-vue-next'
import { t, tName } from './i18n.js'
import { metricLanesFor } from './modelMetrics.js'

const props = defineProps({ model: { type: Object, required: true } })

const MODULE_KEYS = [
  { key: 'selector', label: '选图回放' },
  { key: 'balance', label: 'Balance' },
  { key: 'seedSam', label: 'SeedSAM' },
  { key: 'mcl', label: 'MCL' },
]

// 每个臂的模块位。没有对应项 = 「这个权重不属于消融臂阶梯」，不做 true/false 判断。
const ARM_BITS = {
  A1: { selector: true, balance: false, seedSam: false, mcl: false },
  A2: { selector: true, balance: true, seedSam: false, mcl: false },
  A3: { selector: true, balance: true, seedSam: true, mcl: false },
  A4: { selector: true, balance: true, seedSam: true, mcl: true },
}

const armLabel = computed(() => {
  const family = props.model?.family ?? ''
  const names = { A1: 'A1_SELECT', A2: 'A2_BALANCE', A3: 'A3_F3D', A4: 'A4_FULL' }
  // 不在阶梯上时不叫「训练臂」，避免把 A0 / BASE / GL 之类误读成消融臂
  return names[family] ? t('训练臂 {arm}', { arm: names[family] }) : tName(props.model?.groupLabel ?? family ?? t('未知'))
})

const modules = computed(() => {
  const bits = ARM_BITS[props.model?.family]
  if (!bits) return MODULE_KEYS.map((item) => ({ ...item, state: 'n/a' }))
  return MODULE_KEYS.map((item) => ({ ...item, state: bits[item.key] ? 'on' : 'off' }))
})

const applicable = computed(() => Boolean(ARM_BITS[props.model?.family]))

// ── NC 与类清单 ───────────────────────────────────────────────────────────
// nc 是权重输出头的类数，不是「这个阶段认多少类」。
// 十九类增量链全程固定 nc=19，而 s01 只学过 2 类 —— 两个数字必须分开显示，
// 否则「NC=19 但只列 2 个类」会被当成数据缺失。
const classNames = computed(() => {
  const all = props.model?.allClasses ?? []
  return all.length ? all : (props.model?.seenClasses ?? [])
})

const classIds = computed(() => {
  const all = props.model?.allClassIds ?? []
  return all.length ? all : (props.model?.seenClassIds ?? [])
})

const nc = computed(() => props.model?.nc ?? null)
const seenCount = computed(() => (props.model?.seenClasses ?? []).length)

const ncLabel = computed(() => {
  if (nc.value === null || nc.value === undefined) return t('不适用')
  return String(nc.value)
})

const seenLabel = computed(() => {
  if (nc.value === null || nc.value === undefined) return ''
  return t('该阶段已见 {seen}/{nc} 类', { seen: seenCount.value, nc: nc.value })
})

// ── 两个口径：部署 / 原生 ──────────────────────────────────────────────────
// 做成点开才展开的二级面板：默认只给一个宏平均数值，点开才列「每个作物的最终 5095」。
// 一次只展开一个 —— 两列数值并排容易被当成「同一口径的两个数」。
const openLane = ref('')

// md 反复强调的一点：5095 是「该阶段已见类」的等权宏平均，不是固定 19 类。
// 早期阶段只见过 2 类，那个 100% 就是 2 类的平均，直接和 19 类的数比会得出错误结论。
const scoreBasis = computed(() => {
  if (props.model?.group === 'A0') return t('单类模型（nc=1），5095 就是该类的值')
  const seen = seenCount.value
  const total = nc.value ?? seen
  // 已全部见过时不加「不是固定 N 类」那句 —— 否则会读成「已见 19 类，但不是 19 类」
  if (!total || seen >= total) return t('{total} 类的等权宏平均（该类数已全部见过）', { total })
  return t('已见 {seen}/{total} 类的等权宏平均，未评测的类不计入', { seen, total })
})

// 无 5095 时的原因：GL 未存指标 / 分类只有 Top-1 / 辅助网络 / 历史模型。
// 必须说清「为什么不适用」，否则会被当成读取失败。
const noScoreReason = computed(() => props.model?.noScoreReason ?? '')
const hasScore = computed(() => lanes.value.some((lane) => lane.value !== null))

const lanes = computed(() => metricLanesFor(props.model).map((lane) => ({
  ...lane,
  label: t(lane.label),
  hint: t(lane.hint),
})))

// 差值用 pp 而不是裸数字，避免和 5095 本身混淆
function formatDelta(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return ''
  return `${value > 0 ? '+' : ''}${value.toFixed(2)} pp`
}

// AP@IoU0.95 是另一个指标（只取 0.95 一档），不能和 50-95 混读，所以单独标注
function formatAp95(value) {
  if (value === null || value === undefined) return ''
  return `${(Number(value) * 100).toFixed(1)}%`
}

function toggleLane(key) {
  openLane.value = openLane.value === key ? '' : key
}

function format(value) {
  if (value === null || value === undefined) return t('未记录')
  return Number(value).toFixed(5)
}

function pick5095(block) {
  if (!block || typeof block !== 'object') return null
  const value = block['mAP50-95'] ?? block.AP95
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

// 类名 → 类 ID。λ 是按类 ID 存的（action.lambda_by_class），
// 而逐类指标是按类名存的（per_class），所以要把两边对起来。
const idOfClass = computed(() => {
  const map = new Map()
  classNames.value.forEach((name, index) => map.set(name, classIds.value[index] ?? index))
  return map
})

const classRows = computed(() => {
  const deployed = props.model?.deployedPerClass ?? {}
  const raw = props.model?.rawPerClass ?? {}
  const lambdaById = props.model?.balance?.lambdaByClass ?? {}
  const order = new Map(classNames.value.map((name, index) => [name, index]))

  // 行集合以「NC 全类清单」为准，不是以 per_class 的键为准。
  // 原因：s01 这类早期阶段只在 per_class 里留了当时学过的 2 类，
  // 若按 per_class 建表，表格就只有 2 行，和上面列出的 19 个类对不上，
  // 看起来像「数据丢了」。固定按 19 类出行、未评测的显示 —，语义才一致。
  const names = classNames.value.length
    ? [...classNames.value]
    : [...new Set([...Object.keys(deployed), ...Object.keys(raw)])]

  return names
    .map((name) => {
      const id = idOfClass.value.get(name)
      const rawLambda = id === undefined ? null : lambdaById[String(id)]
      const lambda = rawLambda === null || rawLambda === undefined ? null : Number(rawLambda)
      const block = deployed[name] ?? raw[name]
      return {
        name,
        id: id === undefined ? null : id,
        deployed: pick5095(deployed[name]),
        raw: pick5095(raw[name]),
        lambda: Number.isFinite(lambda) ? lambda : null,
        support: typeof block?.n_gt === 'number' ? block.n_gt : null,
        // 该阶段没有评测过这个类（早期阶段只评测当时见过的类）
        pending: !deployed[name] && !raw[name],
      }
    })
    .sort((left, right) => (order.get(left.name) ?? 999) - (order.get(right.name) ?? 999) || left.name.localeCompare(right.name))
})

// 该阶段尚未评测的类数（早期阶段 per_class 只含当时见过的类）
const pendingCount = computed(() => classRows.value.filter((row) => row.pending).length)

// 某个口径下 5095 恰好为 0 的类数。md 第 6 节确认这些 0 是真实结果（该类完全未检出），
// 不是缺数据 —— 界面必须把这两件事分开，否则会被误读成读取失败。
function zeroCount(laneKey) {
  return classRows.value.filter((row) => {
    if (row.pending) return false
    const value = laneKey === 'deployed' ? row.deployed : row.raw
    return value === 0
  }).length
}

// ── Balance ───────────────────────────────────────────────────────────────
// λ 是按类给的，不是单一标量：s01 只有旧类 0（λ=30），s18 的 18 个旧类分别是 30/60/100。
// 所以这里给「取值集合」而不是一个数，逐类的 λ 放在上面的表格里。
const balance = computed(() => props.model?.balance ?? null)

const balanceEnabled = computed(() => balance.value?.enabled !== false)

const lambdaSummary = computed(() => {
  const values = balance.value?.lambdaValues ?? []
  return values.length ? values.join(' / ') : ''
})

const replayLabel = computed(() => {
  const ratio = balance.value?.replayRatio
  if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return ''
  return t('回放比 {value}', { value: `${(ratio * 100).toFixed(1)}%` })
})

// 模块卡上的「具体取值」。
//
// 只有 Balance 是可量化的：λ 不是单一标量，而是「按旧类」给的
// （action.lambda_by_class：类 ID → λ；实测 s01 只有旧类 0，λ=30；
//  s18 有 18 个旧类，λ 分别取 30 / 60 / 100）。所以这里给取值集合 + 旧类个数，
// 并点明「按旧类给出」—— 只写 30 / 60 / 100 会被读成逐 epoch 的调度表。
//
// 其余三个模块是布尔开关，写「启用 / 未启用」就已是全部信息 —— 不给它们编数字。
// 未启用 / 不适用时同样不显示取值：写「λ 未记录」会被读成「本该有值但丢了」。
function moduleFacts(key) {
  if (key !== 'balance') return []
  const state = modules.value.find((item) => item.key === key)?.state
  if (state !== 'on') return []
  const facts = []
  if (lambdaSummary.value) {
    const classes = balance.value?.lambdaByClass ? Object.keys(balance.value.lambdaByClass).length : 0
    // 单类时不必带「按 N 个旧类」—— 一个旧类只可能有一个 λ
    facts.push(classes > 1
      ? t('λ {values}（按 {n} 个旧类给出）', { values: lambdaSummary.value, n: classes })
      : t('λ {values}', { values: lambdaSummary.value }))
  } else {
    facts.push(t('λ 未记录'))
  }
  if (replayLabel.value) facts.push(replayLabel.value)
  return facts
}
</script>

<template>
  <section class="model-detail" :aria-label="t('详细信息')">
    <!-- 权重指标：NC + 类清单 + 两个口径的 5095（点开看逐类） -->
    <section class="metric-board" :aria-label="t('权重基础指标')">
      <div class="metric-board-head">
        <div>
          <span class="eyebrow">CHECKPOINT METRICS</span>
          <h1>{{ tName(model.name) }}</h1>
        </div>
        <span class="metric-badge">{{ armLabel }}</span>
      </div>

      <dl class="metric-inline">
        <div>
          <dt>NC</dt>
          <dd>
            <strong>{{ ncLabel }}</strong>
            <em v-if="seenLabel">{{ seenLabel }}</em>
          </dd>
        </div>
        <div>
          <dt>{{ t('分辨率') }}</dt>
          <dd><strong>{{ model.resolution ? `${model.resolution}px` : t('未知') }}</strong></dd>
        </div>
      </dl>

      <!-- NC 到底都是什么：按输出头的类顺序列出，这一阶段没学到的不做特殊标记，
           因为「已见几类」上面已经单独写了，重复标注反而难读。 -->
      <div v-if="classNames.length" class="class-block">
        <span class="class-label">{{ t('NC 类别') }}</span>
        <ul class="class-chips">
          <li v-for="(name, index) in classNames" :key="`${name}-${index}`" :class="{ seen: index < seenCount }">
            <code>{{ classIds[index] ?? index }}</code>{{ name }}
          </li>
        </ul>
      </div>

      <!-- 无 5095：说清「为什么不适用」，不要只写「未记录」 -->
      <p v-if="!hasScore" class="no-score" role="note">
        <strong>{{ t('该权重没有 5095 指标') }}</strong>
        <span>{{ noScoreReason || t('源文件未保存 mask AP 指标') }}</span>
      </p>

      <template v-else>
        <div class="metric-provenance">
          <strong>{{ t('该权重的已记录评分') }}</strong>
          <p v-if="model.seed != null || model.epoch != null" class="score-basis">
            <span v-if="model.seed != null">{{ t('训练 seed：{seed}', { seed: String(model.seed).replace(/^seed_/, '') }) }}</span>
            <span v-if="model.epoch != null">{{ t('记录轮次：e{epoch}', { epoch: model.epoch }) }}</span>
          </p>
          <p class="score-basis">{{ t('评测来源：{source}', { source: tName(model.metricNote) || t('未登记') }) }}</p>
          <p class="score-basis">{{ scoreBasis }}</p>
        </div>

        <div class="lane-list">
          <div v-for="lane in lanes" :key="lane.key" class="lane" :class="{ open: openLane === lane.key }">
            <button
              type="button"
              class="lane-head"
              :aria-expanded="openLane === lane.key"
              :disabled="!classRows.length"
              @click="toggleLane(lane.key)"
            >
              <span class="lane-name">
                <strong>{{ lane.label }}</strong>
                <em>
                  {{ lane.hint }}<template v-if="lane.ap95 !== null"> · {{ t('AP@IoU.95 {value}', { value: formatAp95(lane.ap95) }) }}</template>
                </em>
              </span>
              <span class="lane-delta" :class="{ minus: (lane.delta ?? 0) < 0 }">{{ formatDelta(lane.delta) }}</span>
              <span class="lane-value">{{ format(lane.value) }}</span>
              <ChevronDown v-if="classRows.length" :size="15" class="lane-caret" aria-hidden="true" />
            </button>

            <div v-if="openLane === lane.key" class="lane-body">
              <table class="lane-table">
                <thead>
                  <tr>
                    <th>{{ t('类别') }}</th>
                    <th>{{ t('最终 5095') }}</th>
                    <th>{{ t('Balance λ') }}</th>
                    <th>{{ t('样本数') }}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="row in classRows" :key="row.name" :class="{ pending: row.pending, zero: !row.pending && row[lane.metricKey] === 0 }">
                    <th>{{ row.name }}<code v-if="row.id !== null">{{ row.id }}</code></th>
                    <td>{{ row.pending ? '—' : format(row[lane.metricKey]) }}</td>
                    <td>{{ row.lambda === null ? '—' : row.lambda }}</td>
                    <td>{{ row.support === null ? '—' : row.support }}</td>
                  </tr>
                </tbody>
              </table>
              <p v-if="!classRows.length" class="lane-empty">{{ t('该权重没有逐类指标') }}</p>
              <!-- md 特意强调：0 是真实结果，不是缺数据。不写这句会被当成读取失败。 -->
              <p v-else class="lane-foot">
                <span v-if="zeroCount(lane.metricKey)" class="lane-foot-zero">{{ t('0.00000 是真实结果（该类完全未检出），不是缺数据') }}</span>
                <span v-if="pendingCount" class="lane-foot-pending">{{ t('— 是该阶段尚未评测的类') }}</span>
              </p>
            </div>
          </div>
        </div>

        <!-- 「该臂不含 SeedSAM」只对真正的阶梯臂有意义。
             BASE / GL / CLS / PHENO / AUX 不是消融臂，对它们说「该臂」是错的。 -->
      </template>
    </section>

    <!-- 四个模块：该臂里是否启用。只读，改动在训练模块里做。 -->
    <div class="section-heading">
      <div><span class="eyebrow">ALGORITHM MODULES</span><h2>{{ t('算法模块') }}</h2></div>
      <span class="dataset-label">{{ armLabel }}</span>
    </div>

    <p v-if="!applicable" class="record-note">
      {{ t('该权重的分组（{group}）不属于消融臂阶梯，四个模块对它不适用；模块信息只在 A1_SELECT / A2_BALANCE / A3_F3D / A4_FULL 上有定义。', { group: tName(model.groupLabel ?? model.group ?? t('未知')) }) }}
    </p>

    <div class="module-cards" :class="{ 'not-applicable': !applicable }">
      <div v-for="item in modules" :key="item.key" class="module-card" :class="item.state">
        <strong>{{ t(item.label) }}</strong>
        <span v-if="item.state === 'on'" class="module-state on">{{ t('启用') }}</span>
        <span v-else-if="item.state === 'off'" class="module-state off">{{ t('未启用') }}</span>
        <span v-else class="module-state na">{{ t('不适用') }}</span>
        <!-- 只有 Balance 有可量化的参数（λ 与回放比），其余三个是布尔开关，
             写「启用」就已经是全部信息。这里直接给取值，不另开一行重复一遍。 -->
        <ul v-if="moduleFacts(item.key).length" class="module-facts">
          <li v-for="fact in moduleFacts(item.key)" :key="fact">{{ fact }}</li>
        </ul>
      </div>
    </div>
  </section>
</template>

<style scoped>
.model-detail { display: grid; gap: 18px; min-width: 0; }

/* ── 权重指标卡 ── */
.metric-board {
  display: grid;
  gap: 14px;
  /* 卡片右侧那片种子装饰由 workspace-layout.css 提供（原页标题上的那张图挪过来了），
     这里只负责留白与层级。 */
  position: relative;
  padding: 18px 20px 16px;
  border: 1px solid var(--sv-line, #d7e1d0);
  border-radius: 14px;
  background: var(--sv-surface, #fff);
  overflow: hidden;
}
.metric-board > * { position: relative; z-index: 1; }

.metric-board-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.metric-board-head .eyebrow { display: block; font-size: 10px; letter-spacing: .14em; color: var(--sv-muted, #8a9789); }
.metric-board-head h1 {
  margin: 4px 0 0;
  color: var(--sv-green, #3f7a44);
  font-family: var(--sv-heading, inherit);
  font-size: 19px;
  font-weight: 650;
  line-height: 1.35;
  overflow-wrap: anywhere;
}
.metric-badge {
  flex: none;
  padding: 4px 10px;
  border: 1px solid var(--sv-line, #d7e1d0);
  border-radius: 999px;
  color: var(--sv-muted, #8a9789);
  font-size: 11px;
  white-space: nowrap;
}

.metric-inline { display: flex; flex-wrap: wrap; gap: 10px 34px; margin: 0; }
.metric-inline > div { display: grid; gap: 2px; }
.metric-inline dt { color: var(--sv-muted, #8a9789); font-size: 11px; }
.metric-inline dd { display: flex; align-items: baseline; gap: 8px; margin: 0; }
.metric-inline strong { color: var(--sv-ink, #2d4f35); font-size: 21px; font-weight: 650; font-variant-numeric: tabular-nums; }
.metric-inline em { color: var(--sv-muted, #8a9789); font-size: 11px; font-style: normal; }

/* ── NC 类清单 ── */
.class-block { display: grid; gap: 6px; }
.class-label { color: var(--sv-muted, #8a9789); font-size: 11px; }
.class-chips { display: flex; flex-wrap: wrap; gap: 5px; margin: 0; padding: 0; list-style: none; }
.class-chips li {
  display: inline-flex;
  align-items: baseline;
  gap: 5px;
  padding: 3px 8px;
  border: 1px solid var(--sv-line, #d7e1d0);
  border-radius: 999px;
  background: var(--sv-soft, #f1f4ec);
  color: var(--sv-muted, #8a9789);
  font-size: 11px;
  line-height: 1.5;
}
/* 该阶段已经学过的类加深，一眼能看出「19 类头里现在学到第几个」 */
.class-chips li.seen { background: var(--sv-active, #e6f2e0); border-color: var(--sv-green, #6f9a6a); color: var(--sv-ink, #2d4f35); }
.class-chips code { color: var(--sv-muted, #8a9789); font-size: 9.5px; font-variant-numeric: tabular-nums; }

/* ── 已保存的评价来源与指标（二级面板） ── */
.metric-provenance {
  display: grid;
  gap: 3px;
  padding: 9px 12px;
  border: 1px solid var(--sv-line, #d7e1d0);
  border-radius: 8px;
  background: var(--sv-soft, #f1f4ec);
  overflow-wrap: anywhere;
}
.metric-provenance > strong { color: var(--sv-ink, #2d4f35); font-size: 12px; font-weight: 650; }
.metric-provenance span + span { margin-inline-start: 1em; }
/* 口径说明：5095 是「已见类」的等权宏平均，不是固定 19 类。
   早期阶段只见过 2 类，那个 100% 就是 2 类的平均，不写明会被直接拿去和其他臂比。 */
.score-basis {
  margin: 0;
  color: var(--sv-muted, #8a9789);
  font-size: 11.5px;
  line-height: 1.6;
}

/* 无 5095：给原因，不给「未记录」 */
.no-score {
  display: grid;
  gap: 3px;
  margin: 0;
  padding: 11px 13px;
  border: 1px solid var(--sv-line, #d7e1d0);
  border-left: 3px solid var(--sv-gold, #b7893b);
  border-radius: 8px;
  background: var(--sv-soft, #f1f4ec);
  font-size: 12px;
  line-height: 1.65;
}
.no-score strong { color: var(--sv-ink, #2d4f35); font-weight: 600; }
.no-score span { color: var(--sv-muted, #8a9789); }

.lane-list { display: grid; gap: 6px; }
.lane { border: 1px solid var(--sv-line, #d7e1d0); border-radius: 10px; overflow: hidden; }
.lane.open { border-color: var(--sv-green, #6f9a6a); }
.lane-head {
  display: flex;
  align-items: center;
  gap: 12px;
  width: 100%;
  padding: 10px 12px;
  border: 0;
  background: transparent;
  color: var(--sv-ink, #2d4f35);
  font-family: inherit;
  text-align: left;
  cursor: pointer;
}
.lane-head:hover:not(:disabled) { background: var(--sv-soft, #f1f4ec); }
.lane-head:disabled { cursor: default; }
.lane-head:focus-visible { outline: 2px solid var(--sv-green, #3f7a44); outline-offset: -2px; }
.lane-name { display: grid; gap: 1px; min-width: 0; flex: 1 1 auto; }
.lane-name strong { font-size: 12.5px; font-weight: 600; }
.lane-name em { color: var(--sv-muted, #8a9789); font-size: 10.5px; font-style: normal; }
.lane-value { flex: none; color: var(--sv-green, #3f7a44); font-size: 17px; font-weight: 650; font-variant-numeric: tabular-nums; }
/* 部署−原生 差值，单位 pp。负值（原生反而更高）用墓色提醒。 */
.lane-delta { flex: none; color: var(--sv-green, #3f7a44); font-size: 11px; font-variant-numeric: tabular-nums; opacity: .8; }
.lane-delta.minus { color: var(--sv-clay, #a3483f); }
.lane-caret { flex: none; color: var(--sv-muted, #8a9789); transition: transform .16s ease; }
.lane.open .lane-caret { transform: rotate(180deg); }

.lane-body { padding: 0 12px 12px; }
.lane-table { width: 100%; border-collapse: collapse; font-size: 12px; }
.lane-table th, .lane-table td { padding: 5px 8px; border-bottom: 1px solid var(--sv-line, #d7e1d0); text-align: left; }
.lane-table thead th { color: var(--sv-muted, #8a9789); font-size: 10.5px; font-weight: 500; }
.lane-table tbody th { color: var(--sv-ink, #2d4f35); font-weight: 500; }
.lane-table tbody th code { margin-left: 6px; color: var(--sv-muted, #8a9789); font-size: 9.5px; }
.lane-table td { font-variant-numeric: tabular-nums; }
.lane-table tbody tr:last-child th, .lane-table tbody tr:last-child td { border-bottom: 0; }
/* 该阶段还没评测过的类（早期阶段只评测当时见过的类）：整行压淡，
   但仍占一行 —— 表格行数必须和上面的 NC 类数一致，否则会被当成数据缺失。 */
.lane-table tbody tr.pending th, .lane-table tbody tr.pending td { color: var(--sv-muted, #8a9789); opacity: .62; }
/* 5095 恰好为 0：真实结果（该类完全未检出），用墓色与低分区分，不能当成缺数据。 */
.lane-table tbody tr.zero td { color: var(--sv-clay, #a3483f); font-weight: 600; }

.lane-foot { display: flex; flex-wrap: wrap; gap: 4px 14px; margin: 6px 0 0; font-size: 10.5px; line-height: 1.5; }
.lane-foot-zero { color: var(--sv-clay, #a3483f); }
.lane-foot-pending { color: var(--sv-muted, #8a9789); }
.lane-empty { margin: 0; padding: 6px 8px; color: var(--sv-muted, #8a9789); font-size: 11.5px; }

/* ── 模块卡 ── */
.module-cards { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; }
.module-card { display: grid; gap: 8px; align-content: start; padding: 16px 18px; border: 1px solid var(--sv-line, #d7e1d0); border-radius: 12px; background: var(--sv-surface, #fff); }
.module-card strong { font-size: 13px; color: var(--sv-ink, #2d4f35); }
.module-state { justify-self: start; padding: 2px 9px; border-radius: 999px; font-size: 10.5px; font-style: normal; }
.module-state.on { background: var(--sv-active, #e6f2e0); color: var(--sv-green, #3f7a44); }
.module-state.off { background: var(--sv-soft, #f1f4ec); color: var(--sv-muted, #8a9789); }
.module-state.na { background: transparent; color: var(--sv-muted, #8a9789); }
.module-card.on { border-color: var(--sv-green, #6f9a6a); }
.module-cards.not-applicable .module-card { opacity: .62; }
/* 模块的具体取值（目前只有 Balance 有）：贴着状态胶囊往下排，等宽数字便于对账 */
.module-facts { display: grid; gap: 3px; margin: 0; padding: 0; list-style: none; color: var(--sv-green, #3f7a44); font-size: 11.5px; line-height: 1.5; font-variant-numeric: tabular-nums; }

/* 卡片够宽时右上角会出现种子装饰（见 workspace-layout.css 的 .metric-board::before）。
   19 个类名 chips 会一路排到右边缘压到图上，所以宽卡片里给它们让出右侧。
   阈值 880px 与装饰图的显示阈值（820px）留 60px 余量，避免刚好在边界上打架。 */
@container (min-width: 880px) {
  .class-block { max-width: 70%; }
}

@media (max-width: 900px) {
  .module-cards { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 520px) {
  .module-cards { grid-template-columns: minmax(0, 1fr); }
  .metric-board { padding: 15px 14px 13px; }
}
</style>
