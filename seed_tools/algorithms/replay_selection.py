"""Extract B7 foreground and structural features for the caller's current stage."""
from collections import Counter
import math
from pathlib import Path

import cv2
import numpy as np
import torch

from . import selection, structure


def p4_feature(model, raw, polygons, device, imgsz=640):
    """Pool the second feature entering a YOLO segmentation head over the union of polygons."""
    captured = []

    def capture(module, inputs):
        levels = inputs[0]
        if not isinstance(levels, (list, tuple)) or len(levels) < 2 or levels[1].ndim != 4:
            raise ValueError('Expected a multi-scale YOLO head with P4 at input index 1')
        captured.append(levels[1])

    handle = model.model.model[-1].register_forward_pre_hook(capture)
    try:
        model.predict(source=raw, imgsz=imgsz, device=device, verbose=False)
    finally:
        handle.remove()
    if not captured or captured[-1].shape[0] != 1:
        raise ValueError('Could not capture single-image P4 features')
    feature = captured[-1]
    height, width = raw.shape[:2]
    mask = np.zeros((height, width), dtype=np.uint8)
    for poly in polygons:
        points = np.rint(poly.astype(np.float32) * np.array([width, height], np.float32))
        cv2.fillPoly(mask, [points.astype(np.int32)], 1)
    foreground = torch.nn.functional.interpolate(torch.from_numpy(mask).float()[None, None],
                                                size=feature.shape[-2:], mode='nearest')
    pooled = (feature * foreground.to(feature.device)).sum((2, 3)) / foreground.sum().clamp_min(1.)
    return torch.nn.functional.normalize(pooled, dim=1).cpu().numpy()[0]


def poincare_features(embeddings):
    vectors = torch.as_tensor(embeddings, dtype=torch.float64, device='cpu')
    median = float(vectors.norm(dim=-1).median())
    if median < 1e-12 or not torch.isfinite(vectors).all():
        raise ValueError('Degenerate CNN embeddings')
    tangent = vectors * (.5 / median)
    z = torch.linalg.vector_norm(tangent, dim=-1, keepdim=True)
    points = tangent * torch.where(z < 1e-6, 1 - z.square()/3, torch.tanh(z) / z.clamp_min(1e-15))
    points *= torch.clamp((1 - 1e-5) / points.norm(dim=-1, keepdim=True).clamp_min(1e-15), max=1.)
    return points.numpy(), {'curvature_c': 1., 'tangent_scale': .5 / median, 'equal_radius_normalization': False}


def quality_terms(image, polygons):
    """D3 terms before per-class min/max scaling. Class frequency is constant within a pool."""
    gray = structure.decode(image, cv2.IMREAD_GRAYSCALE)
    h, w = gray.shape
    small = cv2.resize(gray, (128, 128), interpolation=cv2.INTER_AREA)
    gx, gy = (cv2.Sobel(small, cv2.CV_32F, i, 1-i, ksize=3) for i in (1, 0))
    mag = np.sqrt(gx * gx + gy * gy)
    hist = np.histogram(mag, bins=16, range=(0., float(mag.max()) + 1e-6))[0]
    prob = hist[hist > 0] / hist.sum()
    entropy = float(-(prob * np.log(prob)).sum() / math.log(16.))
    terms = []
    for polygon in polygons:
        pts = (polygon * [w, h]).astype(np.float32)
        area = cv2.contourArea(pts)
        if area <= 1:
            terms.append((0., 1., 0.))
        else:
            perimeter = cv2.arcLength(pts, True)
            hull = cv2.contourArea(cv2.convexHull(pts))
            terms.append((perimeter * perimeter / area, 1. - area / hull if hull > 0 else 1., area / (w * h)))
    compact, shape, area = zip(*terms)
    return entropy, np.mean(compact), np.mean(shape), -min(area)


def quality_scores(terms):
    values = np.asarray(terms, dtype=np.float64)
    spread = np.ptp(values, axis=0)
    scaled = (values - values.min(axis=0)) / np.where(spread > 0, spread, 1.)
    return (.20 * scaled).sum(axis=1).tolist()


def select(data, cnn_run, checkpoint, target, output, *, order, seed=202608281, cnn_weight=.5,
           diversity=.25, device='cpu', quality_fraction=.25, manifest=None, imgsz=640):
    """Rank every old class against a new query class. This function never optimizes YOLO."""
    output, checkpoint = Path(output), Path(checkpoint).resolve()
    if output.exists() or output.resolve().is_relative_to(Path(data).resolve()):
        raise ValueError('Use a fresh selection output directory outside the training data')
    routes = structure.visible(order, target)
    if len(routes) < 2 or not checkpoint.is_file():
        raise ValueError('An incremental stage and a local parent checkpoint are required')
    records, meta = structure.stage_inputs(data, target, order, manifest=manifest)
    payload, _ = structure.load_run(cnn_run, records, routes, seed=seed)
    device = f'cuda:{device}' if str(device).isdigit() else str(device)
    from ultralytics import YOLO
    parent_sha = structure.sha(checkpoint)
    detector = YOLO(str(checkpoint))
    if detector.task != 'segment' or any(detector.names.get(i) != d for i, d in enumerate(routes[:-1])):
        raise ValueError('Parent must be a YOLO segmentation model with matching old-class IDs and names')
    detector.model.to(device).eval()
    with torch.random.fork_rng(devices=[]):
        cnn = structure.HStructuralNet()
    cnn.load_state_dict(payload['state_dict'])
    cnn.to(device).eval()
    counts = Counter(row['source_image_id'] for row in records)
    p4, encodings, batch = [], [], []
    quality = {d: [] for d in routes[:-1]}
    with torch.inference_mode():
        for i, row in enumerate(records):
            domain, image = row['route'], row['image']
            if counts[row['source_image_id']] > 1:
                row['replay_id'] = row['id']
            polygons = structure.polygons(row['label'], routes.index(domain))
            raw = structure.decode(image)
            batch.append(structure.image_tensor(raw))
            p4.append(p4_feature(detector, raw, polygons, device, imgsz))
            if domain != target:
                quality[domain].append((row, quality_terms(image, polygons)))
            if len(batch) == 32 or i + 1 == len(records):
                encodings.append(cnn.encoder(torch.stack(batch).to(device)).cpu())
                batch.clear()
    for items in quality.values():
        rows, terms = zip(*items)
        for row, score in zip(rows, quality_scores(terms)):
            row['d3_quality_score'] = score
    embeddings = torch.cat(encodings).double()
    points, geometry = poincare_features(embeddings)
    result = selection.select(dict(records=records, p4=p4, poincare=points, target=target,
                                   old_classes=routes[:-1], cnn_weight=cnn_weight, diversity=diversity,
                                   quality_fraction=quality_fraction))
    if parent_sha != structure.sha(checkpoint):
        raise ValueError('Parent changed during extraction')
    output.mkdir(parents=True, exist_ok=False)
    np.savez_compressed(output / 'joint_features.npz', p4=np.asarray(p4), cnn=embeddings.numpy(),
                        poincare=points, image_sha256=np.asarray([r['image_sha256'] for r in records]))
    path = output / 'pir_whole_selection_manifest.json'
    structure.write(path, dict(version='pir_whole_selection_v1', algorithm=selection.VERSION,
        current_domain=target, replay_domains=routes[:-1], seed=seed, data_root=meta['data_root'],
        checkpoint=str(checkpoint), checkpoint_sha256=parent_sha, uses_train_only=True,
        cnn_checkpoint=str(Path(cnn_run).resolve() / 'model.pt'), cnn_sha256=structure.sha(Path(cnn_run) / 'model.pt'),
        selected=result['selected'], geometry=geometry, cnn_weight=cnn_weight, diversity_weight=diversity,
        d3_quality_fraction=quality_fraction, imgsz=imgsz, feature_extraction_executed=True))
    return path
