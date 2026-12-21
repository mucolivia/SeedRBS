<script setup>
import { onMounted, ref } from 'vue'
import { Database, RefreshCw } from 'lucide-vue-next'
import { t } from './i18n.js'

const samples = ref([])
const missing = ref(0)
const protocol = ref('')
const error = ref('')
const loading = ref(false)

async function refresh() {
  loading.value = true
  error.value = ''
  try {
    const response = await fetch('/api/dataset-catalog')
    if (!response.ok) throw new Error(t('目录接口返回 {status}', { status: response.status }))
    const catalog = await response.json()
    samples.value = catalog.records.filter((record) => record.split === 'test' && record.crop === 'GL')
    missing.value = catalog.missing ?? 0
    protocol.value = catalog.protocol
  } catch (reason) { samples.value = []; error.value = reason.message }
  finally { loading.value = false }
}

onMounted(refresh)
</script>

<template>
  <section class="gl-test tab-panel">
    <div class="section-heading"><div><span class="eyebrow">FROZEN TEST SET</span><h2>{{ t('GL 测试集核验') }}</h2></div><button class="outline-button" type="button" :disabled="loading" @click="refresh"><RefreshCw :size="15" /> {{ t('刷新') }}</button></div>
    <div class="training-alert warning"><Database :size="18" /><span>{{ t('训练使用固定 NC4 train/val，以下 test 样本与训练隔离。{protocol} · GL 可用 {n} 张{missing}。', { protocol: protocol || t('协议读取中'), n: samples.length, missing: missing ? t('；整个清单缺失 {n} 张图片', { n: missing }) : '' }) }}</span></div>
    <p v-if="error" class="training-alert error" role="alert">{{ t('读取测试集失败：{error}', { error }) }}</p>
    <div v-if="loading" class="empty-state">{{ t('正在读取测试集...') }}</div>
    <div v-else-if="!samples.length && !error" class="empty-state">{{ t('目前没有可核实的 GL 测试样本。') }}</div>
    <div v-else class="gl-test-grid"><figure v-for="sample in samples" :key="sample.id"><img :src="sample.image" :alt="sample.name" loading="lazy" /><figcaption :title="sample.name">{{ sample.name }}</figcaption></figure></div>
  </section>
</template>