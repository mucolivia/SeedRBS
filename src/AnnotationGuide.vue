<script setup>
// 标定页上那条常驻的「二级标题 + 说明文字」已移除（用户要求：不再在页面上放不可收起的大标题）。
// 这里只保留 LabelMe 模式下的官网下载入口 —— 那是可点的功能，不是装饰文字。
import { ArrowUpRight, Download } from 'lucide-vue-next'
import { t } from './i18n.js'
defineProps({ mode: { type: String, default: 'light' } })
// 文案走 t()：以前是 `english ? 'Download LabelMe' : '下载 LabelMe'` 的手写三元，
// 等于把英文另存一份 —— 词典里查不到，i18n 覆盖率测试也扫不出漏翻。
</script>

<template>
  <section v-if="mode === 'labelme'" class="annotation-guide has-download" :aria-label="t('下载 LabelMe')">
    <a class="annotation-download-link" href="https://labelme.io/" target="_blank" rel="noopener noreferrer"><Download :size="15" />{{ t('下载 LabelMe') }}<ArrowUpRight :size="13" /></a>
  </section>
</template>
