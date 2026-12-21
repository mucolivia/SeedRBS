"""Prepare hash-pinned REAL cached inputs. Never modify historical files."""
import argparse
import hashlib
import json
from pathlib import Path

import numpy as np

from seed_tools.protocol import NAMES


def sha(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open('x', encoding='utf-8') as f:
        json.dump(value, f, ensure_ascii=False, allow_nan=False, indent=2)


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('--workspace',type=Path,required=True)
    parser.add_argument('--campaign',type=Path,required=True)
    args=parser.parse_args(); root=args.workspace.resolve(); out=args.campaign.resolve()
    registry={'inputs':{},'runs':{}}
    provenance={}
    def register(name,tool,value,source):
        path=out/'inputs'/(name+'.json')
        write(path,value)
        registry['inputs'][name]={'tool':tool,'path':str(path),'sha256':sha(path),'provenance':source}

    directory=root/'.opencode/abl19-e30-order15-20261107/runs/A4_FULL/s01/selection'
    man_path=directory/'pir_whole_selection_manifest.json'; features_path=directory/'joint_features.npz'
    man=json.loads(man_path.read_text(encoding='utf-8-sig')); arrays=np.load(features_path)
    by_hash={row['image_sha256']:row for rows in man['selected'].values() for row in rows}
    records=[]
    for i,key in enumerate(arrays['image_sha256']):
        row=by_hash.get(str(key))
        records.append({'id':row['source_image_id'] if row else 'query-'+str(i),
                        'class_name':row['route'] if row else man['current_domain'], 'split':'train',
                        'd3_quality_score':row.get('d3_quality_score',0.) if row else 0.})
    register('real-selection-s01','replay_select',{'target':man['current_domain'],'old_classes':man['replay_domains'],
        'records':records,'p4':arrays['p4'].tolist(),'poincare':arrays['poincare'].tolist(),
        'cnn_weight':man['cnn_weight'],'diversity':man['diversity_weight'],'quality_fraction':man['d3_quality_fraction']},
        {'manifest_sha256':sha(man_path),'features_sha256':sha(features_path),'historical_stage':'20261107 A4 s01',
         'note':'Historical cached features only, not revised three-seed final scores'})
    provenance['selection_manifest']=str(man_path)

    stage=root/'.opencode/hb19-last4-floor70-exec-20261110/seeds/202608281/runs/A2_BALANCE/s18'
    selection_path=stage/'selection/pir_whole_selection_manifest.json'
    rankings=json.loads(selection_path.read_text(encoding='utf-8-sig'))['selected']
    history_path=stage/'control_history.jsonl'
    history=[json.loads(line) for line in history_path.read_text(encoding='utf-8-sig').splitlines() if line.strip()]
    contexts=json.loads((stage/'cnn/route_contexts.json').read_text(encoding='utf-8-sig'))
    payload={'names':NAMES,'stage':'GL','current_count':history[0]['previous_action']['current_count'],
             'capacities':{d:len(rows) for d,rows in rankings.items()},'contexts':contexts,'enabled':True,
             'metrics':history[0]['feedback']}
    register('real-balance-gl','balance_update',payload,{'history_sha256':sha(history_path),'arm':'A2_BALANCE','seed':202608281})
    provenance['balance_stage']=str(stage)

    completed=root/'.opencode/hb19-last4-floor70-exec-20261110/seeds/202608281/runs/A4_FULL/s18/completed.json'
    record=json.loads(completed.read_text(encoding='utf-8-sig'))
    registry['runs']['paper281-A4-GL']={'path':str(completed),'sha256':sha(completed),'unit':'fraction_0_to_1',
        'pointers':{endpoint:{lane:[key,lane] for lane in ('raw','deployed')}
                    for endpoint,key in [('best','selected_metrics'),('e30','fixed_metrics')]},
        'provenance':{'campaign':'20261110 suffix floor70','seed':202608281,'arm':'A4_FULL','stage':'GL'}}
    provenance['checkpoint']=record['selected_checkpoint']
    provenance['checkpoint_sha256']=record['selected_sha256']
    one=next(iter(rankings.values()))[0]
    provenance['image']=one['image'];provenance['label']=one['label']
    provenance['image_sha256']=one['image_sha256'];provenance['label_sha256']=one['label_sha256']
    sources=[root/'过程结果/CIL_20260910/h_series/h_unified_selection.py',
             root/'过程结果/CIL_20260910/g_series/representation.py',
             root/'过程结果/CIL_20260910/h_series/h_final_train.py',
             root/'F系列_边界精修/算法/f03d_common.py',
             root/'.opencode/hb19-last4-floor70-exec-20261110/semantic_route.py',
             root/'j系列/过程文件/V系列_阶段消融_20261102/code/v_link_runner.py',
             root/'.opencode/hb19-mclv3-gl-s281-20261111/mcl.py']
    provenance['source_sha256']={str(p.relative_to(root)):sha(p) for p in sources}
    write(out/'registry.local.json',registry);write(out/'provenance.json',provenance)
    print('PREPARE PASS: hash-pinned real cached inputs; historical sources unchanged')


if __name__=='__main__':main()
