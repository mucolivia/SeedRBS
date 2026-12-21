"""B7/P4 + CNN/Poincare ranking and D3 interleave, from h_unified_selection.

Only ranking cached features is performed here. This is not feature extraction.
See SOURCES.md for the original implementation and equivalence tests.
"""
import math
import numpy as np

VERSION = "h_b7_p4_cnn_poincare_diversity_v1"


def poincare_distance(x, y):
    import torch
    def project(value):
        norm = torch.linalg.vector_norm(value, dim=-1, keepdim=True).clamp_min(1e-15)
        return value * torch.clamp((1 - 1e-5) / norm, max=1.)
    x, y = project(x), project(y)
    gap = torch.linalg.vector_norm(x - y, dim=-1)
    den = ((1 - x.square().sum(-1)) * (1 - y.square().sum(-1))).clamp_min(1e-30)
    return 2 * torch.asinh(gap / torch.sqrt(den))


def rank_fused(p4, ball, query_indices, candidate_indices, *, cnn_weight=.5, diversity=.25):
    if not 0<=cnn_weight<=1 or not 0<=diversity<=1:
        raise ValueError("invalid feature blend")
    p4=np.asarray(p4,dtype=np.float64)
    if not np.isfinite(p4).all():
        raise ValueError("nonfinite P4")
    center=p4[query_indices].mean(0)
    center/=max(np.linalg.norm(center),1e-12)
    p4_distance=1-p4[candidate_indices]@center
    candidates=ball[candidate_indices]
    ball_distance=poincare_distance(candidates[:,None],ball[query_indices][None]).mean(-1).numpy()

    def ranks(values):
        order=np.argsort(values,kind='stable')
        out=np.empty(len(values),np.float64)
        out[order]=np.arange(len(values))/max(1,len(values)-1)
        return out

    fused=(1-cnn_weight)*ranks(p4_distance)+cnn_weight*ranks(ball_distance)
    p4_redundancy=(p4[candidate_indices]@p4[candidate_indices].T).clip(-1,1)
    ball_pairwise=poincare_distance(candidates[:,None],candidates[None]).numpy()
    temperature=max(float(np.median(ball_distance)),1e-6)
    ball_redundancy=np.exp(-ball_pairwise/temperature)
    redundant=(1-cnn_weight)*p4_redundancy+cnn_weight*ball_redundancy
    chosen=[]
    remaining=set(range(len(candidate_indices)))
    while remaining:
        best=max(sorted(remaining),key=lambda i:(
            -fused[i]-diversity*max((redundant[i,j] for j in chosen),default=0.),-i))
        chosen.append(best)
        remaining.remove(best)
    return chosen,p4_distance,ball_distance,fused


def select(payload):
    import torch
    records = payload['records']
    p4 = np.asarray(payload['p4'], dtype=np.float64)
    points = np.asarray(payload['poincare'], dtype=np.float64)
    if (p4.ndim != 2 or points.ndim != 2 or len(records) != len(p4)
            or len(points) != len(p4) or len(records) > 2500 or not len(records)
            or not p4.shape[1] or not points.shape[1]):
        raise ValueError('Aligned, nonempty cached features required; max 2500 images')
    if not np.isfinite(p4).all() or not np.isfinite(points).all():
        raise ValueError('Nonfinite features')
    if np.any(np.linalg.norm(points, axis=1) >= 1):
        raise ValueError('Poincare points must be inside the unit ball')
    ids = [row['id'] for row in records]
    if len(set(ids)) != len(ids):
        raise ValueError('Duplicate source ID')
    target = payload['target']
    domains = payload['old_classes']
    if not domains or len(set(domains)) != len(domains) or target in domains:
        raise ValueError('Explicit old classes and a distinct new class required')
    if any(row.get('split') != 'train' or row['class_name'] not in domains + [target]
           for row in records):
        raise ValueError('Only seen-old and current training records are allowed')
    query = [i for i, row in enumerate(records) if row['class_name'] == target]
    if not query:
        raise ValueError('No new-class query')
    fraction = payload.get('quality_fraction', .25)
    if not 0 <= fraction <= .5:
        raise ValueError('Quality fraction must be in [0,.5]')
    selected = {}
    for domain in domains:
        candidates = [i for i, row in enumerate(records) if row['class_name'] == domain]
        if not candidates:
            raise ValueError('Missing old-class pool: ' + domain)
        order, pd, bd, fused = rank_fused(p4, torch.tensor(points, dtype=torch.float64), query,
                                        candidates, cnn_weight=payload.get('cnn_weight', .5),
                                        diversity=payload.get('diversity', .25))
        ranked = [{**records[candidates[i]], 'rank': rank,
                   'b7_p4_cosine_distance': float(pd[i]), 'cnn_poincare_distance': float(bd[i]),
                   'fused_rank_distance': float(fused[i]), 'similarity_distance': float(fused[i])}
                  for rank, i in enumerate(order)]
        quality_order = sorted(ranked, key=lambda row: (-row.get('d3_quality_score', 0.), row['id']))
        mixed, taken, quality_slots = [], set(), 0
        while len(mixed) < len(ranked):
            want_quality = quality_slots + 1 <= int((len(mixed) + 1) * fraction)
            row = next(r for r in (quality_order if want_quality else ranked) if r['id'] not in taken)
            mixed.append({**row, 'similarity_rank_before_quality': row['rank'], 'rank': len(mixed),
                          'selection_lane': 'd3_quality_tail' if want_quality else 'b7_cnn_poincare'})
            taken.add(row['id'])
            quality_slots += int(want_quality)
        selected[domain] = mixed
    return {'algorithm_version': VERSION, 'mode': 'cached_feature_ranking', 'uses_train_only': True,
            'selected': selected, 'feature_extraction_executed': False}
