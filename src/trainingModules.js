// 当前页面的开关规则与历史实验臂分开：SeedSAM 独立，Balance 需要选图，MCL 需要三者全开。
// 前后端共用这份映射，不能把独立 SeedSAM 组合误标为历史 A3_F3D。
export const MODULE_KEYS = ['balance', 'selector', 'seedSam']
export const MODULE_LABELS = { balance: 'Balance', selector: '选图回放', seedSam: 'SeedSAM' }
export const MCL_KEY = 'mcl'
export const VF3_ARM = 'A3_F3D'
export const BASE_ARM = 'D10'

// 只描述已有冻结实验，不因页面允许新组合而改写历史臂或补造清单项。
export const ARM_TABLE = {
  A0_SINGLE: { incremental: false, selector: false, balance: false, seedSam: false, mcl: false },
  A1_SELECT: { incremental: true, selector: true, balance: false, seedSam: false, mcl: false },
  A2_BALANCE: { incremental: true, selector: true, balance: true, seedSam: false, mcl: false },
  A3_F3D: { incremental: true, selector: true, balance: true, seedSam: true, mcl: false },
  A4_FULL: { incremental: true, selector: true, balance: true, seedSam: true, mcl: true },
}
export const INCREMENTAL_ARMS = ['A1_SELECT', 'A2_BALANCE', 'A3_F3D', 'A4_FULL']

export function mclAllowedFor(modules) {
  return MODULE_KEYS.every((key) => modules?.[key] === true)
}

// 返回实际的配置错误；新组合未登记到某条执行链不属于开关依赖错误。
export function moduleDependencyError(modules, mcl = false) {
  if (mcl && !mclAllowedFor(modules)) return 'MCL 需要选图回放、Balance、SeedSAM 全部开启'
  if (modules?.balance === true && modules?.selector !== true) return 'Balance 需要先开启选图回放'
  return ''
}

export function armOf(modules, mcl = false) {
  const bits = Object.fromEntries(MODULE_KEYS.map((key) => [key, modules?.[key] === true]))
  bits.mcl = mcl === true
  for (const name of INCREMENTAL_ARMS) {
    const row = ARM_TABLE[name]
    if ([...MODULE_KEYS, MCL_KEY].every((key) => row[key] === bits[key])) return name
  }
  // 全关走本应用的 D10，不等同于 19 个独立 nc=1 模型 A0_SINGLE。
  if (!MODULE_KEYS.some((key) => bits[key]) && !bits.mcl) return BASE_ARM
  const on = ['selector', 'balance', 'seedSam', MCL_KEY].filter((key) => bits[key])
  return `custom(${on.map((key) => MODULE_LABELS[key] ?? 'MCL').join('+')})`
}

export function isRegisteredArm(name) {
  return INCREMENTAL_ARMS.includes(name)
}
