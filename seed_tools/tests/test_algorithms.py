import ast
import copy
import json
import math
import os
from pathlib import Path
from types import SimpleNamespace
import unittest

import cv2
import numpy as np
import torch

from seed_tools import samples
from seed_tools.algorithms import balance, mcl, seedsam, selection

ROOT = Path(os.environ.get('SEEDS_WORKSPACE_ROOT', Path(__file__).resolve().parents[2]/'../new09080952')).resolve()
H = ROOT/'过程结果/CIL_20260910/h_series'


def definitions(path, names, namespace=None):
    """Only selected definitions; never execute historical top-level statements."""
    source = Path(path).read_text(encoding='utf-8-sig')
    tree = ast.parse(source)
    rows = [n for n in tree.body if isinstance(n, (ast.FunctionDef, ast.ClassDef)) and n.name in names]
    if {n.name for n in rows} != set(names):
        raise ValueError('Reference definitions changed')
    scope = dict(namespace or {})
    exec(compile(ast.Module(body=rows, type_ignores=[]), str(path), 'exec'), scope)
    return scope


class SelectionTests(unittest.TestCase):
    def test_original_rank_equivalence(self):
        if not (H/'h_unified_selection.py').is_file() or not (H.parent/'g_series/representation.py').is_file():
            self.skipTest('Optional comparison against archived selection code')
        ref = definitions(H.parent/'g_series/representation.py', ['_check','project','poincare_distance'],
                          {'torch': torch, 'math': math})
        ref = definitions(H/'h_unified_selection.py', ['rank_fused'], {**ref, 'np': np})
        data = samples.selection()
        for near_boundary in (False, True):
            points = torch.tensor(data['poincare'], dtype=torch.float64)
            if near_boundary:
                points[0] = torch.tensor([.999999, 0.], dtype=torch.float64)
            original = ref['rank_fused'](data['p4'], points, [4], [0,1,2,3])
            wrapped = selection.rank_fused(data['p4'], points, [4], [0,1,2,3])
            self.assertEqual(original[0], wrapped[0])
            for a, b in zip(original[1:], wrapped[1:]):
                np.testing.assert_array_equal(a, b)

    def test_duplicate_and_leakage_rejected(self):
        for mutation in ('duplicate','val','future','missing'):
            data = samples.selection()
            if mutation == 'duplicate': data['records'][1]['id'] = data['records'][0]['id']
            if mutation == 'val': data['records'][0]['split'] = 'val'
            if mutation == 'future': data['records'][0]['class_name'] = 'Future'
            if mutation == 'missing': data['target'] = 'Absent'
            with self.assertRaises(ValueError): selection.select(data)

    def test_quality_lane_and_determinism(self):
        a = selection.select(samples.selection())
        self.assertEqual(a, selection.select(samples.selection()))
        self.assertEqual(len(a['selected']['Old']), 4)
        self.assertEqual(a['selected']['Old'][3]['selection_lane'], 'd3_quality_tail')
        self.assertFalse(a['feature_extraction_executed'])


class BalanceTests(unittest.TestCase):
    def reference(self, data):
        scope = definitions(H/'h_final_train.py', ['allocate','WholeBalance','FixedBalance'],
                            {'copy': copy, 'ROUTES': tuple(data['names']), 'KD_SEMANTICS': balance.KD_SEMANTICS})
        # Apply the SAME single overlay AST substitution as controllers.install, no import.
        tree = ast.parse((H/'h_final_train.py').read_text(encoding='utf-8-sig'))
        rows = [n for n in tree.body if isinstance(n, ast.ClassDef) and n.name in ('WholeBalance','FixedBalance')]
        matches = [n for n in ast.walk(rows[0]) if isinstance(n, ast.Assign)
                   and len(n.targets) == 1 and isinstance(n.targets[0], ast.Name) and n.targets[0].id == 'count']
        self.assertEqual(len(matches), 1)
        matches[0].value = ast.parse('max(70,len(self.domains),int(round(self.current_count*self.ratio))) if self.domains else 0', mode='eval').body
        exec(compile(ast.fix_missing_locations(ast.Module(body=rows,type_ignores=[])), '<reference-floor-overlay>', 'exec'), scope)
        cls = scope['WholeBalance'] if data['enabled'] else scope['FixedBalance']
        return cls(data['stage'], data['current_count'], {d: list(range(n)) for d,n in data['capacities'].items()},
                   data.get('contexts', {}), initial_lambda=30. if data['enabled'] else 0.,
                   initial_ratio=.5, minimum_ratio=.5, maximum_ratio=.5)

    def test_original_multistep_state_equivalence(self):
        for enabled in (True, False):
            data = samples.balance()
            data['enabled'] = enabled
            ref = self.reference(data)
            metrics = copy.deepcopy(data['metrics'])
            for index in range(4):
                if index == 1:
                    metrics['per_class']['Old-A']['AP95'] -= .10
                if index == 2:
                    metrics['per_class']['New']['mAP50-95'] = .3
                if index == 3:
                    metrics['per_class']['Old-B']['mAP50-95'] -= .15
                data['metrics'] = metrics
                result = balance.update(data)
                self.assertEqual(result['action'], ref.action(metrics))
                data['state'] = result['state']
                self.assertEqual(result['action']['replay_total'], 70)
                if not enabled: self.assertFalse(any(result['action']['lambda_by_class'].values()))

    def test_capacity_floor_and_no_old(self):
        data = samples.balance()
        data['capacities'] = {'Old-A': 10, 'Old-B': 10}
        with self.assertRaisesRegex(ValueError, 'INSUFFICIENT_CAPACITY'): balance.update(data)
        data = samples.balance(); data['current_count'] = 164
        self.assertEqual(balance.update(data)['action']['replay_total'], 82)
        data = {'names':['New','Later'], 'stage':'New', 'current_count':100, 'capacities':{}, 'enabled':False}
        self.assertEqual(balance.update(data)['action']['replay_total'], 0)

    def test_state_isolated_and_bound(self):
        data = samples.balance(); result = balance.update(data)
        data['state'] = result['state']; before = copy.deepcopy(data)
        balance.update(data)
        self.assertEqual(data, before)
        data['stage'] = 'Old-B'
        with self.assertRaises(ValueError): balance.update(data)


class SeedSamTests(unittest.TestCase):
    def test_original_decision_equivalence(self):
        scope = definitions(ROOT/'F系列_边界精修/算法/f03d_common.py', ['band_masks','conservative_mask'], {'np':np,'cv2':cv2})
        rng = np.random.default_rng(281)
        for i in range(24):
            sam = np.zeros((24,24), bool); sam[3:21,3:21] = True
            field = rng.uniform(0,1,sam.shape).astype(np.float32) if i%2 else np.where(sam,.9,.1).astype(np.float32)
            a, reason_a = seedsam.conservative_mask(sam,field,t_keep=.15,t_add=.75,band=1,reject_ratio=.05)
            b, reason_b = scope['conservative_mask'](sam,field,t_keep=.15,t_add=.75,band=1,reject_ratio=.05)
            self.assertEqual(reason_a, reason_b); np.testing.assert_array_equal(a,b)

    def test_routes_fallback_and_attributes(self):
        data = samples.seedsam()
        data['candidates'][0]['safe_ok'] = False
        data['candidates'][0]['soft_valid'] = False
        result = seedsam.refine(data)
        self.assertEqual(result['candidates'][0]['reason'], 'soft_or_frozen_fallback')
        self.assertEqual(result['candidates'][1]['reason'], 'hg_sam_only')
        for a,b in zip(data['candidates'],result['candidates']):
            for k in ('id','class_id','box','confidence'): self.assertEqual(a[k],b[k])
        self.assertFalse(result['sam_inference_executed'])
        self.assertEqual(seedsam.refine({'names':data['names'],'candidates':[]})['candidate_count'],0)

    def test_gt_and_bad_mapping_rejected(self):
        data = samples.seedsam(); data['candidates'][0]['gt'] = []
        with self.assertRaises(ValueError): seedsam.refine(data)
        data = samples.seedsam(); data['names'] = ['Wheat','Rice']
        self.assertNotIn('hg_sam_only', [c['reason'] for c in seedsam.refine(data)['candidates']])
        data['names'] = ['Rice','Rice']
        with self.assertRaises(ValueError): seedsam.refine(data)


class MclTests(unittest.TestCase):
    def test_original_v31_plan_equivalence(self):
        original = ROOT/'.opencode/hb19-mclv3-gl-s281-20261111/mcl.py'
        if not original.is_file():
            self.skipTest('Optional comparison against the archived MCL v3.1 source')
        scope = definitions(original, ['identity','plan'],
                            {'copy':copy,'Path':Path,'Counter':__import__('collections').Counter,'EDGE_CAP':21})
        for guards in ({}, {'Old-A':'absolute_low'}):
            data = samples.mcl()
            a_exposures,b_exposures = {},{}
            a = mcl.plan(data['base'],data['rankings'],data['hard'],a_exposures,guards)
            b = scope['plan'](data['base'],data['rankings'],data['hard'],b_exposures,guards)
            self.assertEqual(a,b); self.assertEqual(a_exposures,b_exposures)
            self.assertLessEqual(a['edge_realized'],21)
            self.assertEqual(sum(a['domain_quotas'].values())+a['edge_realized'],70)

    def test_legacy_overshoot_preserved(self):
        # 10 equal edges * round(21/10)=20; 8 equal edges * round(21/8)=24.
        data = {'base':{'domain_quotas':{'Old':70},'replay_total':70},
                'edges':[{'src':'Old','dst':f'C{i}','capacity':10} for i in range(8)]}
        result = mcl.compose(data,mcl.LEGACY)
        self.assertEqual(result['action']['edge_realized'],24)
        self.assertEqual(result['action']['edge_shortfall'],-3)
        self.assertFalse(result['strict_edge_cap_met'])

    def test_original_legacy_equivalence(self):
        original = ROOT/'j系列/过程文件/V系列_阶段消融_20261102/code/v_link_runner.py'
        if not original.is_file():
            self.skipTest('Optional comparison against the archived legacy source')
        data = {'base':{'domain_quotas':{'Old':70},'replay_total':70},
                'edges':[{'src':'Old','dst':f'C{i}','capacity':10} for i in range(8)]}
        result = mcl.compose(data,mcl.LEGACY)
        class Base:
            def action(self,metrics=None): return copy.deepcopy(data['base'])
        edges = {(e['src'],e['dst']):list(range(e['capacity'])) for e in data['edges']}
        scope = definitions(original,['LinkedBalance'], {'T':SimpleNamespace(FixedBalance=Base,WholeBalance=Base),
            'FIXED_QUOTA':False,'MEASURE_MODE':'f3d','EDGE_SHARE':.30,'EDGE_ADDITIVE':False,
            'NATIVE_FB':{'per_class':None},'EDGES':edges,'MASS':{k:len(v) for k,v in edges.items()}})
        self.assertEqual(scope['LinkedBalance']().action(),result['action'])

    def test_guard_recovery_rotation(self):
        data = samples.mcl(); data['metrics']={'per_class':{'Old-A':{'mAP50-95':.3}}}
        a=mcl.compose(data); self.assertIn('Old-A',a['action']['guard_suspended'])
        data['state']=a['state']; data['metrics']['per_class']['Old-A']['mAP50-95']=.8
        b=mcl.compose(data); self.assertIn('Old-A',b['action']['recovery_active'])
        self.assertEqual(b['action']['domain_quotas']['Old-A'],35)
        data['state']=b['state']; c=mcl.compose(data)
        self.assertNotIn('Old-A',c['action']['recovery_active'])

    def test_cross_class_duplicates_and_external_hard_rejected(self):
        for mutation in ('duplicate','external'):
            data=samples.mcl()
            if mutation=='duplicate': data['rankings']['Old-A'][0]['image']=data['rankings']['Old-B'][0]['image']
            else: data['hard']['Old-A'][0]['source_id']='external.jpg'
            with self.assertRaises(ValueError):mcl.compose(data)


if __name__ == '__main__': unittest.main(verbosity=2)
