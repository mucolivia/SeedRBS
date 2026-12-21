<script setup>
import { computed } from 'vue'
import { Layers3 } from 'lucide-vue-next'
import { t, tName } from './i18n.js'
// 这个工具栏只负责两件事：
//   · 表型测量页的「当前模型」选择器；
//   · 其余页的页内标题。
// 侧栏收起/展开按钮已移到侧栏边线上（贴边小箭头），不再放在这里。
// 标定页的页标题与工具切换条也已移除（切换走导航栏二级菜单）。
const props = defineProps({ tab: String, mode: String, models: Array, selectedId: String })
defineEmits(['select-model'])
// 文案一律走 t()：以前这里是 `en ? 'Model workspace' : '模型工作台'` 的手写三元，
// 等于把英文另存了一份，词典里查不到，i18n 覆盖率测试也扫不出漏翻。
// t() 读 locale.value，切语言时整个计算属性会重算。
const context = computed(() => ({
  training: [t('模型工作台'), t('先选模型，再配置训练任务。')],
  test: [t('模型评估'), t('查看当前模型与评估结果。')],
  data: [t('制作数据集'), t('从标注图像中抽样，配置训练、验证与测试集。')],
  gwas: [t('GWAS 关联分析'), t('准备基因型与表型文件，开始新的分析。')],
}[props.tab] ?? ['', '']))
</script>

<template>
  <section class="workspace-toolbar" :class="{ 'workspace-toolbar-measure': tab === 'measure' }" :aria-label="t('工作区工具')">
    <label v-if="tab === 'measure'" class="workspace-model-picker">
      <Layers3 :size="18" /><span>{{ t('当前模型') }}</span>
      <select :value="selectedId" @change="$emit('select-model', $event.target.value)">
        <option v-if="!models?.length" value="">{{ t('暂无可用模型') }}</option>
        <option v-for="model in models" :key="model.id" :value="model.id">{{ tName(model.name) }}</option>
      </select>
    </label>
    <div v-if="tab !== 'measure'" class="workspace-context">
      <div class="workspace-context-copy"><strong>{{ context[0] }}</strong><p>{{ context[1] }}</p></div>
    </div>
  </section>
</template>
