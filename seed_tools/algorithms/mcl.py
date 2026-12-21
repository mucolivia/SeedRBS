"""Versioned budget-only MCL planners and v3.1 instance difficulty.

v3.1 is NOT the historical three-seed A4. Mining/refresh needs real predictions.
"""
from collections import Counter
import copy
from pathlib import Path

LEGACY = "mcl_legacy_round_20261110"
VERSION = "mcl_v31_dynamic_edges_guard_recovery_boundary_v1"


def identity(row):
    return Path(row['image']).name


def iou(a, b):
    inter = max(0., min(a[2], b[2]) - max(a[0], b[0])) * max(0., min(a[3], b[3]) - max(a[1], b[1]))
    union = max(0., a[2]-a[0]) * max(0., a[3]-a[1]) + max(0., b[2]-b[0]) * max(0., b[3]-b[1]) - inter
    return inter / union if union > 0 else 0.


def instance_difficulty(ground_truth, boxes, classes, confidences, names):
    pairs = sorted(((iou(gt, box), g, p) for g, (_, gt) in enumerate(ground_truth)
                    for p, box in enumerate(boxes)), reverse=True)
    matched, used = {}, set()
    for overlap, g, p in pairs:
        if overlap >= .5 and g not in matched and p not in used:
            matched[g] = p
            used.add(p)
    difficulty, lanes, errors, boundary = [], [], 0, 0
    for g, (target, _) in enumerate(ground_truth):
        p = matched.get(g)
        if p is None:
            difficulty.append(1.); lanes.append('MISS'); errors += 1
            continue
        overlap = iou(ground_truth[g][1], boxes[p])
        if int(classes[p]) != target:
            difficulty.append(1.); lanes.append(names[int(classes[p])]); errors += 1
        elif overlap < .75:
            difficulty.append(.5); lanes.append('BOUNDARY'); boundary += 1
        else:
            difficulty.append(.25 * (1. - float(confidences[p])))
            lanes.append('UNCERTAIN')
    score = sum(difficulty) / max(1, len(difficulty))
    lane = Counter(lanes).most_common(1)[0][0] if lanes else 'EMPTY_GT'
    return {'score': score, 'lane': lane, 'instances': len(ground_truth), 'instance_errors': errors,
            'boundary_instances': boundary, 'eligible': bool(errors or boundary or score >= .15)}


def plan(base, rankings, hard, exposures, guard=None, recovery=None, edge_cap=21):
    action = copy.deepcopy(base)
    quotas = action['domain_quotas']
    total = int(action.get('replay_total') or sum(quotas.values()))
    if sum(quotas.values()) != total or any(q < 1 for q in quotas.values()):
        raise ValueError('MCL requires the unchanged stage replay budget and old-class coverage')
    guard = dict(guard or {})
    recovery = dict(recovery or {})
    floors = {domain: (count+1)//2 for domain, count in quotas.items()}
    for domain in recovery:
        if domain in quotas:
            floors[domain] = quotas[domain]
    candidates, capacities, strength = {}, {}, {}
    for domain, count in quotas.items():
        pool = rankings[domain]
        identifiers = [identity(row) for row in pool]
        if len(set(identifiers)) != len(identifiers) or count > len(pool):
            raise ValueError('Duplicate/insufficient ranking pool')
        reserved = set(identifiers[:floors[domain]])
        members = {identity(row) for row in pool}
        eligible = [row for row in hard.get(domain, []) if row['source_id'] not in reserved]
        if any(row['source_id'] not in members for row in eligible):
            raise ValueError('Hard image is outside this class training pool')
        if len({row['source_id'] for row in eligible}) != len(eligible):
            raise ValueError('Duplicate hard image')
        eligible.sort(key=lambda row: (exposures.get((domain, row['source_id']), 0), -row['score'], row['source_id']))
        candidates[domain] = eligible
        capacity = min(count-floors[domain], len(eligible))
        capacities[domain] = 0 if domain in guard else capacity
        strength[domain] = sum(row['score'] for row in hard.get(domain, [])) / max(1, len(pool))
    edge_counts = {domain: 0 for domain in quotas}
    target = min(edge_cap, sum(capacities.values()))
    domains = list(quotas)
    for _ in range(target):
        eligible = [domain for domain in domains if edge_counts[domain] < capacities[domain]]
        domain = max(eligible, key=lambda d: (strength[d] / (1 + edge_counts[d]), -domains.index(d)))
        edge_counts[domain] += 1
    selections, edge_plan = {}, Counter()
    for domain, count in edge_counts.items():
        selections[domain] = candidates[domain][:count]
        for row in selections[domain]:
            edge_plan[domain + '->' + row['lane']] += 1
            key = (domain, row['source_id'])
            exposures[key] = exposures.get(key, 0) + 1
    action.update(base_domain_quotas=dict(quotas), representative_floor=floors,
        domain_quotas={domain: count-edge_counts[domain] for domain, count in quotas.items()},
        edge_plan=dict(edge_plan), edge_selected=selections, edge_realized=target,
        edge_budget=edge_cap, edge_shortfall=edge_cap-target,
        guard_suspended=sorted(guard), recovery_active=sorted(recovery),
        recovery_full_representative=bool(recovery), mcl_algorithm=VERSION,
        class_normalized_difficulty=strength, edge_rotation='least_previously_selected_first',
        original_WholeBalance_quotas_unchanged=True, boundary_lane_uses_box_overlap_proxy=True)
    action['budget_total'] = total
    if sum(action['domain_quotas'].values()) + target != total:
        raise ValueError('Budget changed')
    return action


def compose(payload, version=VERSION):
    base = payload['base']
    quotas = base['domain_quotas']
    if any(type(v) is not int or v < 1 for v in quotas.values()) or sum(quotas.values()) != base['replay_total']:
        raise ValueError('Exact integer base quotas and total required')
    if version == LEGACY:
        remaining, edge_plan = dict(quotas), {}
        edges = payload['edges']
        if any(e['src'] not in quotas or type(e['capacity']) is not int or e['capacity'] < 0 for e in edges):
            raise ValueError('Invalid edge table')
        if len({(e['src'], e['dst']) for e in edges}) != len(edges):
            raise ValueError('Duplicate edge')
        mass = sum(e['capacity'] for e in edges)
        nominal = round(base['replay_total'] * .30)
        for edge in sorted(edges, key=lambda e: (-e['capacity'], (e['src'], e['dst']))):
            share = round(nominal * edge['capacity'] / mass) if mass else 0
            take = min(share, remaining[edge['src']], edge['capacity'])
            if take:
                edge_plan[edge['src'] + '->' + edge['dst']] = take
                remaining[edge['src']] -= take
        used = sum(edge_plan.values())
        action = {**copy.deepcopy(base), 'domain_quotas': remaining, 'edge_plan': edge_plan,
                  'edge_realized': used, 'edge_budget': nominal, 'edge_shortfall': nominal-used}
        return {'algorithm_version': LEGACY, 'action': action, 'strict_edge_cap_met': used <= nominal,
                'mining_executed': False, 'state': None}
    if version != VERSION:
        raise ValueError('Unsupported MCL version')
    rankings, hard = payload['rankings'], payload['hard']
    all_ids = [identity(r) for rows in rankings.values() for r in rows]
    if len(set(all_ids)) != len(all_ids):
        raise ValueError('Cross-class duplicate source ID')
    if set(rankings) != set(quotas) or set(hard) - set(quotas):
        raise ValueError('Pool/quotas class mismatch')
    if any(not 0 <= r['score'] <= 1 for rows in hard.values() for r in rows):
        raise ValueError('Difficulty score must be in [0,1]')
    state = copy.deepcopy(payload.get('state') or {})
    if state and set(state.get('base_quotas', {})) != set(quotas):
        raise ValueError('MCL state belongs to another old-class set')
    exposures = {(d, name): n for d, name, n in state.get('exposures', [])}
    if any(type(n) is not int or n < 0 for n in exposures.values()):
        raise ValueError('Invalid exposure count')
    guard, recovery, previous = state.get('guard', {}), state.get('recovery', {}), state.get('previous', {})
    for domain, metrics in payload.get('metrics', {}).get('per_class', {}).items():
        if domain not in quotas:
            continue
        value = metrics['mAP50-95']
        if not 0 <= value <= 1:
            raise ValueError('Feedback must use 0..1 AP')
        reason = 'absolute_low' if value < .50 else ('drop_gt_0.20' if domain in previous and previous[domain]-value > .20 else None)
        if reason:
            guard[domain] = reason
            recovery.pop(domain, None)
        elif domain in guard and value >= .70:
            guard.pop(domain)
            recovery[domain] = 1
        previous[domain] = value
    action = plan(base, rankings, hard, exposures, guard, recovery)
    recovery = {d: n-1 for d, n in recovery.items() if n > 1}
    return {'algorithm_version': VERSION, 'action': action, 'strict_edge_cap_met': True,
            'mining_executed': False, 'refresh_executed': False,
            'state': {'base_quotas': quotas, 'exposures': [[d, i, n] for (d, i), n in sorted(exposures.items())],
                      'guard': guard, 'recovery': recovery, 'previous': previous}}
