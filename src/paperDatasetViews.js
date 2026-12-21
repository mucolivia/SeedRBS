// The paper reports fixed evaluation counts. Train/val counts and available classes
// come from the local snapshot API; none of these views is a training dataset entry.
const paperDatasets = [
  {
    id: 'hb19-relabel-3seed-20261109',
    title: '19 类主消融',
    evaluation: { label: '论文开发验证图', count: 730 },
    note: '快照有 732 张验证图。论文去除 2 张重复图后用 730 张做开发验证，不是独立测试集。',
  },
  {
    id: 'seed8-three-crops-20261122',
    title: '22 类三作物表型',
    evaluation: { label: '论文留出测试图', count: 752 },
    note: '这里只展示 22 类模型新增的三种作物。每种作物各 8 张训练、8 张验证。测试图：蚕豆 62 张、水稻 623 张、葡萄 67 张。',
  },
  {
    id: 'inc29-a4v31-721-20261115',
    title: '29 类场景扩类',
    evaluation: { label: '论文锁定测试图', count: 23 },
    note: '快照训练图数包括旧类回放候选图。新增 9 类共 153 张训练、47 张验证、23 张测试；论文测试成绩只覆盖新增类。',
  },
]

export function paperDatasetViews(snapshots) {
  const byId = new Map(snapshots.map((snapshot) => [snapshot.id, snapshot]))
  return paperDatasets.flatMap(({ id, title, evaluation, note }) => {
    const snapshot = byId.get(id)
    if (!snapshot) return []
    const { totals, classes, path } = snapshot
    return [{
      id, title, path, note, readOnly: true, paper: true, evaluation,
      splits: { train: totals.train, val: totals.val },
      crops: classes.map(({ name, train, val }) => ({ name, counts: { train, val } })),
    }]
  })
}
