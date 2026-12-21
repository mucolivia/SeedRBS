const SEEDSAM_FAMILIES = new Set(['A3', 'A4'])
const NATIVE_FAMILIES = new Set(['A0', 'BASE', 'A1', 'A2'])

function metric(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** Return saved score lanes without assigning a SeedSAM label to unknown archives. */
export function metricLanesFor(model) {
  const family = model?.family ?? ''
  const hasSeedSam = SEEDSAM_FAMILIES.has(family)
  const nativeFamily = NATIVE_FAMILIES.has(family)
  const deployed = metric(model?.map5095)
  const raw = metric(model?.rawMap5095) ?? metric(model?.runBestMap5095)

  if (hasSeedSam) {
    return [
      {
        key: 'deployed',
        metricKey: 'deployed',
        label: '部署 mAP50–95（含 SeedSAM）',
        hint: 'SeedSAM 精修后的输出',
        value: deployed,
        ap95: metric(model?.ap95),
        delta: null,
      },
      {
        key: 'raw',
        metricKey: 'raw',
        label: '原生 mAP50–95（不含 SeedSAM）',
        hint: '模型原样输出',
        value: raw,
        ap95: metric(model?.rawAp95),
        delta: deployed !== null && raw !== null ? (deployed - raw) * 100 : null,
      },
    ]
  }

  if (nativeFamily) {
    const metricKey = raw !== null ? 'raw' : 'deployed'
    return [{
      key: metricKey,
      metricKey,
      label: '原生 mAP50–95',
      hint: '模型原样输出',
      value: raw ?? deployed,
      ap95: raw !== null ? metric(model?.rawAp95) : metric(model?.ap95),
      delta: null,
    }]
  }

  const metricKey = deployed !== null ? 'deployed' : 'raw'
  return [{
    key: metricKey,
    metricKey,
    label: '归档 mAP50–95',
    hint: '以归档记录为准',
    value: deployed ?? raw,
    ap95: deployed !== null ? metric(model?.ap95) : metric(model?.rawAp95),
    delta: null,
  }]
}
