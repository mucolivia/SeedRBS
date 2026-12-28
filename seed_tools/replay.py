"""Build training windows for one user-specified incremental stage, without the study archive."""
import argparse
from pathlib import Path

from .algorithms import balance, mcl, replay_selection, structure


class ReplayStage:
    """Keep one instance per stage. Each call to window consumes the preceding feedback."""

    def __init__(self, data, order, stage, parent, output, *, device='cpu', seed=202608281,
                 cnn_epochs=20, cnn_run=None, previous_cnn=None, use_balance=True, use_mcl=True,
                 replay_minimum=70, edge_cap=21, cnn_weight=.5, diversity=.25, quality_fraction=.25,
                 imgsz=640, conf=.25, paper_pair=False, lambda0=None):
        self.root, self.out = Path(data).resolve(), Path(output).resolve()
        self.stage, self.order = stage, list(order)
        routes = structure.visible(order, stage)
        if len(routes) < 2 or not Path(parent).is_file():
            raise ValueError('This stage needs old classes and a local segmentation checkpoint')
        if self.out.exists() or self.out.is_relative_to(self.root):
            raise ValueError('Choose a new stage output outside the input data')
        if cnn_run and previous_cnn:
            raise ValueError('Provide a matching CNN run or a previous CNN, not both')
        if use_mcl and not use_balance:
            raise ValueError('MCL requires Balance; disable MCL too for selection only')
        if lambda0 is None:
            lambda0 = 30. if use_balance else 0.
        if not 0 <= lambda0 <= 100 or (not use_balance and lambda0 != 0):
            raise ValueError('Invalid initial IRPD strength for this Balance setting')
        if (not 0 <= cnn_weight <= 1 or not 0 <= diversity <= 1 or not 0 <= quality_fraction <= .5
                or not 0 <= conf <= 1 or imgsz <= 0 or type(edge_cap) is not int or edge_cap < 0):
            raise ValueError('Invalid replay or mining parameters')
        device = f'cuda:{device}' if str(device).isdigit() else str(device)
        rows, meta = structure.stage_inputs(self.root, stage, order)
        counts = meta['train_counts']
        capacity = sum(counts[d] for d in routes[:-1])
        required = balance.replay_budget(counts[stage], len(routes) - 1, replay_minimum)
        if capacity < required:
            raise ValueError(f'Need {required} distinct old training images; found {capacity}')
        self.current = {r['image']: (r['image_sha256'], r['label_sha256']) for r in rows if r['route'] == stage}
        self.out.mkdir(parents=True, exist_ok=False)
        if cnn_run is None:
            cnn_run = structure.train_stage_cnn(self.root, stage, self.out / 'cnn', order=order,
                seed=seed, epochs=cnn_epochs, device=device, previous_cnn_run=previous_cnn)
        self.cnn_run = Path(cnn_run).resolve()
        manifest = replay_selection.select(self.root, self.cnn_run, parent, stage, self.out / 'selection',
            order=order, seed=seed, device=device, cnn_weight=cnn_weight, diversity=diversity,
            quality_fraction=quality_fraction, imgsz=imgsz)
        self.rankings = structure.read(manifest)['selected']
        self.use_mcl = use_mcl
        base = balance.Controller(dict(names=self.order, stage=stage, enabled=use_balance,
            current_count=counts[stage], capacities={d: len(v) for d, v in self.rankings.items()},
            contexts=structure.read(self.cnn_run / 'route_contexts.json'), replay_minimum=replay_minimum,
            paper_pair=paper_pair, lambda0=lambda0))
        hard = {}
        if use_mcl:
            hard = mcl.mine(parent, self.rankings, self.order, self.out / 'mining/parent.json',
                            device=device, imgsz=imgsz, conf=conf)
        self.controller = base
        if use_mcl:
            self.controller = mcl.RefreshMCL(base, self.rankings, hard, self.order, self.out / 'mining',
                                             device=device, imgsz=imgsz, conf=conf, edge_cap=edge_cap)
        self.index, self.last_epoch = 0, 0
        structure.write(self.out / 'stage.json', dict(order=self.order, stage=stage, data=str(self.root),
            cnn_run=str(self.cnn_run), seed=seed, use_balance=use_balance, use_mcl=use_mcl,
            replay_minimum=replay_minimum, replay_total=required, edge_cap=edge_cap if use_mcl else 0,
            imgsz=imgsz, conf=conf, paper_pair=paper_pair, lambda0=lambda0))

    def window(self, metrics=None, *, checkpoint=None, epoch=None):
        """Return (images/train directory, action). Supply the new EMA for each MCL refresh."""
        if self.index and self.use_mcl:
            if not checkpoint or not Path(checkpoint).is_file() or type(epoch) != int or epoch <= self.last_epoch:
                raise ValueError('Pass the next EMA checkpoint and increasing epoch to refresh MCL')
            self.controller.refresh(checkpoint, epoch)
        elif checkpoint is not None or epoch is not None:
            raise ValueError('Only subsequent MCL windows accept an EMA checkpoint and epoch')
        action = self.controller.action(metrics)
        if not self.use_mcl:
            action = mcl.plan(action, self.rankings, {}, {}, edge_cap=0)
            action['mcl_disabled'] = True
        images, rows = mcl.materialize(self.root, self.stage, self.rankings, action,
                                       self.out / f'window_{self.index:03d}')
        current = {r['image']: (r['image_sha256'], r['label_sha256']) for r in rows if r['role'] == 'current'}
        if current != self.current:
            raise ValueError('Current training set changed after selection')
        self.index += 1
        self.last_epoch = epoch or 0
        return images, action


def main():
    parser = argparse.ArgumentParser(description='Prepare a first replay window. Does not train the segmentation model.')
    for key in ('data', 'parent', 'output', 'stage'):
        parser.add_argument('--' + key, required=True)
    parser.add_argument('--order', nargs='+', required=True, help='Class directory names in global ID order')
    parser.add_argument('--device', default='cpu')
    parser.add_argument('--lambda0', type=float, help='Initial old-class IRPD coefficient (off: 0)')
    parser.add_argument('--cnn-run', type=Path)
    parser.add_argument('--previous-cnn', type=Path)
    parser.add_argument('--metrics', type=Path, help='Optional parent validation per_class JSON')
    parser.add_argument('--balance', dest='use_balance', action=argparse.BooleanOptionalAction, default=True)
    parser.add_argument('--mcl', dest='use_mcl', action=argparse.BooleanOptionalAction, default=True)
    for key, value in [('seed', 202608281), ('cnn-epochs', 20), ('replay-minimum', 70), ('edge-cap', 21),
                       ('cnn-weight', .5), ('diversity', .25), ('quality-fraction', .25), ('imgsz', 640), ('conf', .25)]:
        parser.add_argument('--' + key, type=type(value), default=value)
    args = vars(parser.parse_args())
    path = args.pop('metrics')
    metrics = structure.read(path) if path else None
    images, action = ReplayStage(**args).window(metrics)
    print(f"{images} | old: {action['replay_total']}, including hard: {action['edge_realized']}")


if __name__ == '__main__':
    main()
