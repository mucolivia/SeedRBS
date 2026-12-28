"""MCL v3.1 for the paper's three A4 runs, plus the legacy planner.

mine, RefreshMCL and materialize run the training-window workflow. The
compose tool uses the same planner on supplied scores without model I/O.
"""
from collections import Counter, defaultdict
import copy
import hashlib
import json
import math
from pathlib import Path
import shutil

LEGACY = "mcl_legacy_round_20261110"
VERSION = "mcl_v31_dynamic_edges_guard_recovery_boundary_v1"
EDGE_CAP = 21


def identity(row):
    return row.get('replay_id') or Path(row['image']).name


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


def plan(base, rankings, hard, exposures, guard=None, recovery=None, edge_cap=EDGE_CAP):
    if type(edge_cap) is not int or edge_cap < 0:
        raise ValueError('Expected a nonnegative hard-image cap')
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


def _update_guard(domains, metrics, previous, guard, recovery, guard_log, recovery_log):
    per_class = (metrics or {}).get('per_class', {})
    for domain in domains:
        value = per_class.get(domain, {}).get('mAP50-95')
        if value is None:
            continue
        if not 0 <= value <= 1:
            raise ValueError('Feedback must use 0..1 AP')
        prior = previous.get(domain)
        reason = None
        if value < .50:
            reason = 'absolute_low'
        elif prior is not None and prior - value > .20:
            reason = 'drop_gt_0.20'
        if reason:
            if guard.get(domain) != reason:
                guard_log.append({'domain': domain, 'value': value, 'previous': prior, 'reason': reason})
            guard[domain] = reason
            recovery.pop(domain, None)
        elif domain in guard and value >= .70:
            guard_log.append({'domain': domain, 'value': value, 'previous': prior, 'reason': 'released'})
            guard.pop(domain)
            recovery[domain] = 1
            recovery_log.append({'domain': domain, 'value': value, 'windows_at_full_representative': 1})
        previous[domain] = value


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
    _update_guard(quotas, payload.get('metrics'), previous, guard, recovery, [], [])
    action = plan(base, rankings, hard, exposures, guard, recovery)
    recovery = {d: n-1 for d, n in recovery.items() if n > 1}
    return {'algorithm_version': VERSION, 'action': action, 'strict_edge_cap_met': True,
            'mining_executed': False, 'refresh_executed': False,
             'state': {'base_quotas': quotas, 'exposures': [[d, i, n] for (d, i), n in sorted(exposures.items())],
                       'guard': guard, 'recovery': recovery, 'previous': previous}}


def _sha(path):
    digest = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(block)
    return digest.hexdigest()


def _train_pair(row):
    image, label = Path(row['image']), Path(row['label'])
    pairs = {(('images', 'train'), ('labels', 'train')), (('train', 'images'), ('train', 'labels'))}
    if (row.get('split', 'train') != 'train' or (image.parent.parts[-2:], label.parent.parts[-2:]) not in pairs
            or image.stem != label.stem
            or image.parents[2] != label.parents[2]):
        raise ValueError(f'Expected a paired training image and label: {image}, {label}')
    return image, label


def instance_boxes(path):
    """Convert normalized YOLO polygons to the box targets used for mining."""
    rows = []
    for line in Path(path).read_text(encoding='utf-8-sig').splitlines():
        if not line.strip():
            continue
        values = list(map(float, line.split()))
        if (len(values) < 7 or len(values) % 2 != 1 or not values[0].is_integer()
                or values[0] < 0 or not all(math.isfinite(x) for x in values)):
            raise ValueError(f'Invalid polygon: {path}')
        xs, ys = values[1::2], values[2::2]
        rows.append((int(values[0]), [min(xs), min(ys), max(xs), max(ys)]))
    return rows


def mine(parent, rankings, names, output, *, device=None, imgsz=640, conf=.25):
    """Run the parent or EMA detector on ranked old-class training images."""
    output = Path(output)
    if output.exists():
        raise FileExistsError(output)
    items = [(domain, identity(row), *_train_pair(row)) for domain, pool in rankings.items() for row in pool]
    if not items or len({key for _, key, _, _ in items}) != len(items):
        raise ValueError('Expected a nonempty pool of unique training images')
    from ultralytics import YOLO
    model = YOLO(str(parent))
    hard, records = defaultdict(list), []
    for offset in range(0, len(items), 16):
        part = items[offset:offset + 16]
        predictions = model.predict([str(image) for _, _, image, _ in part], imgsz=imgsz, conf=conf,
                                    verbose=False, device=device, batch=8, stream=False)
        for (domain, key, image, label), prediction in zip(part, predictions, strict=True):
            gt = instance_boxes(label)
            if not gt or any(target >= len(names) or names[target] != domain for target, _ in gt):
                raise ValueError(f'Expected training polygons for {domain}: {label}')
            boxes = prediction.boxes
            xyxy, classes, scores = ([], [], []) if boxes is None else (
                boxes.xyxyn.cpu().tolist(), boxes.cls.cpu().tolist(), boxes.conf.cpu().tolist())
            result = instance_difficulty(gt, xyxy, classes, scores, names)
            record = {'domain': domain, 'source_id': key, **result}
            records.append(record)
            if result['eligible']:
                hard[domain].append(record)
    # Inference also runs in the trainer process. Release the temporary detector
    # before that process resumes the student and teacher forward passes.
    del model, predictions, prediction, boxes
    import gc
    import torch
    gc.collect()
    if torch.cuda.is_available():
        torch.cuda.empty_cache()
    payload = {'uses_train_only': True, 'parent': str(parent), 'instance_level_matching': True,
               'boundary_lane_uses_box_overlap_proxy': True, 'validation_labels_used_for_mining': False,
               'records': records, 'hard': dict(hard)}
    output.parent.mkdir(parents=True, exist_ok=True)
    with output.open('x', encoding='utf-8') as stream:
        json.dump(payload, stream, ensure_ascii=False, indent=2)
    return dict(hard)


class RefreshMCL:
    """Wrap a stage's Balance controller. Keep exposure counts across refreshes."""

    def __init__(self, base, rankings, hard, names, mining_dir, *, device=None,
                 edge_cap=EDGE_CAP, imgsz=640, conf=.25):
        self.base, self.rankings, self.hard = base, rankings, hard
        self.names, self.mining_dir, self.device = list(names), Path(mining_dir), device
        self.edge_cap, self.imgsz, self.conf = edge_cap, imgsz, conf
        self.exposures, self.previous, self.guard, self.recovery = {}, {}, {}, {}
        self.refresh_log, self.guard_log, self.recovery_log = [], [], []
        self.pending = None

    def refresh(self, checkpoint, epoch):
        """Queue the current EMA checkpoint for the next window's action."""
        self.pending = Path(checkpoint), int(epoch)

    def action(self, metrics=None):
        if self.pending is not None:
            checkpoint, epoch = self.pending
            digest = _sha(checkpoint)
            target = self.mining_dir / f'refresh_e{epoch:03d}_{digest[:10]}.json'
            self.hard = mine(checkpoint, self.rankings, self.names, target,
                             device=self.device, imgsz=self.imgsz, conf=self.conf)
            self.refresh_log.append({'epoch': epoch, 'checkpoint': str(checkpoint),
                                     'checkpoint_sha256': digest, 'hard_classes': len(self.hard)})
            self.pending = None
        base = self.base.action(metrics)
        _update_guard(self.base.domains, metrics, self.previous, self.guard, self.recovery,
                      self.guard_log, self.recovery_log)
        action = plan(base, self.rankings, self.hard, self.exposures, self.guard, self.recovery, self.edge_cap)
        action.update(refreshes=list(self.refresh_log), guard_log=list(self.guard_log),
                      recovery_log=list(self.recovery_log))
        self.recovery.clear()  # exactly one all-representative window after a release
        return action


def replay_rows(rankings, action):
    """Select actual rows in the paper's order: hard first, then ranked fill."""
    rows, used = [], set()
    for domain, selected in action['edge_selected'].items():
        pool = {identity(row): row for row in rankings[domain]}
        for chosen in selected:
            row = pool[chosen['source_id']]
            rows.append(('edge', domain, row, domain + '->' + chosen['lane']))
            used.add(identity(row))
    if len(rows) != action['edge_realized'] or len(rows) > action.get('edge_budget', EDGE_CAP):
        raise ValueError('Wrong hard-image count')
    for domain, count in action['domain_quotas'].items():
        pool = rankings[domain]
        selected = [row for row in pool if identity(row) not in used][:count]
        floor = action['representative_floor'][domain]
        if len(selected) != count or selected[:floor] != pool[:floor]:
            raise ValueError(f'Missing representative images for {domain}')
        rows.extend(('replay', domain, row, row.get('selection_lane')) for row in selected)
    if (len(rows) != action['replay_total'] or len({identity(row) for _, _, row, _ in rows}) != len(rows)
            or Counter(domain for _, domain, _, _ in rows) != action['base_domain_quotas']):
        raise ValueError('Replay count, old-class quota or unique image constraint violated')
    return rows


def materialize(data, stage, rankings, action, output, coverage_rotation=False):
    """Create a fresh training window. Copies keep dataset caches away from originals."""
    if coverage_rotation:
        raise ValueError('Ordinary replay rotation is disabled in A4')
    current = Path(data) / stage
    from .structure import split_dirs
    current_images, current_labels = split_dirs(current, 'train')
    sources = [('current', stage, {'image': image, 'label': current_labels / (image.stem + '.txt')}, None)
               for image in sorted(current_images.iterdir())
               if image.suffix.lower() in {'.jpg', '.jpeg', '.png', '.webp'}]
    if not sources:
        raise ValueError(f'No current training images for {stage}')
    sources.extend(replay_rows(rankings, action))
    output = Path(output)
    output.mkdir(parents=True, exist_ok=False)
    images, labels = output / 'images/train', output / 'labels/train'
    images.mkdir(parents=True)
    labels.mkdir(parents=True)
    rows = []
    for role, domain, row, lane in sources:
        image, label = _train_pair(row)
        image_sha, label_sha = _sha(image), _sha(label)
        if role != 'current' and (row['image_sha256'] != image_sha or row['label_sha256'] != label_sha):
            raise ValueError(f'Immutable source changed: {image}')
        digest = hashlib.sha1(f'{role}|{domain}|{image.name}'.encode('utf-8')).hexdigest()[:12]
        name = f'{len(rows):05d}_{role[:3]}_{digest}{image.suffix.lower()}'
        shutil.copyfile(image, images / name)
        shutil.copyfile(label, labels / (Path(name).stem + '.txt'))
        rows.append({'filename': name, 'role': role, 'domain': domain, 'source_id': identity(row),
                     'image': str(image), 'label': str(label), 'image_sha256': image_sha,
                     'label_sha256': label_sha, 'selection_lane': lane})
    total = action['replay_total']
    payload = {'action': action, 'rows': rows, 'anchor_current': len(rows) - total, 'anchor_replay': total}
    (output / 'exposure_manifest.json').write_text(
        json.dumps(payload, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    return images, rows
