"""Actual model adapters. Only approved gpu_jobs specifications can invoke this module."""
import ast
from collections import Counter
import copy
import gc
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
from types import SimpleNamespace

from .gpu_jobs import sha


def write(path,value):
    path=Path(path);path.parent.mkdir(parents=True,exist_ok=True)
    path.write_text(json.dumps(value,ensure_ascii=False,allow_nan=False,indent=2),encoding='utf-8')


def load(path,name):
    spec=importlib.util.spec_from_file_location(name,path)
    module=importlib.util.module_from_spec(spec);sys.modules[name]=module;spec.loader.exec_module(module)
    return module


def setup(spec):
    root=Path(spec['workspace']);os.environ['H_CLASSES']=','.join(spec['names'])
    os.environ['YOLO_AUTOINSTALL']='false';os.environ['PYTHONUTF8']='1'
    for key in ('OMP_NUM_THREADS','MKL_NUM_THREADS','OPENBLAS_NUM_THREADS'):os.environ[key]='1'
    common=load(root/'.opencode/hb19-relabel-3seed-20261109/common.py','real_tools_original_common')
    common.setup_imports()
    import torch
    torch.set_num_threads(4)
    return root


def evaluation_module(spec):
    root=setup(spec)
    import h_final_eval as evaluation
    route=load(root/'.opencode/hb19-last4-floor70-exec-20261110/semantic_route.py','real_tools_semantic_route')
    evaluation.configure_protocol(640,1);route.install(evaluation,spec['names'])
    return evaluation


def sam_infer(spec,output):
    evaluation=evaluation_module(spec)
    import torch,numpy as np
    from ultralytics import SAM
    sam=SAM(spec['sam_weight']);records=[];paths=[]
    with torch.inference_mode(),evaluation.evaluation_state(spec['parent']) as capture:
        engine=evaluation.NativeSoftSeg('0',capture)
        for index,row in enumerate(spec['sam_images']):
            pixels=evaluation.f02.read_image(Path(row['image']))
            frozen,masks,diagnostics=evaluation.refine_image(pixels,engine,sam,'0')
            assert len(masks)==len(frozen['cls'])
            path=output/f'masks_{index:02d}.npz'
            np.savez_compressed(path,raw=np.asarray(frozen['masks'],bool),refined=np.asarray(masks,bool),
                                boxes=frozen['boxes'],classes=frozen['cls'],confidence=frozen['conf'])
            paths.append({'filename':path.name,'sha256':sha(path)})
            records.append({'image_id':Path(row['image']).name,'instances':len(masks),'diagnostics':diagnostics})
    return {'training_executed':False,'sam_inference_executed':True,'images':len(records),
            'sam_calls':sum(r['diagnostics']['sam_calls'] for r in records),'records':records,
            'gt_used_for_refinement':False,'model_sha256':sha(spec['parent']),'outputs':paths}


def rankings(spec):
    manifest=json.loads(Path(spec['selection_manifest']).read_text(encoding='utf-8-sig'))
    if manifest['checkpoint_sha256']!=spec['parent_sha256']:raise ValueError('Selector parent mismatch')
    result=copy.deepcopy(manifest['selected'])
    assert set(result)==set(spec['names'][:18])
    for domain,rows in result.items():
        for row in rows:
            row['source_id']=row['source_image_id']
            if '/train/' not in str(row['image']).replace('\\','/'):raise ValueError('Mining pool is not train')
    return result


def mcl_module(spec):
    return load(Path(spec['workspace'])/'.opencode/hb19-mclv3-gl-s281-20261111/mcl.py','real_tools_original_mcl')


def mcl_mine(spec,output):
    setup(spec);module=mcl_module(spec);pools=rankings(spec)
    hard=module.mine(Path(spec['parent']),pools,spec['names'],output/'mining.json')
    data=json.loads((output/'mining.json').read_text(encoding='utf-8'))
    assert len(data['records'])==sum(len(rows) for rows in pools.values())
    return {'training_executed':False,'mining_executed':True,'cached_mining_reused':False,
            'algorithm_version':'mcl_v31_dynamic_edges_guard_recovery_boundary_v1',
            'pool_images':len(data['records']),'hard_images':sum(len(rows) for rows in hard.values()),
            'hard_by_class':{d:len(v) for d,v in hard.items()},'uses_train_only':True,
            'validation_labels_used_for_mining':False,'checkpoint_sha256':sha(spec['parent']),
            'mining_artifact':{'filename':'mining.json','sha256':sha(output/'mining.json')}}


def materializer(module):
    # Original function definitions; change only copy-vs-hardlink IO so native caches cannot touch originals.
    source=Path(module.__file__);tree=ast.parse(source.read_text(encoding='utf-8-sig'))
    definitions=[n for n in tree.body if isinstance(n,ast.FunctionDef) and n.name=='materialize']
    scope=dict(module.__dict__);scope['os']=SimpleNamespace(link=shutil.copyfile)
    exec(compile(ast.Module(body=definitions,type_ignores=[]),str(source),'exec'),scope)
    return scope['materialize']


def eval_panel(spec,checkpoint,output):
    command=[sys.executable,'-m','seed_tools.neural_runtime','evaluate','--spec',spec['_spec_path'],
             '--checkpoint',str(checkpoint),'--output',str(output)]
    log=Path(output).with_suffix('.log');log.parent.mkdir(parents=True,exist_ok=True)
    with log.open('w',encoding='utf-8') as f:
        result=subprocess.run(command,cwd=Path(__file__).resolve().parents[1],stdout=f,stderr=subprocess.STDOUT)
        f.write(f'\nEXIT={result.returncode}\n')
    if result.returncode:raise RuntimeError('Real SAM evaluation failed: '+str(log))
    data=json.loads((Path(output)/'report.json').read_text(encoding='utf-8'))
    assert data['status']=='completed' and data['checkpoint_unchanged'] and data['images']==19
    return data


def train(spec,output,smoke=False):
    root=setup(spec)
    import torch,yaml
    from ultralytics import YOLO
    import h_final_train as T
    from .algorithms.balance import Controller
    module=mcl_module(spec);pools=rankings(spec)
    mining=Path(spec['mining_input'])
    mined=json.loads(mining.read_text(encoding='utf-8'))
    assert mined['parent']==spec['parent'] and len(mined['records'])==sum(len(v) for v in pools.values())
    # Initial ranking reuse is valid only for the same immutable stage parent and CNN.
    write(output/'selection_reuse.json',{'parent_sha256':spec['parent_sha256'],
        'selection_manifest_sha256':sha(spec['selection_manifest']),'same_parent_verified':True,
        'CNN_not_retrained':True,'feature_extraction_executed':False})
    data_root=output/'data'
    for row in spec['current']:
        for kind,plural in (('image','images'),('label','labels')):
            dest=data_root/'GL'/plural/'train'/Path(row[kind]).name
            dest.parent.mkdir(parents=True,exist_ok=True);shutil.copyfile(row[kind],dest)
    panel=output/'panel'
    for row in spec['panel']:
        for kind,plural in (('image','images'),('label','labels')):
            dest=panel/plural/Path(row[kind]).name
            dest.parent.mkdir(parents=True,exist_ok=True);shutil.copyfile(row[kind],dest)
    contexts=json.loads(Path(spec['contexts']).read_text(encoding='utf-8-sig'))
    base=Controller({'names':spec['names'],'stage':'GL','current_count':len(spec['current']),
                     'capacities':{d:len(v) for d,v in pools.items()},'contexts':contexts,'enabled':True})
    controller=module.RefreshMCL(base,pools,mined['hard'],spec['names'],output/'mining')
    (output/'mining').mkdir()
    initial=eval_panel(spec,Path(spec['parent']),output/'parent_eval')
    action=controller.action(initial['metrics']['f3d_final'])
    builder=materializer(module)
    T.materialize_window=builder
    images,rows=builder(data_root,'GL',pools,action,output/'replay/window_000')
    yaml_path=output/'data.yaml'
    yaml_path.write_text(yaml.safe_dump({'path':str(output),'train':str(images),'val':str(panel/'images'),
        'names':dict(enumerate(spec['names']))},sort_keys=False),encoding='utf-8')
    config={'arm':'TOOL_A4_MCL31_ENGINEERING','stage':'GL','class_index':18,'parent':spec['parent'],
        'yaml':str(yaml_path),'stage_dir':str(output),'campaign_dir':str(output),'data_root':str(data_root),
        'ranking':pools,'initial_action':action,'initial_rows':rows,'balance':controller,
        'val_images':str(panel/'images'),'val_labels':str(panel/'labels'),'seed':202608281,
        'imgsz':640,'band':1,'feedback_interval':10,'kd_epoch_fraction':1.,'balance_b':.5,
        'coverage_rotation':False,'campaign_start_perf_counter':time.perf_counter()}
    class ToolTrainer(T.HFinalTrainer):
        def _final_feedback(self,epoch):
            checkpoint=self._export(epoch)
            report=eval_panel(spec,checkpoint,output/'evaluation'/f'e{epoch+1:03d}')
            raw,refined=report['metrics']['raw_frozen'],report['metrics']['f3d_final']
            score=refined['seen_class_macro_mask_map5095']
            if score>self.best_final_score:
                self.best_final_score,self.best_final_path,self.best_final_metrics=score,checkpoint,copy.deepcopy(refined)
            if epoch+1 in (10,20):self.balance.refresh(checkpoint,epoch+1)
            before=copy.deepcopy(self.action)
            self.action=self.balance.action(refined)
            T.append_json(output/'precision_time.jsonl',{'epoch':epoch+1,'checkpoint':str(checkpoint),
                'raw':raw,'deployed':refined,'previous_action':before,'next_action':copy.deepcopy(self.action),
                'optimizer_steps_total':self.optimizer_steps,'teacher_calls_total':self.teacher_calls})
            self.window_anchor_counts.clear();self.window_train_seconds=0.;self.eval_number+=1
    overrides=dict(model=spec['parent'],data=str(yaml_path),epochs=30,imgsz=640,batch=16,nbs=16,
        workers=2,device=0,amp=False,freeze=10,lr0=.003,lrf=.05,optimizer='SGD',warmup_epochs=0,
        momentum=.937,weight_decay=.0005,cache='ram',plots=False,save=True,val=True,patience=999,
        close_mosaic=5,seed=202608281,project=str(output),name='train',exist_ok=False,deterministic=True)
    if smoke:
        worker=ToolTrainer(h_config=config,overrides=overrides)
        try:
            worker._setup_train(1);worker._init_kd();worker._model_train()
            steps=0
            for batch in worker.train_loader:
                batch=worker.preprocess_batch(batch);loss,_=worker.model(batch);loss=loss.sum()
                assert torch.isfinite(loss)
                worker.scaler.scale(loss).backward();worker.optimizer_step();steps+=1
                if steps==2:break
            assert steps==worker.teacher_calls==2 and worker.train_loader.num_workers==2
            return {'training_executed':True,'full_training_completed':False,'optimizer_steps':steps,
                    'teacher_calls':worker.teacher_calls,'actual_workers':worker.train_loader.num_workers,
                    'replay_total':action['replay_total'],'mining_input_sha256':sha(mining),
                    'sam_inference_executed':True,'scope':'2-step smoke, not 30 epochs'}
        finally:
            if hasattr(worker,'student_capture'):worker.student_capture.detach()
            if hasattr(worker,'teacher_capture'):worker.teacher_capture.detach()
            if hasattr(worker,'model'):worker.model.criterion=None
    else:
        model=YOLO(spec['parent']);opts=dict(overrides);opts.pop('model')
        model.train(trainer=lambda **kw:ToolTrainer(h_config=config,**kw),**opts)
        summary=json.loads((output/'training_summary.json').read_text(encoding='utf-8'))
        assert summary['epochs']==30 and summary['optimizer_steps']==270 and summary['teacher_forward_calls']>0
        assert summary['teacher_state_unchanged'] and summary['teacher_buffers_unchanged']
        ledger=[json.loads(line) for line in (output/'precision_time.jsonl').read_text(encoding='utf-8').splitlines()]
        assert [x['epoch'] for x in ledger]==[10,20,30]
        assert len(controller.refresh_log)==2
        windows=[]
        for window in sorted((output/'replay').glob('window_*')):
            info=json.loads((window/'exposure_manifest.json').read_text(encoding='utf-8'))
            old=[r for r in info['rows'] if r['role']!='current']
            assert len(old)==len({r['source_id'] for r in old})==70
            windows.append({'window':window.name,'old_images':len(old),'edge_images':info['action']['edge_realized']})
        best=Path(summary['best_final_checkpoint']);fixed=output/'checkpoints/window_e030.pt'
        endpoints={}
        for name,checkpoint in [('best',best),('e30',fixed)]:
            report=eval_panel(spec,checkpoint,output/'reload'/name)
            endpoints[name]={'checkpoint_sha256':sha(checkpoint),'panel_images':19,
                'raw':report['metrics']['raw_frozen']['seen_class_macro_mask_map5095'],
                'deployed':report['metrics']['f3d_final']['seen_class_macro_mask_map5095']}
        return {'training_executed':True,'full_training_completed':True,'epochs':30,
                'optimizer_steps':summary['optimizer_steps'],'teacher_calls':summary['teacher_forward_calls'],
                'teacher_unchanged':True,'actual_workers':2,'windows':windows,'mcl_refreshes':controller.refresh_log,
                'endpoints':endpoints,'evaluation_images':19,'sam_inference_executed':True,
                'scope':'One GL engineering stage, same-parent selector reuse, 30 epochs; not full19-class chain or paper730-panel'}


def execute(spec,output):
    if spec['operation']=='sam-infer':return sam_infer(spec,output)
    if spec['operation']=='mcl-mine':return mcl_mine(spec,output)
    if spec['operation'] in ('train-smoke','train30'):return train(spec,output,spec['operation']=='train-smoke')
    raise ValueError('Unknown execution')


def main():
    import argparse
    parser=argparse.ArgumentParser();parser.add_argument('action',choices=['evaluate'])
    parser.add_argument('--spec',type=Path,required=True);parser.add_argument('--checkpoint',type=Path,required=True)
    parser.add_argument('--output',type=Path,required=True);args=parser.parse_args()
    spec=json.loads(args.spec.read_text(encoding='utf-8'))
    evaluation=evaluation_module(spec)
    panel=Path(args.output).parents[1]/'panel'
    if not panel.exists():panel=Path(spec['output'])/'panel'
    report=evaluation.evaluate(args.checkpoint,panel/'images',panel/'labels',args.output,stage='GL',
        base_imgsz=640,band=1,allow_protocol_override=True)
    assert report['status']=='completed' and report['images']==19


if __name__=='__main__':main()
