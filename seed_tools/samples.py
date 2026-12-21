"""Small public, synthetic examples, never paper training data."""
import copy


def selection():
    return {'target': 'New', 'old_classes': ['Old'],
            'records': [{'id': 'old-a', 'class_name': 'Old', 'split': 'train', 'd3_quality_score': .2},
                        {'id': 'old-b', 'class_name': 'Old', 'split': 'train', 'd3_quality_score': .8},
                        {'id': 'old-c', 'class_name': 'Old', 'split': 'train', 'd3_quality_score': .5},
                        {'id': 'old-d', 'class_name': 'Old', 'split': 'train', 'd3_quality_score': .3},
                        {'id': 'new-a', 'class_name': 'New', 'split': 'train'}],
            'p4': [[1., 0.], [.6, .8], [0., 1.], [-1., 0.], [.8, .6]],
            'poincare': [[.1, 0], [.2, .1], [0, .2], [-.2, 0], [.15, .05]]}


def balance():
    return {'names': ['Old-A', 'Old-B', 'New'], 'stage': 'New', 'current_count': 100,
            'capacities': {'Old-A': 60, 'Old-B': 60}, 'enabled': True,
            'metrics': {'per_class': {d: {'mAP50-95': .8, 'AP95': .65}
                                     for d in ['Old-A', 'Old-B', 'New']}}}


def seedsam():
    mask = [[int(1 <= y < 7 and 1 <= x < 7) for x in range(8)] for y in range(8)]
    field = [[.9 if x else .1 for x in row] for row in mask]
    return {'names': ['Cucumber', 'HG'], 'candidates': [
        {'id': 'instance-a', 'class_id': 0, 'box': [0., 0., 8., 8.], 'confidence': .9,
         'sam': mask, 'frozen': mask, 'field': field, 'soft_valid': True, 'safe_ok': True},
        {'id': 'instance-b', 'class_id': 1, 'box': [0., 0., 8., 8.], 'confidence': .8,
         'sam': mask, 'frozen': mask, 'field': field, 'soft_valid': True, 'safe_ok': True}]}


def mcl():
    names = ['Old-A', 'Old-B']
    return {'base': {'domain_quotas': {d: 35 for d in names}, 'replay_total': 70,
                     'lambda_by_class': {'0': 30., '1': 30.}},
            'rankings': {d: [{'image': f'{d}_{i:03d}.jpg'} for i in range(60)] for d in names},
            'hard': {d: [{'source_id': f'{d}_{i:03d}.jpg', 'score': .8, 'lane': 'MISS'}
                         for i in range(20, 50)] for d in names}}


def legacy():
    # Forty-two equal edges round .5 to 0; other patterns can overshoot the nominal cap.
    return {'base': {'domain_quotas': {'Old-A': 35, 'Old-B': 35}, 'replay_total': 70},
            'edges': [{'src': 'Old-A', 'dst': 'New', 'capacity': 20},
                      {'src': 'Old-B', 'dst': 'New', 'capacity': 20}]}


SAMPLES = {'demo-selection': ('replay_select', selection), 'demo-balance': ('balance_update', balance),
           'demo-seedsam': ('seedsam_refine', seedsam), 'demo-mcl': ('mcl_compose', mcl),
           'demo-mcl-legacy': ('mcl_compose', legacy)}


def get(name, tool):
    if name not in SAMPLES or SAMPLES[name][0] != tool:
        raise ValueError('Unknown or wrong-module fixture ID')
    return copy.deepcopy(SAMPLES[name][1]())
