"""MCL regression checks with temporary files and a simulated detector. No study archive."""
import hashlib
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from seed_tools.algorithms import mcl
from tools.a4_repro import pipeline, sources


class MclRuntimeTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.names = ['old', 'new']
        self.rankings = {'old': [self.pair('old', f'old{i}') for i in range(4)]}
        self.pair('new', 'new0')

    def pair(self, domain, stem):
        row = {}
        for key, ext, data in [('image', '.jpg', stem.encode()),
                               ('label', '.txt', f'{self.names.index(domain)} 0 0 1 0 1 1 0 1'.encode())]:
            path = self.root / domain / (key + 's') / 'train' / (stem + ext)
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
            row[key] = str(path)
            row[key + '_sha256'] = hashlib.sha256(data).hexdigest()
        return row

    def test_mining_refresh_and_window_membership(self):
        self.assertIs(sources.load('mcl'), mcl)
        self.assertIs(pipeline.mcl, mcl)
        # Different misses at each checkpoint should change the next replay window.
        misses = {'parent': 'old2.jpg', 'e10': 'old3.jpg', 'e20': None}
        calls = []

        def vector(values):
            return SimpleNamespace(cpu=lambda: SimpleNamespace(tolist=lambda: values))

        correct = SimpleNamespace(xyxyn=vector([[0., 0., 1., 1.]]), cls=vector([0.]), conf=vector([.99]))

        class Detector:
            def __init__(self, path):
                self.name = Path(path).stem

            def predict(self, images, **options):
                calls.append(self.name)
                return [SimpleNamespace(boxes=None if Path(p).name == misses[self.name] else correct)
                        for p in images]

        class Base:
            domains = ['old']

            def action(self, metrics):
                return {'replay_total': 2, 'domain_quotas': {'old': 2}}

        with patch.dict(sys.modules, {'ultralytics': SimpleNamespace(YOLO=Detector)}):
            hard = pipeline.mine_hard(self.root / 'parent.pt', self.rankings, self.names,
                                      self.root / 'initial.json', device='cpu')
            ctl = mcl.RefreshMCL(Base(), self.rankings, hard, self.names, self.root, device='cpu')
            for epoch, expected in [(0, 'old2.jpg'), (10, 'old3.jpg'), (20, None)]:
                if epoch:
                    checkpoint = self.root / f'e{epoch}.pt'
                    checkpoint.write_bytes(checkpoint.name.encode())
                    ctl.refresh(checkpoint, epoch)
                action = ctl.action()
                dst = self.root / f'window{epoch}'
                images, rows = pipeline.prepare_window(self.root, 'new', self.rankings, action, dst)
                self.assertEqual(len(list(images.glob('*.jpg'))), 3)
                self.assertEqual([r['source_id'] for r in rows if r['role'] == 'edge'],
                                 [expected] if expected else [])
                self.assertIn('old0.jpg', [r['source_id'] for r in rows if r['role'] == 'replay'])
                self.assertEqual(json.loads((dst / 'exposure_manifest.json').read_text('utf-8'))['anchor_replay'], 2)
        self.assertEqual(calls, ['parent', 'e10', 'e20'])
        self.assertEqual([r['epoch'] for r in action['refreshes']], [10, 20])

    def test_only_training_pairs_are_mined(self):
        row = self.rankings['old'][0]
        for changes in ({'split': 'test'}, {'label': str(self.root / 'old/labels/val/old0.txt')},
                        {'label': self.rankings['old'][1]['label']}):
            with self.assertRaisesRegex(ValueError, 'paired training'):
                mcl.mine('unused.pt', {'old': [dict(row, **changes)]}, self.names, self.root / 'unused.json')

    def test_empty_old_pool_and_existing_window(self):
        output = self.root / 'base'
        action = pipeline.base_action('old')
        _, rows = pipeline.prepare_window(self.root, 'old', {}, action, output)
        self.assertEqual([r['role'] for r in rows], ['current'] * 4)
        with self.assertRaises(FileExistsError):
            pipeline.prepare_window(self.root, 'old', {}, action, output)
