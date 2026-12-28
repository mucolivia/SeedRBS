"""F3d pixel decisions shared by the cached tool and full inference. No GT inputs."""
import cv2
import numpy as np

from .seedsam_config import A4

VERSION = "f3d_semantic_hg_band1_20261110"


def band_masks(mask, radius):
    kernel = np.ones((2 * radius + 1, 2 * radius + 1), np.uint8)
    src = mask.astype(np.uint8)
    outer = (cv2.dilate(src, kernel) > 0) & ~mask
    inner = mask & ~(cv2.erode(src, kernel) > 0)
    return outer, inner


def conservative_mask(sam, field, *, t_add=None, t_keep=None, band=0,
                      agree=None, reject_ratio=None, bands=None):
    if sam is None or not np.any(sam):
        return None, 'sam_empty'
    sam = np.asarray(sam, bool)
    if t_add is None and t_keep is None:
        return sam, 'no_correction'
    field = np.asarray(field, np.float32)
    add = ~sam & (field > t_add) if t_add is not None else np.zeros_like(sam)
    remove = sam & (field <= t_keep) if t_keep is not None else np.zeros_like(sam)
    if band:
        outer, inner = bands[band] if bands and band in bands else band_masks(sam, band)
        add &= outer
        remove &= inner
    if agree is not None:
        base, base_cov, roi, roi_cov = agree
        coverage = base_cov & roi_cov
        if t_add is not None:
            add &= coverage & (base > .5) & (roi > .5)
        if t_keep is not None:
            remove &= coverage & (base <= .5) & (roi <= .5)
    modified = add | remove
    if not modified.any():
        return sam, 'no_edit'
    if reject_ratio is not None and float(modified.sum()) / max(int(sam.sum()), 1) > reject_ratio:
        return sam, 'rejected_ratio'
    return (sam & ~remove) | add, 'ok'


def correct(sam, field, frozen, soft_valid, safe_ok, name):
    if not safe_ok:
        return (field > A4.soft_threshold if soft_valid else frozen), 'soft_or_frozen_fallback'
    if name == 'HG':
        return sam, 'hg_sam_only'
    return conservative_mask(sam, field, t_keep=A4.t_keep, t_add=A4.t_add,
                             band=A4.band_px, reject_ratio=A4.max_modify_ratio)


def refine(payload):
    names = payload['names']
    if not names or len(set(names)) != len(names) or not all(isinstance(n, str) and n.strip() for n in names):
        raise ValueError('Unique, nonempty class names required')
    candidates = payload['candidates']
    output = []
    for candidate in candidates:
        if set(candidate) - {'id','class_id','box','confidence','sam','field','frozen','soft_valid','safe_ok'}:
            raise ValueError('Unknown candidate fields; GT is not accepted')
        cls = candidate['class_id']
        if type(cls) is not int or not 0 <= cls < len(names):
            raise ValueError('Unknown class ID')
        sam, frozen = np.asarray(candidate['sam'], bool), np.asarray(candidate['frozen'], bool)
        field = np.asarray(candidate['field'], np.float32)
        if sam.ndim != 2 or not sam.size or field.shape != sam.shape or frozen.shape != sam.shape:
            raise ValueError('Aligned nonempty 2D crops required')
        if sam.size > 4_000_000 or not np.isfinite(field).all() or np.any((field < 0) | (field > 1)):
            raise ValueError('Invalid soft field or oversized crop')
        if len(candidate['box']) != 4 or not 0 <= candidate['confidence'] <= 1:
            raise ValueError('Invalid frozen candidate')
        if candidate['safe_ok'] and not sam.any():
            raise ValueError('safe_ok cannot be true for an empty SAM mask')
        value, reason = correct(sam, field, frozen, candidate['soft_valid'], candidate['safe_ok'], names[cls])
        output.append({k: candidate[k] for k in ('id','class_id','box','confidence')}
                      | {'mask': value.astype(int).tolist(), 'reason': reason, 'band': A4.band_px})
    return {'algorithm_version': VERSION, 'mode': 'cached_decision', 'candidates': output,
            'candidate_count': len(output), 'gt_used': False, 'sam_inference_executed': False,
            'candidate_attributes_unchanged': True}
