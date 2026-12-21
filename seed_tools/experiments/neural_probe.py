"""One real image, existing checkpoint: feature extraction, SAM/F3d, and MCL difficulty.

This is an explicit LOCAL experiment adapter, not an unrestricted MCP tool.
Never trains or writes any historical directory. Stores all outputs in campaign.
"""
import argparse
import contextlib
import importlib.util
import json
import os
from pathlib import Path
import sys
import time

from .prepare import sha,write
from seed_tools.protocol import NAMES
from seed_tools.algorithms.mcl import instance_difficulty
from seed_tools.tests.test_algorithms import definitions


def main():
    parser=argparse.ArgumentParser();parser.add_argument('--campaign',type=Path,required=True)
    parser.add_argument('--workspace',type=Path,required=True)
    args=parser.parse_args();out=args.campaign.resolve();root=args.workspace.resolve()
    provenance=json.loads((out/'provenance.json').read_text(encoding='utf-8'))
    checkpoint=Path(provenance['checkpoint']);image=Path(provenance['image']);label=Path(provenance['label'])
    for key,path in [('checkpoint',checkpoint),('image',image),('label',label)]:
        assert sha(path)==provenance[key+'_sha256'],key+' changed'
    import ctypes
    class Memory(ctypes.Structure):
        _fields_=[('length',ctypes.c_ulong),('load',ctypes.c_ulong)]+[(k,ctypes.c_ulonglong) for k in
           ['total_phys','avail_phys','total_page','avail_page','total_virtual','avail_virtual','extended']]
    if os.name=='nt':
        status=Memory();status.length=ctypes.sizeof(status);ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status))
        if status.avail_phys < 9.5*1024**3:raise RuntimeError('RESOURCE_GATE: need 9.5 GiB free RAM; other jobs are not killed')
    os.environ['H_CLASSES']=','.join(NAMES);os.environ['YOLO_AUTOINSTALL']='false'
    import torch
    torch.set_num_threads(1)
    if not torch.cuda.is_available():raise RuntimeError('CUDA unavailable for registered real neural probe')
    if torch.cuda.mem_get_info()[0]<8*1024**3:raise RuntimeError('RESOURCE_GATE: need 8 GiB free VRAM')
    h=root/'过程结果/CIL_20260910/h_series'
    sys.path[:0]=[str(h),str(h.parent),str(h.parent/'g_series')]
    import h_final_eval as evaluation
    from ultralytics import SAM,YOLO
    route=importlib.util.spec_from_file_location('probe_semantic_route',root/'.opencode/hb19-last4-floor70-exec-20261110/semantic_route.py')
    route_module=importlib.util.module_from_spec(route);route.loader.exec_module(route_module)
    evaluation.configure_protocol(640,1);route_module.install(evaluation,NAMES)
    sam_path=evaluation.common.WEIGHT_PATH;sam_before=sha(sam_path)
    assert sam_before==evaluation.common.EXPECTED_WEIGHT_SHA
    evaluation.load_recipe(evaluation.CONFIG,allow_override=True)
    started=time.perf_counter()
    with torch.inference_mode(),evaluation.evaluation_state(checkpoint) as capture:
        engine=evaluation.NativeSoftSeg('0',capture)
        sam=SAM(str(sam_path))
        pixels=evaluation.f02.read_image(image)
        frozen,masks,diagnostics=evaluation.refine_image(pixels,engine,sam,'0')
        assert len(masks)==len(frozen['cls'])>0,'Need at least one real candidate'
        raw_ids={k:frozen[k].tolist() for k in ('boxes','cls','conf')}
    from build_similarity_memory import p4_feature
    model=YOLO(str(checkpoint))
    with torch.inference_mode():feature=p4_feature(model,image,label,'0')
    assert len(feature)>0 and __import__('numpy').isfinite(feature).all()
    # Mining score uses TRAIN GT only, AFTER inference; classification output is never rewritten.
    truths=[]
    for line in label.read_text(encoding='utf-8-sig').splitlines():
        if not line.strip():continue
        v=list(map(float,line.split()));xs=v[1::2];ys=v[2::2]
        truths.append((int(v[0]),[min(xs),min(ys),max(xs),max(ys)]))
    height,width=pixels.shape[:2]
    boxes=(frozen['boxes']/[width,height,width,height]).tolist()
    difficulty=instance_difficulty(truths,boxes,frozen['cls'].tolist(),frozen['conf'].tolist(),NAMES)
    original=definitions(root/'.opencode/hb19-mclv3-gl-s281-20261111/mcl.py',
        ['iou','instance_difficulty'],{'Counter':__import__('collections').Counter,'BOUNDARY_BAND':(.5,.75)})
    assert difficulty==original['instance_difficulty'](truths,boxes,frozen['cls'].tolist(),frozen['conf'].tolist(),NAMES)
    for key,path in [('checkpoint',checkpoint),('image',image),('label',label)]:assert sha(path)==provenance[key+'_sha256']
    assert sha(sam_path)==sam_before
    artifact=out/('neural-'+time.strftime('%H%M%S')+'.npz')
    __import__('numpy').savez_compressed(artifact,masks=__import__('numpy').asarray(masks,dtype=bool),p4=feature)
    report={'status':'passed','execution_backend':'real-GPU-inference','images':1,'training_executed':False,
        'sam_inference_executed':True,'feature_extraction_executed':True,'p4_dimensions':len(feature),
        'candidates':raw_ids,'diagnostics':diagnostics,'instance_difficulty':difficulty,
        'gt_used_for_refinement':False,'train_gt_used_only_for_feature_pooling_and_mining':True,
        'immutable_inputs_unchanged':True,'artifact_sha256':sha(artifact),'seconds':time.perf_counter()-started,
        'limits':'One existing model/image; no new CNN training, full feature-pool rebuild, or training success-rate claim'}
    write(out/('neural-report-'+time.strftime('%H%M%S')+'.json'),report)
    print(json.dumps(report,ensure_ascii=True));print('NEURAL PROBE PASS')


if __name__=='__main__':main()
