"""Compare native and SeedSAM masks using the shared training evaluator."""
import argparse
import json
import os
from pathlib import Path
import sys

PROJECT = Path(__file__).resolve().parents[1]
if str(PROJECT) not in sys.path:
    sys.path.insert(0, str(PROJECT))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--checkpoint', type=Path, required=True)
    parser.add_argument('--dataset', type=Path, required=True)
    parser.add_argument('--split', default='val')
    parser.add_argument('--mode', choices=['native', 'f3d', 'both'], default='both')
    parser.add_argument('--sam-weight', type=Path)
    parser.add_argument('--limit', type=int, default=0)
    parser.add_argument('--out', type=Path, default=PROJECT / 'output/seedsam-eval')
    args = parser.parse_args()
    os.environ['YOLO_AUTOINSTALL'] = 'false'
    import torch
    from seed_tools.algorithms import seedsam_runtime as runtime, structure
    from seed_tools.algorithms.seedsam_config import A4, A4_SHA256
    if not args.checkpoint.is_file() or args.limit < 0:
        parser.error('Expected a local checkpoint and limit >= 0')
    pairs = []
    for crop in sorted(args.dataset.iterdir()):
        images, labels = structure.split_dirs(crop, args.split)
        if images.is_dir():
            pairs.extend((p, labels / (p.stem + '.txt')) for p in sorted(images.iterdir())
                         if p.suffix.lower() in structure.IMAGE_SUFFIXES)
    pairs.sort(key=lambda pair: pair[0].name)
    excluded = []
    if args.split == 'val':
        unique = {}
        for image, label in pairs:
            digest = structure.sha(image)
            if digest in unique:
                if image.parent != unique[digest][0].parent:
                    raise ValueError(f'Validation image appears in different classes: {image}')
                excluded.append(str(image.relative_to(args.dataset)))
            else:
                unique[digest] = (image, label)
        pairs = list(unique.values())
    sam = None if args.mode == 'native' else runtime.sam_weight(args.sam_weight)
    report = runtime.evaluate(args.checkpoint, pairs[:args.limit or None], sam_path=sam,
                              device='0' if torch.cuda.is_available() else 'cpu')
    result = {'meta': dict(checkpoint=str(args.checkpoint), dataset=str(args.dataset), split=args.split,
        images=report['images'], excluded_within_val_duplicate_ids=excluded,
        seedsam_profile=A4.profile if sam else None, seedsam_config_sha256=A4_SHA256 if sam else None,
        base_imgsz=A4.base_imgsz, sam_imgsz=1024, roi_imgsz=384, band=A4.band_px,
        t_keep=A4.t_keep, t_add=A4.t_add, max_modify_ratio=A4.max_modify_ratio,
        gf_radius=4, gf_eps=1e-4, reasons=report['reasons'],
        sam_calls=report['sam_calls'], roi_matches=report['roi_matches'], gt_raster='original-resolution polygons')}
    for key, metric in report['metrics'].items():
        label = 'native' if key == 'raw_frozen' else 'f3d'
        values = {name: dict(row, mAP50=row['AP50'], instances=row['n_gt'])
                  for name, row in metric['per_class'].items()}
        result[label] = {'per_class': values, 'class_count': len(values),
                         'mAP50-95': round(metric['seen_class_macro_mask_map5095'], 6)}
        print(label, result[label]['mAP50-95'])
    args.out.mkdir(parents=True, exist_ok=True)
    (args.out / f'metrics-{args.mode}.json').write_text(json.dumps(result, indent=2, ensure_ascii=False), encoding='utf-8')


if __name__ == '__main__':
    main()
