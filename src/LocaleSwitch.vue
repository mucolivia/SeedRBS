<script setup>
// 页头右上角的中英文切换：一个紧凑的分段控件（中 | EN）。
// 语言状态在 i18n.js 里，这里只负责显示与切换。
import { Languages } from 'lucide-vue-next'
import { locale, locales, setLocale, t } from './i18n.js'
</script>

<template>
  <div class="locale-switch" role="group" :aria-label="t('切换界面语言')" :title="t('切换界面语言')">
    <Languages :size="14" class="locale-icon" />
    <button
      v-for="item in locales"
      :key="item.key"
      type="button"
      class="locale-option"
      :class="{ active: locale === item.key }"
      :aria-pressed="locale === item.key"
      :title="item.title"
      @click="setLocale(item.key)"
    >{{ item.short }}</button>
  </div>
</template>

<style scoped>
/* 与 .harness-toggle 同高、同圆角语言，放在 header-actions 里不显突兀 */
.locale-switch {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  height: 38px;
  padding: 0 5px 0 8px;
  border: 1px solid var(--glass-line);
  border-radius: 10px;
  background: rgba(126, 168, 116, .06);
}
.locale-icon { color: #6f8878; flex: none; margin-right: 2px; }
.locale-option {
  min-width: 30px;
  height: 26px;
  padding: 0 7px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: #5f7a68;
  font-size: 12px;
  font-weight: 700;
  line-height: 1;
  cursor: pointer;
  transition: background .16s ease, color .16s ease;
}
.locale-option:hover:not(.active) { background: rgba(126, 168, 116, .16); color: var(--forest); }
.locale-option.active {
  background: rgba(126, 168, 116, .3);
  color: var(--forest);
  box-shadow: inset 0 0 0 1px rgba(105, 150, 96, .35);
}
@media (max-width: 800px) {
  .locale-switch { height: 34px; padding: 0 4px 0 7px; }
  .locale-option { min-width: 26px; height: 24px; padding: 0 5px; font-size: 11px; }
  .locale-icon { display: none; }
}
</style>
