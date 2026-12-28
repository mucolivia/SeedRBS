"""Evaluate the supplied panel with the native or SeedSAM mask output."""
import argparse
import os
import json
from pathlib import Path
import sys
import time

APP = Path(__file__).resolve().parents[2]
if str(APP) not in sys.path:
    sys.path.insert(0, str(APP))

from seed_tools.algorithms import structure
from seed_tools.algorithms.seedsam_config import A4, A4_PATH, A4_SHA256
from tools.a4_repro.sources import S4D_REFERENCE_SHA256


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--mode', choices=['f3d', 'native'], default='f3d')
    for key in ('checkpoint', 'images', 'labels', 'out'):
        parser.add_argument('--' + key, type=Path, required=True)
    parser.add_argument('--head-classes', required=True)
    parser.add_argument('--seen-classes', required=True)
    parser.add_argument('--stage', default='')
    parser.add_argument('--config', type=Path, default=A4_PATH,
                        help='A4 mask profile (seedsam_a4_1px.json)')
    parser.add_argument('--base-imgsz', type=int, default=A4.base_imgsz)
    parser.add_argument('--band', type=int, default=A4.band_px)
    parser.add_argument('--device', default='0')
    parser.add_argument('--limit', type=int, default=0)
    args = parser.parse_args(argv)
    head_names = [s.strip() for s in args.head_classes.split(',') if s.strip()]
    seen = [s.strip() for s in args.seen_classes.split(',') if s.strip()]
    if not seen or len(set(seen)) != len(seen) or not set(seen).issubset(head_names):
        parser.error('Expected an explicit panel subset of the model class names')
    seen_ids = sorted(head_names.index(n) for n in seen)
    if args.band != A4.band_px or args.limit < 0:
        parser.error('The A4 evaluator expects band=1 and limit >= 0')
    if not args.config.is_file():
        parser.error(f'A4 profile not found: {args.config}. Use {A4_PATH.name}.')
    config_sha = structure.sha(args.config)
    if config_sha == S4D_REFERENCE_SHA256:
        parser.error('The 2 px S4d reference is for provenance only. Use the default A4 profile (1 px).')
    if config_sha != A4_SHA256:
        parser.error('A4 SeedSAM profile SHA256 mismatch')
    os.environ['YOLO_AUTOINSTALL'] = 'false'
    from seed_tools.algorithms import seedsam_runtime as evaluation
    start = time.perf_counter()
    images = sorted(p for p in args.images.iterdir() if p.suffix.lower() in structure.IMAGE_SUFFIXES)
    pairs = [(p, args.labels / (p.stem + '.txt')) for p in images[:args.limit or None]]
    checkpoint_sha = structure.sha(args.checkpoint)
    args.out.mkdir(parents=True, exist_ok=False)
    refined = args.mode == 'f3d'
    report = evaluation.evaluate(args.checkpoint, pairs, expected_names=head_names,
        sam_path=evaluation.sam_weight() if refined else None, device=args.device, imgsz=args.base_imgsz)
    if structure.sha(args.checkpoint) != checkpoint_sha:
        raise ValueError('Checkpoint changed during evaluation')
    for row in report['metrics'].values():
        if row['seen_class_ids'] != seen_ids:
            raise ValueError(f'GT classes {row["seen_class_ids"]} do not match the requested panel {seen_ids}')
    report.update(checkpoint_sha256=checkpoint_sha, checkpoint_unchanged=True, final_band_px=args.band,
                  seedsam_profile=A4.profile if refined else None, config_sha256=config_sha,
                  base_imgsz=args.base_imgsz)
    structure.write(args.out / 'report.json', report)
    structure.write(args.out / 'image_ledger.json', report['image_ledger'])
    arm = 'f3d_final' if refined else 'raw_frozen'
    metrics = report['metrics'][arm]
    wrapper = dict(schema='a4_repro_eval_wrapper_v1', mode=args.mode, arm=arm, stage=args.stage or None,
        head_names=head_names, seen_names=seen, seen_ids=seen_ids, semantic_route_installed=refined,
        seen_resolution_patched=False, seen_resolution_calls=[], evaluation_module=evaluation.__file__,
        evaluation_sha256=structure.sha(evaluation.__file__), config=str(args.config), config_sha256=config_sha,
        checkpoint=str(args.checkpoint.resolve()), checkpoint_sha256=checkpoint_sha,
        seedsam_profile=report['seedsam_profile'], base_imgsz=args.base_imgsz, band=args.band,
        score=metrics['seen_class_macro_mask_map5095'],
        gt_support=metrics['gt_support'], per_class=metrics['per_class'], image_ledger=report['image_ledger'],
        raw_report=str(args.out / 'report.json'), wall_seconds=time.perf_counter()-start,
        native_metrics=report['metrics']['raw_frozen'], f3d_metrics=report['metrics'].get('f3d_final'))
    path = args.out.parent / f'wrapper_{args.out.name}.json'
    structure.write(path, wrapper)
    print(json.dumps(dict(mode=args.mode, arm=arm, score=wrapper['score'], seen=len(seen), wrapper=str(path))))


if __name__ == '__main__':
    main()
