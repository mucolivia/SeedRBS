"""Exercise a custom class order and a relocated dataset without any study files."""
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import cv2
import numpy as np
import torch

from seed_tools.replay import ReplayStage
from seed_tools.algorithms import selection, structure


class ReplayTests(unittest.TestCase):
    def test_visible_only_and_no_silent_underfill(self):
        with tempfile.TemporaryDirectory() as t:
            root = Path(t)
            order = ['A', 'B', 'Later']
            for i, name in enumerate(order[:2]):
                images = root / name / 'images/train'
                labels = root / name / 'labels/train'
                images.mkdir(parents=True)
                labels.mkdir(parents=True)
                (images / 'same.jpg').write_bytes(b'example')
                (labels / 'same.txt').write_text(f'{i} 0 0 0 1 1 1')
            records, _ = structure.stage_inputs(root, 'B', order)
            self.assertEqual([r['route'] for r in records], order[:2])
            self.assertFalse(structure.split_groups(records, 1, set())[1])
            with self.assertRaisesRegex(ValueError, 'Need 70'):
                ReplayStage(root, order, 'B', images/'same.jpg', root.parent / (root.name + '-out'))
            (labels/'same.txt').write_text('2 0 0 0 1 1 1')
            with self.assertRaisesRegex(ValueError, 'class 1'):
                structure.stage_inputs(root, 'B', order)

    def test_large_pool_stable_ties(self):
        records = [dict(id=str(i), split='train', class_name='O' if i < 2501 else 'N') for i in range(2502)]
        result = selection.select(dict(old_classes=['O'], target='N', records=records,
            p4=np.ones((2502, 1)), poincare=np.zeros((2502, 1)), quality_fraction=0))
        self.assertEqual([r['id'] for r in result['selected']['O']], [r['id'] for r in records[:-1]])

    @patch.dict(os.environ, {'YOLO_AUTOINSTALL': 'false'})
    def test_cpu_stage_and_relocation(self):
        from ultralytics import YOLO
        prior_threads = torch.get_num_threads()
        self.addCleanup(torch.set_num_threads, prior_threads)
        torch.set_num_threads(2)
        with tempfile.TemporaryDirectory() as t:
            root, names = Path(t), ['Slate', 'Sand', 'Coral', 'Later']
            data, parent = root / 'example project', root / 'parent.pt'
            # A local, randomly initialized segmentation model. No weights are downloaded.
            model = YOLO('yolo11n-seg.yaml')
            model.model.names = {0: 'Slate', 1: 'Sand'}
            model.save(str(parent))
            for cls, n in enumerate((40, 40, 5)):
                images = data / names[cls] / 'images/train'
                labels = data / names[cls] / 'labels/train'
                images.mkdir(parents=True)
                labels.mkdir(parents=True)
                for i in range(n):
                    raw = np.full((80, 80, 3), 12 + i + cls * 52, np.uint8)
                    cv2.rectangle(raw, (16, 16), (48, 48), (190, 20 + 2*i, 64), -1)
                    cv2.imencode('.png', raw)[1].tofile(str(images / f'{i}.png'))
                    (labels / f'{i}.txt').write_text(f'{cls} .2 .2 .6 .2 .6 .6 .2 .6\n')
            config = dict(seed=513, imgsz=128, replay_minimum=72)
            stage = ReplayStage(data, names, 'Coral', parent, root / 'run', cnn_epochs=1,
                                edge_cap=9, conf=.99, **config)
            metrics = {'per_class': {d: {'mAP50-95': .8, 'AP95': .6} for d in names[:3]}}
            first = set()
            for epoch in (0, 4):
                path, action = stage.window(metrics, **({'checkpoint': parent, 'epoch': epoch} if epoch else {}))
                rows = structure.read(path.parents[1] / 'exposure_manifest.json')['rows']
                self.assertEqual((len(rows), action['replay_total'], action['edge_realized']), (77, 72, 9))
                self.assertEqual(len({r['source_id'] for r in rows if r['role'] != 'current'}), 72)
                hard = {r['source_id'] for r in rows if r['role'] == 'edge'}
                self.assertFalse(hard & first)
                first = hard
            self.assertEqual([r['epoch'] for r in action['refreshes']], [4])
            moved = data.rename(root / 'other location')
            other = ReplayStage(moved, names, 'Coral', parent, root / 'other', cnn_run=stage.cnn_run,
                                use_mcl=False, use_balance=False, **config)
            path, action = other.window()
            self.assertEqual(len(list(path.glob('*.png'))), 77)
            self.assertEqual((action['replay_total'], action['edge_realized']), (72, 0))
            self.assertFalse(any(action['lambda_by_class'].values()))
            for domain in names[:2]:
                self.assertEqual([r['id'] for r in stage.rankings[domain]], [r['id'] for r in other.rankings[domain]])
