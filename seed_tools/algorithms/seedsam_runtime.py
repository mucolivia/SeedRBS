"""SeedSAM/F3d inference for the existing training, evaluation and SAM jobs."""
from collections import Counter
import hashlib
import os
from pathlib import Path

import cv2
import numpy as np
import torch
from ultralytics.engine.results import Results
from ultralytics.models.yolo.segment.predict import SegmentationPredictor
from ultralytics.utils import ops

from .seedsam import correct
from .seedsam_config import A4


def sam_weight(path=None):
    if path is not None:
        candidates = [Path(path)]
    else:
        bundled = Path(__file__).resolve().parents[2] / 'workspace'
        roots = [Path(os.environ.get('SEEDS_WORKSPACE_ROOT') or bundled), bundled]
        candidates = [root / rel for root in roots for rel in (
            'data/model/library/seed-rbs-19class-a4/extras/mobile_sam.pt',
            'F系列_边界精修/权重/mobile_sam.pt')]
    for candidate in candidates:
        if candidate.is_file():
            return candidate.resolve()
    raise FileNotFoundError(f'SeedSAM 缺少本地 mobile_sam.pt：{candidates[0]}')


def _sigmoid(values):
    values = values.astype(np.float32)
    positive = values >= 0
    out = np.empty_like(values)
    out[positive] = 1. / (1. + np.exp(-values[positive]))
    exp = np.exp(values[~positive])
    out[~positive] = exp / (1. + exp)
    return out


class _SoftPredictor(SegmentationPredictor):
    """Keep pre-threshold logits locally, without replacing any global Ultralytics ops."""

    def construct_result(self, pred, img, orig_img, img_path, proto):
        h, w = orig_img.shape[:2]
        soft, masks = [], None
        if len(pred):
            pred[:, :4] = ops.scale_boxes(img.shape[2:], pred[:, :4], orig_img.shape)
            c, mh, mw = proto.shape
            logits = (pred[:, 6:] @ proto.float().view(c, -1)).view(-1, mh, mw)
            logits = ops.crop_mask(ops.scale_masks(logits[None], (h, w))[0], pred[:, :4])
            binary = logits > 0.
            keep = binary.sum((-2, -1)) > 0
            for idx in torch.where(keep)[0].tolist():
                x1, y1, x2, y2 = np.ceil(pred[idx, :4].cpu().numpy()).astype(int)
                bounds = (max(0, x1), max(0, y1), min(w, x2), min(h, y2))
                a, b, c, d = bounds
                soft.append((bounds, _sigmoid(logits[idx, b:d, a:c].half().cpu().numpy())))
            pred, masks = pred[keep], binary[keep]
        result = Results(orig_img, path=img_path, names=self.model.names, boxes=pred[:, :6], masks=masks)
        result.soft_fields = soft
        return result


def _box_iou(a, b):
    dx = max(0., min(a[2], b[2]) - max(a[0], b[0]))
    dy = max(0., min(a[3], b[3]) - max(a[1], b[1]))
    inter = dx * dy
    if not inter:
        return 0.
    area = (a[2]-a[0]) * (a[3]-a[1]) + (b[2]-b[0]) * (b[3]-b[1])
    return inter / (area - inter)


def _match(view, cls, box, taken=()):
    scores = [float(_box_iou(candidate, box)) if i not in taken and int(view['cls'][i]) == cls else -1.
              for i, candidate in enumerate(view['boxes'])]
    if not scores or max(scores) < .5:
        return None
    return int(np.argmax(scores))


def _field(bounds, entries, guide):
    x, y, right, bottom = bounds
    values = np.zeros_like(guide)
    weights = np.zeros_like(guide)
    for item in entries:
        if item is None:
            continue
        (a, b, c, d), prob = item
        x1, y1, x2, y2 = max(x, a), max(y, b), min(right, c), min(bottom, d)
        if x2 > x1 and y2 > y1:
            values[y1-y:y2-y, x1-x:x2-x] += .5 * prob[y1-b:y2-b, x1-a:x2-a]
            weights[y1-y:y2-y, x1-x:x2-x] += .5
    np.divide(values, weights, out=values, where=weights > 0)

    def mean(v):
        return cv2.boxFilter(v, -1, (9, 9), normalize=True, borderType=cv2.BORDER_REFLECT)

    mi, mp = mean(guide), mean(values)
    var = mean(guide * guide) - mi * mi
    a = (mean(guide * values) - mi * mp) / (var + 1e-4)
    return mean(a) * guide + mean(mp - a * mi), bool(weights.any())


class SeedSAM:
    def __init__(self, checkpoint, *, device='0', imgsz=A4.base_imgsz, sam=None):
        from ultralytics import YOLO
        self.model = YOLO(str(checkpoint))
        self.device, self.imgsz, self.sam = device, imgsz, sam
        self.names = [self.model.names[i] for i in range(len(self.model.names))]
        if self.model.task != 'segment' or len(set(self.names)) != len(self.names):
            raise ValueError('Expected a YOLO segmentation model with unique class names')

    def _view(self, image, size):
        result = self.model.predict(source=image, imgsz=size, conf=.01, iou=.7, max_det=300,
            retina_masks=True, augment=False, verbose=False, device=self.device, predictor=_SoftPredictor)[0]
        boxes = result.boxes
        if len(result.soft_fields) != len(boxes):
            raise RuntimeError('SeedSAM probability fields and detections are misaligned')
        return dict(boxes=boxes.xyxy.cpu().numpy(), cls=boxes.cls.cpu().numpy().astype(np.int16),
                    conf=boxes.conf.cpu().numpy(), soft=result.soft_fields, masks=result.masks)

    def _roi(self, image, box, label):
        h, w = image.shape[:2]
        x1, y1, x2, y2 = (round(float(v)) for v in box)
        mx, my = .4 * (x2-x1), .4 * (y2-y1)
        x, y = max(0, int(x1-mx)), max(0, int(y1-my))
        right, bottom = min(w, int(x2+mx+.5)), min(h, int(y2+my+.5))
        if right-x < 8 or bottom-y < 8:
            return None
        view = self._view(image[y:bottom, x:right], 384)
        idx = _match(view, label, np.array([x1-x, y1-y, x2-x, y2-y], np.float32))
        if idx is None:
            return None
        (a, b, c, d), prob = view['soft'][idx]
        return (a+x, b+y, c+x, d+y), prob

    @torch.inference_mode()
    def predict(self, image):
        shape = h, w = image.shape[:2]
        view = self._view(image, self.imgsz)
        keep = np.flatnonzero(view['conf'] >= .25)
        raw = {key: view[key][keep].copy() for key in ('boxes', 'cls', 'conf')}
        raw['masks'] = [view['masks'].data[i].cpu().numpy().astype(bool) for i in keep]
        stats = dict(instances=len(keep), sam_calls=0, roi_matches=0, fallbacks=0, reasons={})
        if self.sam is None or not len(keep):
            return raw, raw['masks'], stats
        taken, full = set(), [None] * len(keep)
        for i in np.argsort(-raw['conf'], kind='stable'):
            slot = _match(view, raw['cls'][i], raw['boxes'][i], taken)
            if slot is not None:
                taken.add(slot)
                full[i] = view['soft'][slot]
        crops = [self._roi(image, box, label) for box, label in zip(raw['boxes'], raw['cls'])]
        stats['roi_matches'] = sum(item is not None for item in crops)
        result = self.sam.predict(source=image, bboxes=raw['boxes'].tolist(), retina_masks=True,
                                  verbose=False, device=self.device, imgsz=1024)[0]
        stats['sam_calls'] = 1
        masks = [] if result.masks is None else result.masks.data.cpu().numpy()
        gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY).astype(np.float32) / 255.
        refined, reasons = [], Counter()
        for i, native in enumerate(raw['masks']):
            a, b, c, d = np.ceil(raw['boxes'][i]).astype(int)
            pad = A4.region_margin_px
            bounds = max(0, a-pad), max(0, b-pad), min(w, c+pad), min(h, d+pad)
            x, y, right, bottom = bounds
            region = np.s_[y:bottom, x:right]
            field, valid = _field(bounds, (full[i], crops[i]), gray[region])
            sam_region, safe = None, False
            if i < len(masks):
                mask = masks[i] > .5
                if mask.shape != shape:
                    mask = cv2.resize(mask.astype(np.uint8), (w, h), interpolation=cv2.INTER_NEAREST) > 0
                sam_region = mask[region]
                safe = bool(sam_region.any() and (mask & native).sum() / max(1, (mask | native).sum()) >= A4.sam_fallback_iou)
            value, reason = correct(sam_region, field, native[region], valid, safe, self.names[raw['cls'][i]])
            canvas = np.zeros(shape, dtype=bool)
            canvas[region] = value
            refined.append(canvas)
            reasons[reason] += 1
            stats['fallbacks'] += int(not safe)
        stats['reasons'] = dict(reasons)
        return raw, refined, stats


def mask_ious(masks, truth):
    """Exact raster IoU. Restrict intersections to the common foreground bounds."""
    def bounds(mask):
        yy = np.flatnonzero(mask.any(axis=1))
        xx = np.flatnonzero(mask.any(axis=0))
        return (xx[0], yy[0], xx[-1]+1, yy[-1]+1, int(mask.sum())) if len(xx) else (0, 0, 0, 0, 0)
    out = np.zeros((len(masks), len(truth)), np.float64)
    targets = [bounds(m) for m in truth]
    for i, mask in enumerate(masks):
        x, y, r, b, area = bounds(mask)
        for j, (u, v, a, d, count) in enumerate(targets):
            x0, x1, y0, y1 = max(x, u), min(r, a), max(y, v), min(b, d)
            if x1 > x0 and y1 > y0:
                overlap = int((mask[y0:y1, x0:x1] & truth[j][y0:y1, x0:x1]).sum())
                out[i, j] = overlap / (area + count - overlap)
    return out


def _scores(records, names, arm):
    thresholds = np.round(np.arange(.5, 1., .05), 2)
    per_class = {}
    for label, name in enumerate(names):
        count = sum(int((r['gt'] == label).sum()) for r in records)
        if not count:
            continue
        detections = []
        for row in records:
            eligible = np.tile(row['gt'] == label, (len(thresholds), 1))
            for i in np.argsort(-row['conf'], kind='stable'):
                if row['cls'][i] != label:
                    continue
                hits = np.zeros(len(thresholds), bool)
                for k, threshold in enumerate(thresholds):
                    iou = row[arm][i]
                    options = np.flatnonzero(eligible[k] & (iou >= threshold))
                    if len(options):
                        eligible[k, options[np.argmax(iou[options])]] = False
                        hits[k] = True
                detections.append((float(row['conf'][i]), hits))
        detections.sort(key=lambda pair: -pair[0])
        aps = np.zeros(len(thresholds))
        if detections:
            tp = np.cumsum([p[1] for p in detections], axis=0)
            for k in range(len(thresholds)):
                recall = np.r_[0., tp[:, k] / count, 1.]
                precision = np.r_[0., tp[:, k] / np.arange(1, len(tp)+1), 0.]
                precision = np.maximum.accumulate(precision[::-1])[::-1]
                aps[k] = precision[np.searchsorted(recall, np.linspace(0, 1, 101))].mean()
        per_class[name] = {'mAP50-95': round(float(aps.mean()), 5), 'AP95': round(float(aps[-1]), 5),
                           'AP50': round(float(aps[0]), 5), 'AP75': round(float(aps[5]), 5),
                           'AP90': round(float(aps[8]), 5), 'n_gt': count}
    if not per_class:
        raise ValueError('No supported validation classes')
    macro = float(np.mean([r['mAP50-95'] for r in per_class.values()]))
    return {'seen_class_macro_mask_map5095': macro, 'per_class': per_class,
            'seen_class_ids': [names.index(n) for n in per_class], 'seen_classes': list(per_class),
            'gt_support': {name: row['n_gt'] for name, row in per_class.items()}}


def evaluate(checkpoint, pairs, *, sam_path=None, device='0', imgsz=A4.base_imgsz, expected_names=None):
    from .structure import decode, sha
    ledger = []
    sam = None
    if sam_path is not None:
        from ultralytics import SAM
        sam = SAM(str(sam_weight(sam_path)))
    engine = SeedSAM(checkpoint, device=device, imgsz=imgsz, sam=sam)
    if expected_names is not None and list(expected_names) != engine.names:
        raise ValueError('Checkpoint names do not match the validation class order')
    records, reasons, counts = [], Counter(), Counter()
    for image_path, label_path in pairs:
        image = decode(image_path)
        frozen, refined, stats = engine.predict(image)
        # Read labels only after the detector and both refinement views finish.
        height, width = image.shape[:2]
        truth, classes = [], []
        for line in Path(label_path).read_text(encoding='utf-8-sig').splitlines():
            if not line.strip():
                continue
            fields = np.asarray(line.split(), dtype=np.float64)
            if (len(fields) < 7 or len(fields) % 2 == 0 or not np.isfinite(fields).all()
                    or not fields[0].is_integer() or not 0 <= fields[0] < len(engine.names)):
                raise ValueError(f'Invalid segmentation label: {label_path}')
            polygon = np.rint(fields[1:].reshape(-1, 2) * [width, height]).astype(np.int32)
            mask = np.zeros((height, width), np.uint8)
            cv2.fillPoly(mask, [polygon], 1)
            truth.append(mask.astype(bool))
            classes.append(int(fields[0]))
        row = dict(cls=frozen['cls'], conf=frozen['conf'], gt=np.asarray(classes, dtype=int),
                   raw_frozen=mask_ious(frozen['masks'], truth))
        if sam is not None:
            row['f3d_final'] = mask_ious(refined, truth)
        records.append(row)
        reasons.update(stats['reasons'])
        counts.update({k: stats[k] for k in ('sam_calls', 'roi_matches', 'fallbacks', 'instances')})
        digest = hashlib.sha256()
        for key in ('boxes', 'conf', 'cls'):
            digest.update(np.ascontiguousarray(frozen[key]).tobytes())
        ledger.append(dict(image=str(image_path), image_sha256=sha(image_path), label_sha256=sha(label_path),
                           candidate_sha256=digest.hexdigest(), n_gt=len(truth), **stats))
    metrics = {'raw_frozen': _scores(records, engine.names, 'raw_frozen')}
    if sam is not None:
        metrics['f3d_final'] = _scores(records, engine.names, 'f3d_final')
    return dict(status='completed', images=len(records), metrics=metrics, reasons=dict(reasons),
                image_ledger=ledger, **counts)
