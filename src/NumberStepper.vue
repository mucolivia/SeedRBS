<script setup>
// 数字参数输入：紧凑排版 + ± 微调按钮。
//
// 这一类是「高频可修改的训练/推理参数」（epochs、imgsz、conf 等），
// 所以给它独立的视觉语言：等宽数字、稍强的边框与底色、两侧常驻的步进按钮。
// 与文件路径输入框（.path-input，弱化安静）明确区分开。
import { computed } from 'vue'
import { Minus, Plus } from 'lucide-vue-next'

const props = defineProps({
  modelValue: { type: [Number, String], default: 0 },
  min: { type: Number, default: undefined },
  max: { type: Number, default: undefined },
  step: { type: Number, default: 1 },
  disabled: { type: Boolean, default: false },
  // 小数位数：用来把 0.30000000000000004 这类浮点噪声截干净
  precision: { type: Number, default: undefined },
})
const emit = defineEmits(['update:modelValue'])

const numeric = computed(() => {
  const value = Number(props.modelValue)
  return Number.isFinite(value) ? value : 0
})

// 步长可能是 0.0001 这类小数，按步长自身的小数位决定保留几位
const decimals = computed(() => {
  if (props.precision !== undefined) return props.precision
  const text = String(props.step)
  const dot = text.indexOf('.')
  return dot >= 0 ? text.length - dot - 1 : 0
})

function round(value) {
  const factor = 10 ** decimals.value
  return Math.round(value * factor) / factor
}

function clamp(value) {
  let next = value
  if (props.min !== undefined && next < props.min) next = props.min
  if (props.max !== undefined && next > props.max) next = props.max
  return round(next)
}

const canDecrease = computed(() => !props.disabled && (props.min === undefined || numeric.value > props.min))
const canIncrease = computed(() => !props.disabled && (props.max === undefined || numeric.value < props.max))

function bump(direction) {
  if (props.disabled) return
  emit('update:modelValue', clamp(numeric.value + direction * props.step))
}

function onInput(event) {
  const raw = event.target.value
  if (raw === '' || raw === '-') return
  const value = Number(raw)
  if (!Number.isFinite(value)) return
  // 输入过程中不夹到边界，否则想打 "1280" 会在 "1" 时就被抬到 min
  emit('update:modelValue', round(value))
}

function onBlur(event) {
  const value = Number(event.target.value)
  event.target.value = String(clamp(Number.isFinite(value) ? value : numeric.value))
}
</script>

<template>
  <div class="number-stepper" :class="{ disabled }">
    <button class="stepper-button" type="button" :disabled="!canDecrease" tabindex="-1" :aria-label="`减少 ${step}`" @click="bump(-1)">
      <Minus :size="12" :stroke-width="2.6" />
    </button>
    <input
      class="number-input"
      type="number"
      inputmode="decimal"
      :value="modelValue"
      :min="min"
      :max="max"
      :step="step"
      :disabled="disabled"
      @input="onInput"
      @blur="onBlur"
    />
    <button class="stepper-button" type="button" :disabled="!canIncrease" tabindex="-1" :aria-label="`增加 ${step}`" @click="bump(1)">
      <Plus :size="12" :stroke-width="2.6" />
    </button>
  </div>
</template>

<style scoped>
/* 三段式：− 数字 + ，整体是一个紧凑控件 */
.number-stepper {
  display: flex; align-items: stretch; min-width: 0;
  height: 32px; border: 1px solid #c9d6c1; border-radius: 7px;
  background: #fff; overflow: hidden;
  transition: border-color .16s ease, box-shadow .16s ease;
}
.number-stepper:focus-within { border-color: #8fb884; box-shadow: 0 0 0 3px rgba(143, 184, 132, .18); }
.number-stepper.disabled { background: #f4f7f1; opacity: .6; }

.stepper-button {
  display: grid; place-items: center; flex: none; width: 24px;
  border: 0; background: #eef4e8; color: #4d6a57; cursor: pointer;
  transition: background .14s ease, color .14s ease;
}
.stepper-button:hover:not(:disabled) { background: #dcebd3; color: var(--forest); }
.stepper-button:active:not(:disabled) { background: #cfe3c4; }
.stepper-button:disabled { opacity: .35; cursor: not-allowed; }

/* 等宽数字让 32 / 1280 / 0.0001 上下对齐，扫一眼就能比大小 */
.number-input {
  flex: 1 1 auto; min-width: 0; width: 100%;
  padding: 0 4px; border: 0; background: transparent; outline: none;
  color: #2d4f35; font-size: 12px; font-weight: 700;
  font-variant-numeric: tabular-nums; text-align: center;
  -moz-appearance: textfield; appearance: textfield;
}
.number-input::-webkit-outer-spin-button,
.number-input::-webkit-inner-spin-button { -webkit-appearance: none; margin: 0; }
.number-input:disabled { color: #8a9789; }
</style>
