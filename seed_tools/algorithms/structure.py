"""Stage-local structural CNN. All class IDs come from the caller's order."""
from collections import Counter
import hashlib
import json
from pathlib import Path

import cv2
import numpy as np
import torch
from torch import nn

SCHEMA = 'h_final_stage_cnn_v1'
TARGETS = ['log1p_instance_count', 'polygon_area_sum', 'small_polygon_fraction']
IMAGE_SUFFIXES = {'.jpg', '.jpeg', '.png', '.webp'}


def sha(path):
    digest = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(block)
    return digest.hexdigest()


def write(path, data):
    with Path(path).open('x', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False, indent=2, allow_nan=False)


def read(path):
    return json.loads(Path(path).read_text(encoding='utf-8-sig'))


def visible(order, stage):
    if (isinstance(order, str) or stage not in order or len(set(order)) != len(order)
            or any(not name or name in ('.', '..') or '/' in name or '\\' in name
                   or Path(name).name != name for name in order)):
        raise ValueError('Provide unique class directory names in global ID order and a valid stage')
    return list(order[:order.index(stage) + 1])


def polygons(label, class_id):
    result = []
    for line in Path(label).read_text(encoding='utf-8-sig').splitlines():
        if not line.strip():
            continue
        values = np.asarray(line.split(), dtype=np.float64)
        if (len(values) < 7 or len(values) % 2 != 1 or values[0] != class_id
                or not np.isfinite(values).all() or np.any((values[1:] < 0) | (values[1:] > 1))):
            raise ValueError(f'Expected normalized YOLO polygons of class {class_id}: {label}')
        result.append(values[1:].reshape(-1, 2))
    if not result:
        raise ValueError(f'No foreground instances: {label}')
    return result


def split_dirs(folder, split):
    """Recognize the two layouts used by the dataset workbench."""
    if (folder / 'images' / split).is_dir():
        return folder / 'images' / split, folder / 'labels' / split
    return folder / split / 'images', folder / split / 'labels'


def stage_inputs(root, stage, order, *, manifest=None):
    """Scan visible train folders only. With a paper manifest, require exact membership and hashes."""
    root = Path(root).resolve()
    routes = visible(order, stage)
    meta = {'data_root': str(root)}
    expected = {}
    if manifest is not None:
        manifest = Path(manifest)
        meta.update(data_manifest=str(manifest), data_manifest_sha256=sha(manifest))
        source = read(manifest)
        if (source['schema'] != 'h_final_data_v1' or source['status'] != 'complete'
                or Path(source['snapshot_root']).resolve() != root
                or source['names'] != {str(i): d for i, d in enumerate(order)}):
            raise ValueError('Dataset root, class order or snapshot status mismatch')
        for row in source['records']:
            if row['split'] == 'train' and row['domain'] in routes:
                if row['id'] in expected:
                    raise ValueError('Duplicate manifest ID')
                expected[row['id']] = row
    records = []
    for idx, domain in enumerate(routes):
        images, labels = split_dirs(root / domain, 'train')
        for folder in (images, labels):
            if not folder.is_dir() or folder.resolve() != folder:
                raise ValueError(f'Missing or redirected train folder: {folder}')
        paths = sorted((p for p in images.iterdir() if p.suffix.lower() in IMAGE_SUFFIXES), key=lambda p: p.name)
        if not paths or len({p.stem for p in paths}) != len(paths):
            raise ValueError(f'No images or ambiguous label pairs: {images}')
        if manifest is not None:
            counts = source.get('expected_counts')
            if ((counts and len(paths) != counts[domain]['train']) or set(images.iterdir()) != set(paths)
                    or set(labels.iterdir()) != {labels / (p.stem + '.txt') for p in paths}):
                raise ValueError(f'Train folder differs from snapshot: {domain}')
        for image in paths:
            label = labels / (image.stem + '.txt')
            if any(p.is_symlink() or not p.is_file() for p in (image, label)):
                raise ValueError(f'Missing or redirected training pair: {image}')
            key = f'{domain}/images/train/{image.name}'
            ih, lh = sha(image), sha(label)
            original = ih
            if manifest is not None:
                row = expected.pop(key, None)
                if (not row or row['filename'] != image.name or row['domain'] != domain
                        or Path(row['snapshot_image']).resolve() != image or Path(row['snapshot_label']).resolve() != label
                        or row['snapshot_image_sha256'] != ih or row['snapshot_label_sha256'] != lh
                        or row['source_label_sha256'] != lh):
                    raise ValueError(f'Unapproved or changed training pair: {image}')
                original = row['source_image_sha256']
                if len(original) != 64 or any(c not in '0123456789abcdef' for c in original):
                    raise ValueError('Invalid source image SHA256')
            areas = [float(abs(x @ np.roll(y, -1) - y @ np.roll(x, -1)) / 2)
                     for x, y in (poly.T for poly in polygons(label, idx))]
            records.append(dict(id=key, route=domain, class_name=domain, split='train', image=str(image),
                                label=str(label), source_image_id=image.name, image_sha256=ih, label_sha256=lh,
                                source_image_sha256=original, snapshot_image_sha256=ih,
                                source_label_sha256=lh, snapshot_label_sha256=lh,
                                targets=[float(np.log1p(len(areas))), sum(areas),
                                         sum(a < .01 for a in areas) / len(areas)]))
    if expected or (manifest is not None and sha(manifest) != meta['data_manifest_sha256']):
        raise ValueError('Incomplete or changed dataset manifest')
    meta['train_counts'] = dict(Counter(row['route'] for row in records))
    return records, meta


def split_groups(rows, seed, inherited):
    """Keep connected source/snapshot hash groups together, pin inherited training groups."""
    parent = {}

    def find(x):
        parent.setdefault(x, x)
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    for r in rows:
        a, b = find(r['source_image_sha256']), find(r['image_sha256'])
        parent[max(a, b)] = min(a, b)
    groups = [find(r['image_sha256']) for r in rows]
    pinned = {find(x) for x in inherited}
    ranks = {g: int(hashlib.sha256(f'{seed}:{g}'.encode()).hexdigest(), 16) for g in set(groups)}
    unpinned = sorted(set(groups) - pinned, key=lambda g: (ranks[g], g))
    val = {g for g in unpinned if ranks[g] >= 4 * 2**256 // 5}
    if not val and unpinned and len(ranks) > 1:
        val.add(unpinned[-1])
    if len(val) == len(ranks):
        val.remove(unpinned[0])
    train, valid = [], []
    for i, g in enumerate(groups):
        rows[i]['cnn_internal_split'] = 'validation' if g in val else 'train'
        (valid if g in val else train).append(i)
    return train, valid


class TinyEncoder(nn.Module):
    def __init__(self):
        super().__init__()

        def conv(cin, cout, kernel, stride=1, groups=1):
            return nn.Sequential(nn.Conv2d(cin, cout, kernel, stride, kernel // 2, groups=groups, bias=False),
                                 nn.BatchNorm2d(cout), nn.SiLU())

        layers = [conv(3, 16, 3, 2)]
        for cin, cout in ((16, 32), (32, 64), (64, 96)):
            layers.extend((conv(cin, cin, 3, 2, cin), conv(cin, cout, 1)))
        self.features = nn.Sequential(*layers)
        self.pool = nn.AdaptiveAvgPool2d(1)
        self.embedding = nn.Linear(96, 16)

    def forward(self, images):
        return self.embedding(self.pool(self.features(images)).flatten(1))


class HStructuralNet(nn.Module):
    def __init__(self):
        super().__init__()
        self.encoder = TinyEncoder()
        self.head = nn.Sequential(nn.Linear(16, 32), nn.SiLU(), nn.Linear(32, 3))
        self.logvar = nn.Sequential(nn.Linear(16, 32), nn.SiLU(), nn.Linear(32, 3))

    def forward(self, images):
        embedding = self.encoder(images)
        return embedding, self.head(embedding), self.logvar(embedding).clamp(-5., 3.)


def decode(path, mode=cv2.IMREAD_COLOR):
    image = cv2.imdecode(np.fromfile(str(path), dtype=np.uint8), mode)
    if image is None:
        raise ValueError(f'Cannot decode training image: {path}')
    return image


def image_tensor(raw):
    h, w = raw.shape[:2]
    scale = 96 / max(h, w)
    nh, nw = max(1, round(h * scale)), max(1, round(w * scale))
    canvas = np.full((96, 96, 3), 114, dtype=np.uint8)
    y, x = (96 - nh) // 2, (96 - nw) // 2
    canvas[y:y+nh, x:x+nw] = cv2.resize(raw, (nw, nh), interpolation=cv2.INTER_AREA)
    rgb = cv2.cvtColor(canvas, cv2.COLOR_BGR2RGB).astype(np.float32) / 255
    return torch.from_numpy(rgb.transpose(2, 0, 1).copy())


def load_run(directory, records, routes, *, seed=None):
    """Match by content and relative ID, so a run can be moved to another drive."""
    directory = Path(directory)
    report = read(directory / 'report.json')
    path = directory / 'input_manifest.json'
    inputs = read(path)
    model = torch.load(directory / 'model.pt', map_location='cpu', weights_only=True)
    prior = report['visible_routes']
    if (not prior or prior != routes[:len(prior)] or (seed is not None and
            (prior != routes or report['seed'] != seed)) or report['status'] != 'completed'
            or report['model_sha256'] != sha(directory / 'model.pt')
            or not (report['input_manifest_sha256'] == model['input_manifest_sha256'] == sha(path))):
        raise ValueError('CNN run does not match the stage, seed, manifest or model hash')
    for obj in (report, inputs, model):
        if (obj.get('schema') != SCHEMA or obj.get('visible_routes') != prior or obj.get('stage') != prior[-1]
                or not obj.get('uses_train_only') or obj.get('segmentation_validation_read') is not False
                or obj.get('locked_test_read') is not False or obj.get('future_class_inputs_read') is not False
                or not obj.get('cross_split_conflicts_excluded')
                or obj.get('cross_split_conflicts_excluded_scope') != 'cnn_internal_train_validation'):
            raise ValueError('Invalid CNN training provenance')
    current = {r['id']: r for r in records if r['route'] in prior}
    trained = set()
    for row in inputs['records']:
        now = current.pop(row['id'], None)
        if (not now or row['split'] != 'train' or row['cnn_internal_split'] not in ('train', 'validation')
                or any(row[k] != now[k] for k in ('route', 'source_image_sha256', 'snapshot_image_sha256',
                                                 'source_label_sha256', 'snapshot_label_sha256'))):
            raise ValueError('CNN input outside the visible training snapshot')
        if row['cnn_internal_split'] == 'train':
            trained.update((row['source_image_sha256'], row['snapshot_image_sha256']))
    if current or not trained:
        raise ValueError('CNN training coverage mismatch')
    return model, trained


def train_stage_cnn(data_root, stage, output, *, order, seed=202608281, epochs=20,
                    device='cpu', previous_cnn_run=None, manifest=None):
    routes = visible(order, stage)
    output = Path(output).resolve()
    if output.exists() or output.is_relative_to(Path(data_root).resolve()):
        raise ValueError('Use a new CNN output directory outside the training data')
    if type(epochs) != int or epochs < 1 or type(seed) != int or not 0 <= seed < 2**32:
        raise ValueError('Expected positive epochs and uint32 seed')
    records, source = stage_inputs(data_root, stage, order, manifest=manifest)
    previous, inherited = None, set()
    if previous_cnn_run is not None:
        previous, inherited = load_run(previous_cnn_run, records, routes)
    train, val = split_groups(records, seed, inherited)
    targets = np.asarray([r['targets'] for r in records], dtype=np.float32)
    mean, scale = targets[train].mean(0), targets[train].std(0)
    scale[scale < 1e-8] = 1.
    images = torch.stack([image_tensor(decode(r['image'])) for r in records])
    y = torch.from_numpy(targets).to(device)
    mu, sigma = torch.from_numpy(mean).to(device), torch.from_numpy(scale).to(device)
    y = (y - mu) / sigma
    with torch.random.fork_rng(devices=[]):
        torch.random.default_generator.manual_seed(seed)
        model = HStructuralNet()
    if previous is not None:
        model.load_state_dict(previous['state_dict'])
    model.to(device)
    optimizer = torch.optim.Adam(model.parameters(), lr=.001, weight_decay=.0001)
    best, best_epoch, history = float('inf'), 0, []
    for epoch in range(1, epochs + 1):
        indices = np.random.default_rng(seed + epoch).permutation(train).tolist()
        batches = [indices[i:i+32] for i in range(0, len(indices), 32)]
        if len(batches) > 1 and len(batches[-1]) == 1:
            batches[-2].extend(batches.pop())
        model.train()
        if len(indices) == 1:
            for layer in model.modules():
                if isinstance(layer, nn.BatchNorm2d):
                    layer.eval()
        for ids in batches:
            optimizer.zero_grad(set_to_none=True)
            _, pred, logvar = model(images[ids].to(device))
            loss = (.5 * (torch.exp(-logvar) * (pred - y[ids]).square() + logvar)).mean()
            loss = loss + .0001 * model.encoder.embedding.weight.square().mean()
            if not torch.isfinite(loss):
                raise FloatingPointError('Nonfinite CNN loss')
            loss.backward()
            nn.utils.clip_grad_norm_(model.parameters(), 5.)
            optimizer.step()
        model.eval()
        feedback = val or train
        error = 0.
        with torch.inference_mode():
            for i in range(0, len(feedback), 32):
                ids = feedback[i:i+32]
                error += float((model(images[ids].to(device))[1] - y[ids]).abs().sum())
        score = error / (3 * len(feedback))
        if not np.isfinite(score):
            raise FloatingPointError('Nonfinite CNN feedback')
        history.append(score)
        if score < best:
            best, best_epoch = score, epoch
            state = {k: v.detach().cpu().clone() for k, v in model.state_dict().items()}
        if val and epoch - best_epoch >= 8:
            break
    model.load_state_dict(state)
    with torch.inference_mode():
        predictions = torch.cat([(model(b.to(device))[1] * sigma + mu).cpu() for b in images.split(32)]).numpy()
    contexts = {}
    for name in routes:
        values = predictions[[i for i, r in enumerate(records) if r['route'] == name]]
        contexts[name] = {'prediction': values.mean(0).tolist(), 'prediction_units': TARGETS, 'count': len(values)}
    for row in records:
        if any(sha(row[k]) != row[k + '_sha256'] for k in ('image', 'label')):
            raise ValueError('Training input changed during CNN fitting')
    output.mkdir(parents=True, exist_ok=False)
    common = dict(schema=SCHEMA, stage=stage, visible_routes=routes, uses_train_only=True,
                  segmentation_validation_read=False, locked_test_read=False, future_class_inputs_read=False,
                  cross_split_conflicts_excluded=True, cross_split_conflicts_excluded_scope='cnn_internal_train_validation')
    write(output / 'input_manifest.json', {**common, **source, 'records': records})
    write(output / 'route_contexts.json', contexts)
    common['input_manifest_sha256'] = sha(output / 'input_manifest.json')
    torch.save(dict(**common, state_dict=state, target_names=TARGETS, target_mean=mean.tolist(),
                    target_scale=scale.tolist()), output / 'model.pt')
    write(output / 'report.json', dict(**common, seed=seed, status='completed', best_epoch=best_epoch,
          model_sha256=sha(output / 'model.pt'), epochs_run=len(history), standardized_mae=history,
          feedback_split='internal_validation' if val else 'internal_train', train_records=len(train),
          val_records=len(val), previous_cnn=str(previous_cnn_run) if previous is not None else None))
    return output
