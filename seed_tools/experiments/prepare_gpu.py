"""Admin-only registration of the user-authorized real GPU tool trial."""
import json
from pathlib import Path
import shutil
import sys

from seed_tools.gpu_jobs import sha
from seed_tools.neural_runtime import write
from seed_tools.protocol import NAMES

APP=Path(__file__).resolve().parents[2]
WORKSPACE=APP.parent/'new09080952'
CAMPAIGN=APP/'output/seed-tools-real-gpu-20261114'
CONTROL=APP/'.opencode/seed-tools-real-gpu-20261114'


def main():
    CAMPAIGN.mkdir(parents=True,exist_ok=False);CONTROL.mkdir(parents=True,exist_ok=False)
    previous=APP/'.opencode/harness-tools-validation-20261114/run-experiment.ps1'
    runner=CONTROL/'run-experiment.ps1';shutil.copyfile(previous,runner)
    stage=WORKSPACE/'.opencode/hb19-last4-floor70-exec-20261110/seeds/202608281/runs/A4_FULL/s18'
    completed=json.loads((stage/'completed.json').read_text(encoding='utf-8-sig'))
    parent=Path(completed['parent']);assert sha(parent)==completed['parent_sha256']
    own_previous=json.loads((stage.parent/'s17/completed.json').read_text(encoding='utf-8-sig'))
    assert own_previous['selected_sha256']==completed['parent_sha256']
    manifest=stage/'selection/pir_whole_selection_manifest.json'
    selection=json.loads(manifest.read_text(encoding='utf-8-sig'))
    assert selection['checkpoint_sha256']==completed['parent_sha256']
    pool=[dict(row,source_id=row['source_image_id']) for rows in selection['selected'].values() for row in rows]
    assert len({r['source_id'] for r in pool})==len(pool)
    data=WORKSPACE/'.opencode/hb19-relabel-3seed-20261109/data'
    def record(image,label):return {'image':str(image),'label':str(label),'image_sha256':sha(image),'label_sha256':sha(label)}
    current=[record(p,data/'GL/labels/train'/(p.stem+'.txt')) for p in sorted((data/'GL/images/train').glob('*.jpg'))]
    panel_dir=WORKSPACE/'.opencode/hb19-relabel-3seed-20261109/panels/p18'
    panel=[]
    for i in range(19):
        image=sorted((panel_dir/'images').glob(f'd{i:02d}__*.jpg'))[0]
        panel.append(record(image,panel_dir/'labels'/(image.stem+'.txt')))
    sam=WORKSPACE/'F系列_边界精修/权重/mobile_sam.pt'
    sources=[WORKSPACE/'.opencode/hb19-mclv3-gl-s281-20261111/mcl.py',
        WORKSPACE/'.opencode/hb19-last4-floor70-exec-20261110/semantic_route.py',
        WORKSPACE/'过程结果/CIL_20260910/h_series/h_final_train.py',
        WORKSPACE/'过程结果/CIL_20260910/h_series/h_final_eval.py',
        WORKSPACE/'.opencode/hb19-relabel-3seed-20261109/compat/instance_region_kd.py',
        WORKSPACE/'F系列_边界精修/算法/f03d_common.py',stage/'cnn/route_contexts.json',manifest,parent,sam,
        WORKSPACE/'F系列_边界精修/过程结果/F3d_conservative_20261014/selection/select_v1/frozen_config.json']
    # Pin all code executed by the real GPU jobs. No changes while jobs are running.
    sources+=list((APP/'seed_tools/algorithms').glob('*.py'))+[APP/'seed_tools/gpu_jobs.py',APP/'seed_tools/neural_runtime.py']
    protected={str(p):sha(p) for p in sources}
    base={'workspace':str(WORKSPACE),'campaign':str(CAMPAIGN),'parent':str(parent),'parent_sha256':sha(parent),
        'sam_weight':str(sam),'selection_manifest':str(manifest),'contexts':str(stage/'cnn/route_contexts.json'),
        'names':NAMES,'pool':pool,'current':current,'panel':panel,
        'sam_images':[panel[i] for i in (3,17,18)],'protected_files':protected,
        'seed':202608281,'epochs':30,'early_stopping':False,'replay_total':70,
        'evaluation_scope':'19 images; engineering acceptance only; not original730-panel',
        'authorization':'User: 完整训练提交、自动 SAM 推理和 MCL 神经挖掘尚未开放。也跑一下，看看能不能调用tool来跑',
        'mining_input':str(CAMPAIGN/'MCL31-MINE/mining.json')}
    tasks=[('SAM-INFER','sam-infer',[],180),('MCL31-MINE','mcl-mine',['SAM-INFER'],480),
           ('TRAIN-SMOKE','train-smoke',['MCL31-MINE'],480),('TRAIN30-GL','train30',['TRAIN-SMOKE'],7200)]
    executions={}
    for task,operation,deps,timeout in tasks:
        spec_path=CAMPAIGN/(task+'.spec.json')
        spec={**base,'task_id':task,'operation':operation,'dependencies':deps,'output':str(CAMPAIGN/task),
              '_spec_path':str(spec_path)}
        write(spec_path,spec)
        list_file=CONTROL/(task+'.experiments.frozen.json')
        write(list_file,{'experiments':[{'id':task,'command':f'"{sys.executable}" -u -m seed_tools.gpu_jobs --spec "{spec_path}" --registry "{CAMPAIGN/"registry.local.json"}"',
                   'cwd':str(APP),'timeout':timeout,'successPattern':'REAL TOOL JOB PASS'}]})
        executions[task]={'operation':operation,'approval':'user-authorized-once','scope':spec['evaluation_scope'],
            'spec_path':str(spec_path),'spec_sha256':sha(spec_path),'control':str(CONTROL),
            'runner':str(runner),'runner_sha256':sha(runner),'list':str(list_file),'list_sha256':sha(list_file),
            'state':str(CONTROL/(task+'.state.json')),'runs':str(APP/'.opencode/runs/seed-tools-real-gpu-20261114')}
    # New registry is separate. Install/merge into default only after verification.
    old=json.loads((APP/'seed-tools.registry.local.json').read_text(encoding='utf-8-sig'))
    write(CAMPAIGN/'registry.local.json',{**old,'executions':executions})
    write(CAMPAIGN/'authorization.json',{'authorized':True,'one_run_each':[x[0] for x in tasks],
        'no_historical_manifest_execution':True,'GL_current_images':len(current),'old_pool_images':len(pool),
        'panel_images':len(panel),'source_hashes':protected,'user_request':base['authorization']})
    print(json.dumps({'current_images':len(current),'old_pool':len(pool),'panel':len(panel),'tasks':list(executions)}))
    print('GPU PREPARE PASS')


if __name__=='__main__':main()
