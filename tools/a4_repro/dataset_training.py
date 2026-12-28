"""Dataset-backed stages of the existing newtrain_hyperparam_v2 runner."""
from copy import deepcopy
import hashlib
import json
import os
from pathlib import Path
import shutil

import torch
import yaml

from seed_tools.algorithms import balance, structure, seedsam_runtime
from seed_tools.algorithms.irpd import DistilledCriterion
from seed_tools.replay import ReplayStage
from . import sources


def inspect_inputs(args, order, start):
    rows, meta = structure.stage_inputs(args.data, order[-1], order)
    counts = meta['train_counts']
    if args.selector:
        for i in range(max(1, start), len(order)):
            total = balance.replay_budget(counts[order[i]], i)
            capacity = sum(counts[c] for c in order[:i])
            if capacity < total:
                raise ValueError(f'{order[i]} 需要至少 {total} 张旧类训练图，当前只有 {capacity} 张')
    train_hashes = {r['image_sha256'] for r in rows}
    pairs = []
    val_counts = {}
    seen_val = {}
    excluded = []
    for i, name in enumerate(order):
        folder, labels = structure.split_dirs(args.data / name, 'val')
        if any(not p.is_dir() or p.resolve() != p for p in (folder, labels)):
            raise ValueError(f'缺少验证目录或目录被重定向：{name}')
        images = sorted(p for p in folder.iterdir() if p.suffix.lower() in structure.IMAGE_SUFFIXES)
        if not images:
            raise ValueError(f'缺少验证图：{name}')
        val_counts[name] = 0
        for image in images:
            label = labels / (image.stem + '.txt')
            if any(p.is_symlink() or not p.is_file() for p in (image, label)):
                raise ValueError(f'Invalid validation pair: {image}')
            structure.polygons(label, i)
            digest = structure.sha(image)
            if digest in train_hashes:
                raise ValueError(f'训练集与验证集存在相同图片：{image.name}')
            if digest in seen_val:
                if seen_val[digest] != name:
                    raise ValueError(f'验证图像对应多个类别：{image.name}')
                excluded.append(str(image.relative_to(args.data)))
                continue
            seen_val[digest] = name
            val_counts[name] += 1
            pairs.append((image, label, digest, structure.sha(label)))
    entries = [(r['id'], r['image_sha256'], r['label_sha256']) for r in rows]
    entries += [(str(image.relative_to(args.data)), ih, lh) for image, _, ih, lh in pairs]
    signature = hashlib.sha256(json.dumps(entries, ensure_ascii=False).encode()).hexdigest()
    return signature, counts, val_counts, pairs, excluded


def evaluate(args, checkpoint, pairs, head, visible, use_sam, path):
    report = seedsam_runtime.evaluate(checkpoint, pairs, expected_names=head,
        sam_path=args.sam if use_sam else None, device=args.device, imgsz=args.imgsz)
    report['checkpoint_sha256'] = structure.sha(checkpoint)
    report['arm'] = 'f3d_final' if use_sam else 'raw_frozen'
    metric = report['metrics'][report['arm']]
    if set(metric['per_class']) != set(visible):
        raise ValueError('Validation labels do not cover exactly the visible classes')
    structure.write(path, report)
    return metric, report


def run_stage(args, index, parent, head, parent_head, pairs, previous_cnn):
    from ultralytics import YOLO
    from ultralytics.models.yolo.segment.train import SegmentationTrainer
    from tools.a4_repro.stage import copy_old_class_rows
    names = args.names[:index+1]
    stage_name = names[-1]
    parent_sha = structure.sha(parent)
    out = args.out / 'stages' / stage_name
    out.mkdir(parents=True)
    (out / 'checkpoints').mkdir()
    use_sam = args.seedsam and index > 0
    use_kd = args.balance and index > 0
    val = out / 'validation/images/val'
    labels = out / 'validation/labels/val'
    val.mkdir(parents=True)
    labels.mkdir(parents=True)
    val_pairs = []
    for i, (image, label, ih, lh) in enumerate(pairs):
        for src, dst, digest in ((image, val / f'{i:06d}{image.suffix}', ih), (label, labels / f'{i:06d}.txt', lh)):
            shutil.copyfile(src, dst)
            if structure.sha(dst) != digest:
                raise ValueError(f'Validation input changed: {src}')
        val_pairs.append((val / f'{i:06d}{image.suffix}', labels / f'{i:06d}.txt'))
    stage = None
    if args.selector and index:
        stage = ReplayStage(args.data, names, stage_name, parent, out / 'replay', device=args.device,
            seed=args.seed, use_balance=use_kd, use_mcl=args.mcl, lambda0=args.lambda0,
            cnn_epochs=args.cnn_epochs, previous_cnn=previous_cnn, imgsz=args.imgsz,
            paper_pair=args.paper_order)
        old_pairs = val_pairs[:len(val_pairs) - args.val_counts[stage_name]]
        reference, _ = evaluate(args, parent, old_pairs, parent_head, names[:-1], use_sam, out / 'parent_eval.json')
        first_images, first_action = stage.window(dict(reference, not_measured=[stage_name],
            source='parent_checkpoint_evaluated_on_current_stage_panel'))
    else:
        # Copy to prevent Ultralytics label caches from reaching the original dataset.
        from seed_tools.algorithms.mcl import materialize
        from .pipeline import base_action
        first_action = base_action(stage_name)
        first_action['lambda_by_class'] = {str(c): 0. for c in range(index)}
        first_images, _ = materialize(args.data, stage_name, {}, first_action, out / 'replay/window_000')
    data = out / 'stage.yaml'
    data.write_text(yaml.safe_dump(dict(path=str(out), train=str(first_images), val=str(val), names=head),
                                   allow_unicode=True), encoding='utf-8')

    class IncrementalTrainer(SegmentationTrainer):
        kd = None
        steps = 0

        def get_model(self, cfg=None, weights=None, verbose=True):
            model = super().get_model(cfg=cfg, weights=None, verbose=verbose)
            if weights is None:
                raise ValueError('Missing parent model')
            if len(parent_head) == len(head):
                model.load_state_dict(weights.state_dict(), strict=True)
                self.inheritance = {'head_nc': len(head), 'preallocated': True}
            else:
                self.inheritance = copy_old_class_rows(weights, model)
            return model

        def optimizer_step(self):
            super().optimizer_step()
            self.steps += 1

        def validate(self):
            epoch = self.epoch + 1
            if epoch % 10 and epoch != self.epochs:
                return self.metrics, -1.
            checkpoint = out / 'checkpoints' / f'window_e{epoch:03d}.pt'
            model = deepcopy(self.ema.ema).half()
            torch.save({'model': model, 'ema': None, 'train_args': vars(self.args), 'epoch': epoch - 1}, checkpoint)
            del model
            scores, report = evaluate(args, checkpoint, val_pairs, head, names, use_sam,
                                      out / f'evaluation_e{epoch:03d}.json')
            fitness = scores['seen_class_macro_mask_map5095']
            if self.best_fitness is None or fitness > self.best_fitness:
                self.best_fitness, self.best_window = fitness, checkpoint
            entry = dict(epoch=epoch, feedback=scores, feedback_metric=report['arm'],
                    sam_calls=report['sam_calls'], roi_matches=report['roi_matches'],
                    lambda_by_class=self.action['lambda_by_class'], edge_realized=self.action['edge_realized'],
                    quotas=self.action['domain_quotas'], replay_total=self.action['replay_total'],
                    teacher_calls=self.kd.teacher_calls, irpd_instances=self.kd.used,
                    irpd_sum=self.kd.kd_sum, optimizer_steps=self.steps)
            if epoch < self.epochs and stage is not None:
                refresh = dict(checkpoint=checkpoint, epoch=epoch) if args.mcl else {}
                images, self.action = stage.window(scores, **refresh)
                self.kd.set_action(self.action)
                self.train_loader = self.get_dataloader(str(images), batch_size=self.batch_size, rank=-1, mode='train')
                entry['next_lambda_by_class'] = self.action['lambda_by_class']
            self.history.append(entry)
            structure.write(out / f'feedback_e{epoch:03d}.json', entry)
            return {'metrics/mAP50-95(M)': fitness}, fitness

        def final_eval(self):
            # All window scores (including the last) use the same raster evaluator above.
            return None

    def attach(trainer):
        # The EMA copy already exists. Only the student has a distillation criterion and hooks.
        teacher = YOLO(str(parent)).model.float().to(trainer.device) if use_kd else None
        trainer.teacher_state = ({k: v.detach().cpu().clone() for k, v in teacher.state_dict().items()}
                                 if teacher is not None else {})
        trainer.action, trainer.history = first_action, []
        trainer.kd = DistilledCriterion(trainer.model, teacher, range(len(names)-1), first_action,
                                         overlap_mask=trainer.args.overlap_mask)

    config = dict(model=str(parent), data=str(data), project=str(out), name='train', freeze=args.freeze,
        epochs=args.epochs, batch=args.batch, nbs=args.batch, imgsz=args.imgsz, lr0=args.lr0,
        seed=args.seed, device=args.device, workers=0, optimizer='SGD', warmup_epochs=0,
        close_mosaic=0, patience=0, val=True, amp=False, plots=False, save=True, verbose=False)
    trainer = IncrementalTrainer(overrides=config)
    trainer.add_callback('on_train_start', attach)
    try:
        trainer.train()
        kd = trainer.kd
        unchanged = kd.teacher is None or all(torch.equal(v.cpu(), trainer.teacher_state[k])
                                             for k, v in kd.teacher.state_dict().items())
        if not unchanged or structure.sha(parent) != parent_sha:
            raise RuntimeError('Teacher or parent weight changed during training')
        if not use_kd and (kd.teacher_calls or kd.kd_sum or kd.used):
            raise RuntimeError('Balance-off must not run IRPD')
        if not trainer.steps or trainer.epoch + 1 != args.epochs or not trainer.last.is_file():
            raise RuntimeError('Incomplete incremental training')
        final = out / 'checkpoints' / f'window_e{args.epochs:03d}.pt'
        result = dict(stage=stage_name, status='completed', epochs=args.epochs, optimizer_steps=trainer.steps,
            parent=str(parent), parent_sha256=parent_sha, head_names=head, seen_names=names,
            mcl_refreshes=stage.controller.refresh_log if stage and args.mcl else [],
            teacher_forward_calls=kd.teacher_calls, teacher_unchanged=unchanged, irpd_instances=kd.used,
            irpd_sum=kd.kd_sum, history=trainer.history, inheritance=trainer.inheritance,
            final=str(final), final_sha256=structure.sha(final), best=str(trainer.best_window),
            best_sha256=structure.sha(trainer.best_window), best_score=trainer.best_fitness)
        structure.write(out / 'completed.json', result)
        return result, stage.cnn_run if stage else None
    finally:
        if trainer.kd is not None:
            trainer.kd.close()


def run(args, order):
    from ultralytics import YOLO
    from .stage import build_initial_head
    from .config import ORDER
    args.data, args.parent, args.out = Path(args.dataset).resolve(), Path(args.init).resolve(), Path(args.out).resolve()
    if not args.parent.is_file() or not args.data.is_dir() or args.out.is_relative_to(args.data):
        raise ValueError('A local parent, dataset and separate output directory are required')
    args.cnn_epochs = int(os.environ.get('SEEDS_CNN_EPOCHS', '20'))
    for key in ('selector', 'balance', 'seedsam', 'mcl'):
        setattr(args, key, getattr(args, key) == 'on')
    args.lambda0 = args.lambda0 if args.balance else 0.
    if not 0 <= args.lambda0 <= 100 or args.epochs <= 0 or args.cnn_epochs < 1:
        raise ValueError('Invalid epochs or initial lambda')
    if args.device == '0' and not torch.cuda.is_available():
        args.device = 'cpu'
    args.sam = seedsam_runtime.sam_weight() if args.seedsam else None
    model = YOLO(str(args.parent))
    if model.task != 'segment' or not hasattr(model.model.model[-1], 'proto'):
        raise ValueError('请选择 YOLO 实例分割权重')
    parent_sha = structure.sha(args.parent)
    coco = parent_sha == sources.EXPECTED_SHA['yolo11n-seg.pt']
    prior = [] if coco else [model.names[i] for i in range(model.model.model[-1].nc)]
    del model
    start = len(prior)
    args.names = prior + [n for n in order if n not in prior]
    if not order or len(order) != len(set(order)) or start >= len(args.names):
        raise ValueError('所选父模型已包含全部类别，或训练顺序为空/重复')
    args.paper_order = tuple(args.names[:19]) == tuple(ORDER[:19])
    signature, counts, args.val_counts, pairs, excluded = inspect_inputs(args, args.names, start)
    arm = ('A4_FULL' if args.mcl else 'A3_F3D' if args.balance and args.seedsam else
           'A2_BALANCE' if args.balance else 'A1_SELECT' if args.selector and not args.seedsam else
           'custom(选图回放+SeedSAM)' if args.selector else 'custom(SeedSAM)')
    fp = dict(order=','.join(order), parent_sha256=parent_sha, dataset_content_sha256=signature,
              lambda0=args.lambda0, arm=arm, sam_sha256=structure.sha(args.sam) if args.sam else None)
    report = dict(arm=arm, order=order, input_fingerprint=fp, classes=args.names, strictA3=False,
                  dataset={'totals': dict(train=sum(counts.values()), val=sum(args.val_counts.values()), test=0),
                           'excluded_within_val_duplicate_ids': excluded})
    if args.preflight:
        return report
    if os.getenv('SEEDS_TRAIN_INPUT') and json.loads(os.environ['SEEDS_TRAIN_INPUT']) != fp:
        raise ValueError('Training inputs changed after preflight')
    if args.out.exists() and any(args.out.iterdir()):
        raise FileExistsError(args.out)
    args.out.mkdir(parents=True, exist_ok=True)
    parent = args.parent
    parent_head = prior
    if coco:
        parent_head = args.names[:19] if args.paper_order else args.names[:1]
        parent = args.out / 'initial.pt'
        build_initial_head(args.parent, parent_head, parent, args.seed)
    results, cnn = [], None
    for index in range(start, len(args.names)):
        head = args.names[:max(len(parent_head), index+1)]
        panel = pairs[:sum(args.val_counts[n] for n in args.names[:index+1])]
        result, cnn = run_stage(args, index, parent, head, parent_head, panel, cnn)
        results.append(result)
        print(json.dumps({'stage': result['stage'], 'status': 'completed', 'best_final': result['best'],
                          'fixed_e30': result['final'] if args.epochs == 30 else None}), flush=True)
        parent, parent_head = Path(result['best']), head
    report.update(status='completed', stages=len(results), results=results, final=results[-1]['final'])
    print(json.dumps(dict(run=True, stages=len(results), final=report['final'])), flush=True)
    return report
