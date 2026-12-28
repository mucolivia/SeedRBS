"""Instance-region prototype distillation for a frozen parent and a YOLO segmenter."""
from collections import defaultdict
import math

import torch
import torch.nn.functional as F


def expand_overlap_masks(masks, batch_idx):
    """Ultralytics numbers the instances in each image from 1, in the batch's label order."""
    if masks.ndim == 4 and masks.shape[1] == 1:
        masks = masks[:, 0]
    indices = batch_idx.reshape(-1).long().to(masks.device)
    if masks.ndim != 3 or (len(indices) and (indices.min() < 0 or indices.max() >= len(masks))):
        raise ValueError('Expected one overlap map per image and valid batch indices')
    local = torch.empty_like(indices)
    for image in indices.unique():
        positions = torch.nonzero(indices == image, as_tuple=True)[0]
        local[positions] = torch.arange(1, len(positions) + 1, device=masks.device)
    return masks[indices] == local[:, None, None]


class ProtoCapture:
    def __init__(self):
        self.tensor = self.handle = None

    def _hook(self, module, inputs, output):
        self.tensor = output

    def attach(self, model):
        self.detach()
        head = model.model[-1]
        if not hasattr(head, 'proto'):
            raise ValueError('IRPD requires a segmentation head with a proto branch')
        self.handle = head.proto.register_forward_hook(self._hook)

    def detach(self):
        if self.handle is not None:
            self.handle.remove()
        self.handle = self.tensor = None


def masked_channel_spatial_kl(student_roi, teacher_roi, roi_mask, *, temperature=1., eps=1e-6):
    valid = roi_mask.reshape(-1).bool()
    if not valid.any():
        return student_roi.new_zeros(())
    s = torch.nan_to_num(student_roi[:, valid], nan=0., posinf=0., neginf=0.)
    t = torch.nan_to_num(teacher_roi.detach()[:, valid], nan=0., posinf=0., neginf=0.)
    kl = F.kl_div(F.log_softmax(s / temperature, dim=-1), F.softmax(t / temperature, dim=-1),
                  reduction='none').mean(dim=-1)
    energy = t.abs().sum(dim=-1)
    return (torch.nan_to_num(kl, nan=0., posinf=0., neginf=0.) * (energy / (energy.sum() + eps))).sum()


def instance_region_proto_kl(student_proto, teacher_proto, masks, batch_idx, cls, *, old_classes,
                             lambda_per_class=None, temperature=1., max_instances_per_image=8,
                             min_region_pixels=4, roi_margin=1, force_fp32=True):
    """Average instances within each class, then divide by ALL old classes, even absent ones."""
    old = [int(c) for c in old_classes]
    weights = {int(k): float(v) for k, v in (lambda_per_class or {}).items()}
    if (len(set(old)) != len(old) or any(c < 0 for c in old) or temperature <= 0
            or max_instances_per_image < 1 or min_region_pixels < 1 or roi_margin < 0
            or any(not math.isfinite(v) or v < 0 for v in weights.values())):
        raise ValueError('Invalid IRPD classes or coefficients')
    total = student_proto.new_zeros(())
    diag = dict(instances=0, used=0, skipped_new_class=0, skipped_empty_mask=0,
                skipped_small_region=0, skipped_image_cap=0, classes_present=[],
                classes_in_objective=[], per_class_count={}, per_class_raw_kl={},
                per_class_lambda={}, per_class_weighted_kl={}, total=0., max_instance_kl=0., old_classes=old)
    if masks is None or batch_idx is None or cls is None:
        return total, diag
    if student_proto.ndim != 4 or student_proto.shape != teacher_proto.shape:
        raise ValueError(f'proto shape mismatch: {student_proto.shape} vs {teacher_proto.shape}')
    if masks.ndim == 4 and masks.shape[1] == 1:
        masks = masks[:, 0]
    if masks.ndim != 3 or not (len(masks) == cls.numel() == batch_idx.numel()):
        raise ValueError('IRPD requires one binary mask, class and batch index per instance')
    diag['instances'] = len(masks)
    batch_size, channels, height, width = student_proto.shape
    items, counts = defaultdict(list), defaultdict(int)
    indices = batch_idx.detach().reshape(-1).long().tolist()
    classes = cls.detach().reshape(-1).long().tolist()
    from contextlib import nullcontext
    with torch.autocast('cuda', enabled=False) if force_fp32 and student_proto.is_cuda else nullcontext():
        student, teacher = student_proto.float(), teacher_proto.detach().float()
        masks = masks.to(student.device).float() > .5
        for index, (image, label) in enumerate(zip(indices, classes)):
            if not 0 <= image < batch_size:
                raise ValueError('Instance batch index outside the prototype batch')
            if label not in old:
                diag['skipped_new_class'] += 1
                continue
            if counts[image] >= max_instances_per_image:
                diag['skipped_image_cap'] += 1
                continue
            mask = F.interpolate(masks[index].float()[None, None], (height, width), mode='nearest')[0, 0] > .5
            area = int(mask.sum())
            if area < min_region_pixels:
                diag['skipped_small_region' if area else 'skipped_empty_mask'] += 1
                continue
            y, x = mask.nonzero(as_tuple=True)
            ys = slice(max(0, int(y.min()) - roi_margin), min(height, int(y.max()) + roi_margin + 1))
            xs = slice(max(0, int(x.min()) - roi_margin), min(width, int(x.max()) + roi_margin + 1))
            value = masked_channel_spatial_kl(student[image, :, ys, xs].reshape(channels, -1),
                teacher[image, :, ys, xs].reshape(channels, -1), mask[ys, xs], temperature=temperature)
            items[label].append(value)
            counts[image] += 1
            diag['used'] += 1
            diag['max_instance_kl'] = max(diag['max_instance_kl'], float(value.detach()))
        diag['classes_present'] = sorted(items)
        diag['classes_in_objective'] = [c for c in old if c in items]
        if not items:
            return total, diag
        for label in diag['classes_in_objective']:
            raw = torch.stack(items[label]).mean()
            lam = weights.get(label, 0.)
            weighted = lam * raw
            key = str(label)
            diag['per_class_count'][key] = len(items[label])
            diag['per_class_lambda'][key] = lam
            diag['per_class_raw_kl'][key] = float(raw.detach())
            diag['per_class_weighted_kl'][key] = float(weighted.detach())
            total = total + weighted
        total = total / len(old)
        diag.update(normaliser=len(old), total=float(total.detach()))
    return total, diag


class DistilledCriterion:
    """Wrap a segmentation criterion after EMA initialization, never inside an exported model."""

    def __init__(self, student, teacher, old_classes, action, *, overlap_mask=True, **region_options):
        if student is teacher:
            raise ValueError('Teacher must be a separate frozen parent')
        self.student, self.teacher = student, teacher
        self.old = tuple(int(c) for c in old_classes)
        self.overlap, self.options = overlap_mask, region_options
        self.teacher_calls = self.used = self.batches = 0
        self.kd_sum = 0.
        self.last = {}
        self.set_action(action)
        self.original = getattr(student, 'criterion', None)
        self.base = self.original if self.original is not None else student.init_criterion()
        self.s, self.t = ProtoCapture(), ProtoCapture()
        if teacher is not None:
            teacher.eval().requires_grad_(False)
            try:
                self.t.attach(teacher)
                self.s.attach(student)
            except Exception:
                self.t.detach()
                raise
        student.criterion = self

    def set_action(self, action):
        values = {int(k): float(v) for k, v in action['lambda_by_class'].items()}
        if set(values) != set(self.old) or any(not 0 <= v <= 100 for v in values.values()):
            raise ValueError('Balance must supply one valid lambda for every old class')
        if any(values.values()) and (self.teacher is None or action.get('controller') == 'fixed_no_feedback'):
            raise ValueError('Nonzero IRPD requires an enabled controller and a frozen teacher')
        self.weights = values

    def __call__(self, predictions, batch):
        student_proto, self.s.tensor = self.s.tensor, None
        loss, items = self.base(predictions, batch)
        self.last = {'teacher_skipped': True, 'total': 0., 'used': 0}
        if not torch.is_grad_enabled() or not self.student.training:
            return loss, items
        self.batches += 1
        if not any(self.weights.values()) or not any(self.weights.get(int(c), 0.) for c in batch['cls'].flatten().tolist()):
            return loss, items
        if student_proto is None or batch.get('masks') is None:
            raise RuntimeError('Missing segmentation prototypes or masks for active IRPD')
        with torch.no_grad():
            self.teacher(batch['img'])
        self.teacher_calls += 1
        teacher_proto, self.t.tensor = self.t.tensor, None
        if teacher_proto is None:
            raise RuntimeError('Frozen teacher did not emit mask prototypes')
        masks = expand_overlap_masks(batch['masks'], batch['batch_idx']) if self.overlap else batch['masks']
        kd, self.last = instance_region_proto_kl(student_proto, teacher_proto, masks, batch['batch_idx'],
            batch['cls'], old_classes=self.old, lambda_per_class=self.weights, **self.options)
        if not torch.isfinite(kd):
            raise FloatingPointError('Nonfinite IRPD loss')
        self.used += self.last['used']
        self.kd_sum += self.last['total']
        # The Ultralytics trainer sums this vector. Add KD once, not once per component.
        delta = torch.cat((kd.reshape(1).to(loss.dtype), loss.new_zeros(loss.numel() - 1)))
        return loss + delta.reshape_as(loss), items

    def close(self):
        self.s.detach()
        self.t.detach()
        if self.student.criterion is self:
            self.student.criterion = self.original
