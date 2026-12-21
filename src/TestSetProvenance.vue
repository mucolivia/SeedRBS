<script setup>
import { t } from './i18n.js'

defineProps({ provenance: { type: Object, default: null } })
</script>

<template>
  <div class="test-provenance">
    <p v-if="provenance?.frozenHoldout">{{ t('登记为冻结留出面板，未用于训练或选模。') }}</p>
    <template v-if="provenance?.labels?.length">
      <p><strong>{{ t('对照标签来源') }}</strong></p>
      <ul>
        <li v-for="label in provenance.labels" :key="label.name">{{ label.name }}：{{ t(label.source || '未登记') }}</li>
      </ul>
    </template>
    <p v-else>{{ t('未登记对照标签来源。') }}</p>
    <p v-if="provenance?.note">{{ t('数据集备注：{note}', { note: t(provenance.note) }) }}</p>
    <p v-if="provenance?.excludedClasses?.length">
      {{ t('未纳入此测试集：{classes}', { classes: provenance.excludedClasses.join(', ') }) }}
    </p>
    <p>{{ t('使用自动标签时，分数表示与算法参考的一致性，不代表对人工真值的精度。') }}</p>
  </div>
</template>

<style scoped>
.test-provenance {
  display: grid;
  gap: 3px;
  padding: 8px 10px;
  border: 1px solid var(--sv-line, #d7e1d0);
  border-radius: 6px;
  background: var(--sv-soft, #f1f4ec);
  color: var(--sv-ink, #2d4f35);
  font-size: 11.5px;
  line-height: 1.55;
  overflow-wrap: anywhere;
}
.test-provenance p { margin: 0; }
.test-provenance ul { margin: 0; padding-inline-start: 1.4em; }
</style>
