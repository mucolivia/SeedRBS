<script setup>
// User Guide：覆盖在整页之上的说明弹层。
//
// 内容来自**原首页**（`backup/homepage-removed-20261114/HomePage.vue`）。
// 那个首页后来被删了（打开就是模型工作台，六个页签本身已表达全部功能），
// 但它那套「平台是做什么的 / 五个模块分别解决什么问题 / 新手怎么开始」的说明是有用的，
// 于是搬到这里 —— 需要时点开看，而不是每次都挡在首屏（用户要求）。
//
// 三个关闭入口都接好了：右上角 X、底部「关闭」按钮、Esc 键。
// 点遮罩不关闭 —— 这是说明文档，误点空白处就关掉会让人反复重开。
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { Database, Dna, Layers3, Pencil, ScanLine, X } from 'lucide-vue-next'
import { t } from './i18n.js'

const emit = defineEmits(['close'])

const scroller = ref(null)
const openModule = ref('model')

// 五个模块的说明。文案沿用原首页，只是把 tab 切换换成全部平铺 ——
// 说明文档里不该藏内容，一屏能看完比点五次更省事。
const modules = [
  {
    key: 'model', icon: Layers3, title: t('模型工作台'), subtitle: t('选择模型，开始一次实验'),
    description: t('浏览模型库，选择适合当前研究的权重与数据集，在同一个工作区中配置训练参数、查看任务状态。'),
    points: [t('模型库浏览与筛选'), t('数据集选择与训练配置'), t('训练状态与实验记录')],
  },
  {
    key: 'annotation', icon: Pencil, title: t('图像标定'), subtitle: t('少量轻标注，更多样本用桌面工具'),
    description: t('少量图像直接在浏览器里标注；样本较多时，下载并使用 LabelMe；标注完成后，再转换成需要的文件格式。'),
    points: [t('轻标注：少量图像直接标注'), t('LabelMe：下载桌面工具'), t('后处理：转换格式与归档进样本')],
  },
  {
    key: 'data', icon: Database, title: t('制作数据集'), subtitle: t('让整理好的数据，成为研究的起点'),
    description: t('从标注数据出发配置抽样方案，制作训练、验证与测试数据集，并查看、下载和管理已有数据集。'),
    points: [t('抽样方案配置'), t('训练 / 验证 / 测试划分'), t('已有数据集管理与下载')],
  },
  {
    key: 'measure', icon: ScanLine, title: t('表型测量'), subtitle: t('从种子图像中，提取可观察的性状'),
    description: t('选择任意模型进行图像预测，浏览识别与轮廓结果，使用已有的测量工具整理表型信息并导出结果。'),
    points: [t('模型图像预测'), t('识别结果与轮廓预览'), t('测量结果导出')],
  },
  {
    key: 'gwas', icon: Dna, title: t('GWAS 分析'), subtitle: t('进一步探索，性状背后的遗传线索'),
    description: t('准备分析所需的表型与基因型等文件，配置 GWAS 任务，查看分析图表与历史结果，让研究向更深处延伸。'),
    points: [t('分析文件准备'), t('GWAS 任务配置'), t('结果图表与历史记录')],
  },
]

// 原首页的「第一次使用」三步。
const steps = [
  [t('选择任务'), t('从图像标定、模型训练或表型测量开始。')],
  [t('准备数据'), t('按任务需要，选择图像、数据集或分析文件。')],
  [t('运行与查看'), t('查看任务状态，浏览对应的结果与记录。')],
]

// 三条真正容易读错的地方。刻意不重复侧栏那两行（论文权重按组归档 / 部署口径含 SeedSAM）
// —— 那两条在侧栏常驻可见，再抄进说明里就是同一句话出现两遍。
const notes = [
  t('两条训练链的 GL 位置相反：四作物链从 GL 起，十九类链里 GL 是最后一个阶段。'),
  t('指标没读到时写「未核实」，不填 0。'),
  t('归档只复制，过程目录保持原样；归档后才能在模型库里选到它。'),
]

function close() {
  emit('close')
}

// Esc 关闭。用 window 而不是面板上的 @keydown：
// 打开时焦点不一定在弹层内（页面是首屏渲染的，用户可能刚从别处点过来）。
function onKeydown(event) {
  if (event.key === 'Escape') close()
}

onMounted(() => {
  window.addEventListener('keydown', onKeydown)
  // 打开时把焦点移进弹层，键盘用户能立刻用 Esc / Tab 操作
  scroller.value?.focus?.()
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown)
})
</script>

<template>
  <Teleport to="body">
    <div class="guide-mask" role="presentation">
      <section
        class="guide-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="guide-title"
        :aria-label="t('User Guide')"
      >
        <header class="guide-head">
          <div class="guide-head-copy">
            <span class="eyebrow">USER GUIDE</span>
            <h2 id="guide-title">{{ t('User Guide') }}</h2>
          </div>
          <button class="guide-close" type="button" :title="t('关闭')" :aria-label="t('关闭')" @click="close">
            <X :size="17" />
          </button>
        </header>

        <!-- 内容区：可滚动。tabindex 让键盘能聚焦后滚动。 -->
        <div ref="scroller" class="guide-body" tabindex="0">
          <section class="guide-hero">
            <span class="guide-label">{{ t('种子识别成果展示平台') }}</span>
            <h3>{{ t('读懂每一粒种子，看见研究的可能。') }}</h3>
            <p>{{ t('把图像标定、模型训练、表型测量与 GWAS 分析连接在一个清晰的工作空间，让每一步研究都有迹可循。') }}</p>
          </section>

          <section class="guide-section">
            <h4>{{ t('你的研究，从哪个问题开始？') }}</h4>
            <div class="guide-modules">
              <article v-for="item in modules" :key="item.key" class="guide-module" :class="{ open: openModule === item.key }">
                <button type="button" class="guide-module-head" :aria-expanded="openModule === item.key" @click="openModule = openModule === item.key ? '' : item.key">
                  <component :is="item.icon" :size="17" :stroke-width="1.6" />
                  <strong>{{ item.title }}</strong>
                  <em>{{ item.subtitle }}</em>
                </button>
                <div v-if="openModule === item.key" class="guide-module-body">
                  <p>{{ item.description }}</p>
                  <ul><li v-for="point in item.points" :key="point">{{ point }}</li></ul>
                </div>
              </article>
            </div>
          </section>

          <section class="guide-section">
            <h4>{{ t('第一次使用？从你的图像开始。') }}</h4>
            <p class="guide-lead">{{ t('准备一组种子图像，选择需要完成的任务，按自己的节奏开始探索。') }}</p>
            <ol class="guide-steps">
              <li v-for="(step, index) in steps" :key="step[0]">
                <span class="guide-step-number">{{ String(index + 1).padStart(2, '0') }}</span>
                <div><strong>{{ step[0] }}</strong><p>{{ step[1] }}</p></div>
              </li>
            </ol>
          </section>

          <section class="guide-section">
            <h4>{{ t('读数时请注意') }}</h4>
            <ul class="guide-notes"><li v-for="note in notes" :key="note">{{ note }}</li></ul>
          </section>

          <footer class="guide-sign">{{ t('模型研究 · 表型测量 · 数据探索') }}</footer>
        </div>

        <footer class="guide-foot">
          <button class="guide-dismiss" type="button" @click="close">{{ t('关闭') }}</button>
        </footer>
      </section>
    </div>
  </Teleport>
</template>

<style scoped>
/* 遮罩：盖住整个视口，微弱模糊让后面的工作台退到次要位置，但不至于完全看不见。 */
.guide-mask {
  position: fixed;
  inset: 0;
  z-index: 200;
  display: grid;
  place-items: center;
  padding: 24px;
  background: oklch(28% 0.02 140 / 0.42);
  backdrop-filter: blur(3px);
  -webkit-backdrop-filter: blur(3px);
}

/* 卡片：定高（视口内），内部滚动 —— 内容以后变长也不会把卡片撑出屏幕。
   高度用 min() 而不是写死 vh，是为了小窗口下仍留出上下边距。 */
.guide-card {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr) auto;
  width: min(880px, 92vw);
  height: min(78vh, 720px);
  border: 1px solid var(--sv-line, #d7e1d0);
  border-radius: 18px;
  background: var(--sv-surface, #fff);
  box-shadow: 0 32px 80px oklch(28% 0.02 140 / 0.28);
  overflow: hidden;
}

/* 标题居中：head 用 grid 居中 + 关闭按钮绝对定位钉右上角。
   不能再用 space-between —— 那样标题会被右侧按钮挤偏，「居中」是假的。 */
.guide-head {
  position: relative;
  display: grid;
  justify-items: center;
  padding: 16px 56px 14px;
  border-bottom: 1px solid var(--sv-line, #d7e1d0);
}
.guide-head-copy { display: grid; justify-items: center; gap: 2px; min-width: 0; text-align: center; }
.guide-head-copy .eyebrow {
  color: var(--sv-muted, #8a9789);
  font-size: 10px;
  letter-spacing: .16em;
}
.guide-head-copy h2 {
  margin: 0;
  color: var(--sv-green, #3f7a44);
  font-family: var(--sv-heading, inherit);
  font-size: 20px;
  font-weight: 650;
  line-height: 1.3;
}

/* 右上角关闭：圆形图标按钮，hover 加深背景 —— 与侧栏/导航的图标按钮同一套手感。
   绝对定位是为了让标题能真正居中（不占 head 的流内宽度）。 */
.guide-close {
  position: absolute;
  top: 50%;
  right: 16px;
  transform: translateY(-50%);
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 999px;
  background: transparent;
  color: var(--sv-muted, #8a9789);
  cursor: pointer;
  transition: background-color .16s ease, color .16s ease, border-color .16s ease;
}
.guide-close:hover { background: var(--sv-soft, #f1f4ec); border-color: var(--sv-line, #d7e1d0); color: var(--sv-green, #3f7a44); }
.guide-close:focus-visible { outline: 2px solid var(--sv-green, #3f7a44); outline-offset: 2px; }

/* 内容区：可上下滚动。min-height: 0 是 grid 里让子项真正能滚的必要条件。
   原来是 place-items: center（只有一个占位词时居中）；现在有正文，改成顶对齐 + 限宽，
   否则整块内容会垂直居中、首屏顶部空白很大。 */
.guide-body {
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 22px 26px 26px;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  align-content: start;
  justify-items: stretch;
  gap: 22px;
  scrollbar-width: thin;
}
.guide-body:focus-visible { outline: 2px solid var(--sv-green, #3f7a44); outline-offset: -2px; }

/* ── 正文章节（内容来自已删除的原首页）────────────────────────────── */
.guide-hero { display: grid; gap: 7px; padding-bottom: 20px; border-bottom: 1px solid var(--sv-line, #d7e1d0); }
.guide-label { color: var(--sv-muted, #8a9789); font-size: 10px; letter-spacing: .14em; }
.guide-hero h3 { margin: 0; color: var(--sv-green, #3f7a44); font-family: var(--sv-heading, inherit); font-size: 22px; font-weight: 650; line-height: 1.35; text-wrap: balance; }
.guide-hero p { margin: 0; max-width: 62ch; color: #52654d; font-size: 13px; line-height: 1.8; }

.guide-section { display: grid; gap: 10px; }
.guide-section h4 { margin: 0; color: var(--sv-ink, #28352d); font-size: 14px; font-weight: 650; }
.guide-lead { margin: 0; color: #66795f; font-size: 12.5px; line-height: 1.75; }

.guide-modules { display: grid; gap: 6px; }
.guide-module { border: 1px solid var(--sv-line, #d7e1d0); border-radius: 11px; background: var(--sv-surface, #fff); overflow: hidden; }
.guide-module.open { border-color: var(--sv-green, #3f7a44); }
.guide-module-head { display: grid; grid-template-columns: auto minmax(0, auto) minmax(0, 1fr); align-items: center; gap: 9px; width: 100%; padding: 10px 13px; border: 0; background: transparent; color: #34463a; font-family: inherit; text-align: left; cursor: pointer; }
.guide-module-head:hover { background: var(--sv-soft, #f1f4ec); }
.guide-module-head svg { flex: none; color: var(--sv-green, #3f7a44); }
.guide-module-head strong { font-size: 13px; }
.guide-module-head em { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--sv-muted, #8a9789); font-style: normal; font-size: 11.5px; text-align: right; }
.guide-module-body { display: grid; gap: 8px; padding: 0 13px 12px 39px; }
.guide-module-body p { margin: 0; color: #52654d; font-size: 12.5px; line-height: 1.8; }
.guide-module-body ul { display: grid; gap: 3px; margin: 0; padding-left: 16px; color: #66795f; font-size: 12px; line-height: 1.7; }

.guide-steps { display: grid; gap: 10px; margin: 0; padding: 0; list-style: none; }
.guide-steps li { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 12px; align-items: start; }
.guide-step-number { color: var(--sv-green, #3f7a44); font-family: var(--sv-mono, ui-monospace, monospace); font-size: 15px; font-weight: 700; font-variant-numeric: tabular-nums; }
.guide-steps strong { display: block; color: #2f4a38; font-size: 12.5px; }
.guide-steps p { margin: 2px 0 0; color: #66795f; font-size: 12px; line-height: 1.7; }

.guide-notes { display: grid; gap: 5px; margin: 0; padding-left: 18px; color: #52654d; font-size: 12.5px; line-height: 1.8; }
.guide-sign { padding-top: 14px; border-top: 1px solid var(--sv-line, #d7e1d0); color: var(--sv-muted, #8a9789); font-size: 11px; letter-spacing: .06em; }

/* 底部关闭按钮也居中 —— 与上方居中的标题对齐。 */
.guide-foot {
  display: flex;
  justify-content: center;
  padding: 12px 18px 14px;
  border-top: 1px solid var(--sv-line, #d7e1d0);
}
.guide-dismiss {
  min-height: 34px;
  padding: 7px 20px;
  border: 1px solid var(--sv-green, #3f7a44);
  border-radius: 999px;
  background: var(--sv-green, #3f7a44);
  color: var(--sv-surface, #fff);
  font-family: var(--sv-font, inherit);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  transition: background-color .16s ease, border-color .16s ease;
}
.guide-dismiss:hover { background: var(--sv-focus, #35633a); border-color: var(--sv-focus, #35633a); }
.guide-dismiss:focus-visible { outline: 2px solid var(--sv-focus, #35633a); outline-offset: 2px; }

@media (max-width: 640px) {
  .guide-mask { padding: 12px; }
  .guide-card { width: 100%; height: min(86vh, 720px); border-radius: 14px; }
  .guide-head { padding: 13px 48px 11px; }
  .guide-close { right: 10px; }
  .guide-head-copy h2 { font-size: 17px; }
  .guide-body { padding: 16px; }
  .guide-placeholder { font-size: 22px; }
  .guide-dismiss { width: 100%; justify-content: center; }
}
</style>
