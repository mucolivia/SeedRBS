"""Compare real historical cached inputs with independent original functions."""
import argparse
import copy
import json
import os
from pathlib import Path

import numpy as np
from seed_tools.algorithms import balance
from seed_tools.service import Service
from seed_tools.tests.test_algorithms import BalanceTests
from .prepare import sha,write


def main():
    parser=argparse.ArgumentParser();parser.add_argument('--campaign',type=Path,required=True)
    args=parser.parse_args();out=args.campaign.resolve()
    os.environ['SEED_TOOLS_REGISTRY']=str(out/'registry.local.json')
    source=json.loads((out/'provenance.json').read_text(encoding='utf-8'))
    service=Service(out/'real-replay-service')
    try:
        selection=service.call('replay_select',{'artifact_id':'real-selection-s01'})
        assert selection['ok'],selection
        full,full_sha=service.read_artifact(selection['result']['full_result_artifact']['artifact_id'])
        assert selection['result']['selected_total']==161
        man=json.loads(Path(source['selection_manifest']).read_text(encoding='utf-8-sig'))
        mismatches=0;rows=0
        for domain,expected in man['selected'].items():
            actual=full['selected'][domain]
            assert len(actual)==len(expected)
            for a,b in zip(actual,expected):
                rows+=1
                mismatches+=int(a['id']!=b['source_image_id'] or a['rank']!=b['rank'] or a['selection_lane']!=b['selection_lane'])
                for key in ('b7_p4_cosine_distance','cnn_poincare_distance','fused_rank_distance'):
                    np.testing.assert_allclose(a[key],b[key],rtol=0,atol=1e-12)
        assert mismatches==0,('Selection ordering mismatch',mismatches)

        payload,_=service.resolve_input('balance_update',{'artifact_id':'real-balance-gl'})
        history=[json.loads(x) for x in (Path(source['balance_stage'])/'control_history.jsonl').read_text(encoding='utf-8-sig').splitlines()]
        test=BalanceTests();ref=test.reference(payload)
        comparisons=0
        # Bootstrap state must match the original parent-feedback action. Restore historical state
        # from its exact recorded parent evaluation, not from a guessed scalar.
        stage=Path(source['balance_stage'])
        initial=json.loads((stage/'evaluation/initial/report.json').read_text(encoding='utf-8-sig')) if (stage/'evaluation/initial/report.json').exists() else None
        # First compare the same real feedback sequence with original core, independent of run restoration.
        payload.pop('state',None)
        for entry in history:
            payload['metrics']=entry['feedback']
            wrapped=balance.update(payload)
            expected=ref.action(entry['feedback'])
            assert wrapped['action']==expected,('Real feedback differs from original',entry['epoch'])
            payload['state']=wrapped['state'];comparisons+=1
        metrics={}
        for endpoint in ('best','e30'):
            for lane in ('raw','deployed'):
                result=service.call('metrics_read',{'run_id':'paper281-A4-GL','endpoint':endpoint,'lane':lane})
                assert result['ok'],result
                metrics[endpoint+'/'+lane]=result['result']['value']['seen_class_macro_mask_map5095']
        report={'status':'passed','selection_real_ranked_images':rows,'selection_id_mismatches':mismatches,
                'selection_numeric_tolerance':1e-12,'balance_real_feedback_windows':comparisons,
                'balance_comparison':'same recorded feedback and same initial state vs original core, not full historical state restoration',
                'registered_metrics':metrics,'training_executed':False}
        write(out/('real-replay-'+__import__('time').strftime('%H%M%S')+'.json'),report)
        print(json.dumps(report));print('REAL REPLAY PASS')
    finally:service.close()


if __name__=='__main__':main()
