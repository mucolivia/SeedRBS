"""Registered, approved GPU jobs executed through experiment-runner/Task Scheduler.

The LLM supplies IDs and hashes, never commands, paths, epochs, or credentials.
Task launch reservations are shared across all conversations in one campaign DB.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import time

APP = Path(__file__).resolve().parents[1]


def sha(path):
    h=hashlib.sha256()
    with Path(path).open('rb') as f:
        for block in iter(lambda:f.read(1024*1024),b''):h.update(block)
    return h.hexdigest()


def load_registry():
    path=Path(os.environ.get('SEED_TOOLS_REGISTRY') or APP/'seed-tools.registry.local.json').resolve()
    # A missing local registry is the normal state of a fresh checkout: the catalog and the
    # CPU algorithms do not need it. Only registered GPU tasks and registered inputs do, and
    # those already fail with an explicit message.
    if not path.is_file():
        return path,{}
    return path,json.loads(path.read_text(encoding='utf-8-sig'))


def description():
    _,registry=load_registry()
    return [{'task_id':name,'operation':row['operation'],'approval':row['approval'],
             'spec_sha256':row['spec_sha256'],'scope':row['scope']} for name,row in registry.get('executions',{}).items()]


def resolve_task(task_id, operation=None):
    _,registry=load_registry()
    row=registry.get('executions',{}).get(task_id)
    if not row or not re.fullmatch(r'[A-Za-z0-9_-]{1,64}',task_id):
        raise ValueError('Unknown registered execution task')
    if operation and row['operation']!=operation:raise ValueError('Wrong task operation')
    if row.get('approval')!='user-authorized-once':raise ValueError('Task not preauthorized')
    spec_path=Path(row['spec_path']).resolve()
    if not spec_path.is_relative_to(APP/'output') or sha(spec_path)!=row['spec_sha256']:
        raise ValueError('Task specification changed/outside owned output')
    spec=json.loads(spec_path.read_text(encoding='utf-8-sig'))
    if spec['task_id']!=task_id or spec['operation']!=row['operation']:
        raise ValueError('Task identity mismatch')
    if spec['operation'] not in ('sam-infer','mcl-mine','train-smoke','train30'):
        raise ValueError('Unsupported real operation')
    out=Path(spec['output']).resolve()
    if not out.is_relative_to(APP/'output') or out==APP/'output':raise ValueError('Owned fresh output required')
    control=Path(row['control']).resolve()
    if not control.is_relative_to(APP/'.opencode'):raise ValueError('Owned runner control directory required')
    for key in ('runner','list'):
        if sha(row[key])!=row[key+'_sha256']:raise ValueError('Runner/list changed')
    return row,spec


def job_state(row,spec):
    state_path=Path(row['state'])
    entry=json.loads(state_path.read_text(encoding='utf-8-sig')).get('experiments',{}).get(spec['task_id'],{}) if state_path.exists() else {}
    log=Path(entry['log']) if entry.get('log') else None
    exit_code=None
    if log and log.exists():
        text=log.read_text(encoding='utf-8',errors='replace')
        markers=re.findall(r'(?m)^EXIT=(-?\d+)\s*$',text)
        if markers:exit_code=int(markers[-1])
    summary_path=Path(spec['output'])/'result.json'
    result=json.loads(summary_path.read_text(encoding='utf-8')) if summary_path.exists() else None
    status='pending'
    if exit_code is not None:
        status='completed' if exit_code==0 and result and result.get('status')=='completed' else 'failed'
    elif entry.get('status') in ('running','passed','failed','killed','timeout'):
        # Never report passed without the terminal log marker and real summary.
        status='running' if entry['status'] in ('running','passed') else entry['status']
    elif log:status='running'
    return {'task_id':spec['task_id'],'operation':spec['operation'],'status':status,'exit_code':exit_code,
            'runner_status':entry.get('status','pending'),'log':str(log) if log else None,
            'task_scheduler':entry.get('task'), 'progress':result if status=='completed' else None,
            'training_executed':bool(result and result.get('training_executed')),
            'not_paper_replication':True,'output':spec['output']}


def status(task_id):
    row,spec=resolve_task(task_id)
    return job_state(row,spec)


def submit(task_id, expected_hash, operation=None):
    row,spec=resolve_task(task_id,operation)
    if row['spec_sha256']!=expected_hash:raise ValueError('PLAN_CHANGED: stale spec hash')
    campaign=Path(spec['campaign'])
    db=sqlite3.connect(campaign/'execution.sqlite3',timeout=30,isolation_level=None)
    db.execute('CREATE TABLE IF NOT EXISTS submissions (task TEXT PRIMARY KEY, created REAL, state TEXT)')
    try:
        db.execute('BEGIN IMMEDIATE')
        existing=db.execute('SELECT state FROM submissions WHERE task=?',(task_id,)).fetchone()
        if existing:
            db.execute('COMMIT')
            return {**job_state(row,spec),'duplicate':True,'reservation':existing[0]}
        for active in db.execute('SELECT task FROM submissions').fetchall():
            if status(active[0])['status'] not in ('completed','failed','killed','timeout'):
                raise ValueError('GPU_BUSY: another registered job is active; no parallel heavy jobs')
        for dependency in spec.get('dependencies',[]):
            if status(dependency)['status']!='completed':raise ValueError('DEPENDENCY_NOT_COMPLETE: '+dependency)
        if Path(spec['output']).exists():raise ValueError('Output already exists; preserve partial job and inspect before retry')
        db.execute('INSERT INTO submissions VALUES (?,?,?)',(task_id,time.time(),'launching'))
        db.execute('COMMIT')
        # Only this fixed runner command is executed. Its command list is admin hash-pinned.
        command=['powershell','-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',row['runner'],
                 '-ListFile',row['list'],'-StateFile',row['state'],'-RunsDir',row['runs'],'-Id',task_id,
                 '-Detached','-NoWait']
        proc=subprocess.run(command,cwd=APP,capture_output=True,timeout=45)
        (campaign/(task_id+'-launch.log')).write_bytes(proc.stdout+proc.stderr+b'\nEXIT='+str(proc.returncode).encode()+b'\n')
        if proc.returncode:raise RuntimeError('Task Scheduler launch failed; inspect protected launch log')
        db.execute('UPDATE submissions SET state=? WHERE task=?',('submitted',task_id))
        return {**job_state(row,spec),'duplicate':False,'submitted':True,'execution_backend':'scheduled-GPU',
                'note':'Submission is not completion. Poll neural_status and require terminal EXIT plus verified artifacts.'}
    except BaseException:
        if db.in_transaction:db.execute('ROLLBACK')
        raise
    finally:db.close()


def verify_inputs(spec):
    for filename,expected in spec['protected_files'].items():
        if sha(filename)!=expected:raise ValueError('Protected file changed: '+filename)
    for record in spec['pool']+spec['current']+spec['panel']:
        for kind in ('image','label'):
            if sha(record[kind])!=record[kind+'_sha256']:raise ValueError('Protected dataset changed')


def resources():
    import psutil
    if psutil.virtual_memory().available<9.5*2**30:raise RuntimeError('RESOURCE_GATE: need 9.5GiB free RAM')
    if psutil.disk_usage(str(APP)).free<6*2**30:raise RuntimeError('RESOURCE_GATE: need 6GiB free disk')
    import torch
    if not torch.cuda.is_available() or torch.cuda.mem_get_info()[0]<8*2**30:
        raise RuntimeError('RESOURCE_GATE: need CUDA and 8GiB free VRAM; do not kill other tasks')


def main():
    import argparse,traceback
    parser=argparse.ArgumentParser();parser.add_argument('--spec',type=Path,required=True)
    parser.add_argument('--registry',type=Path)
    args=parser.parse_args()
    if args.registry:
        if not args.registry.resolve().is_relative_to(APP/'output'):raise ValueError('Local approved registry required')
        os.environ['SEED_TOOLS_REGISTRY']=str(args.registry.resolve())
    spec=json.loads(args.spec.read_text(encoding='utf-8'))
    row,pinned=resolve_task(spec['task_id']);assert pinned==spec
    verify_inputs(spec);resources()
    output=Path(spec['output']);output.mkdir(parents=True,exist_ok=False)
    from . import neural_runtime
    try:
        result=neural_runtime.execute(spec,output)
        verify_inputs(spec)
        result.update(status='completed',task_id=spec['task_id'],operation=spec['operation'],
                      protected_inputs_unchanged=True,not_paper_replication=True)
        (output/'result.json').write_text(json.dumps(result,ensure_ascii=False,indent=2,allow_nan=False),encoding='utf-8')
        print(json.dumps(result,ensure_ascii=True));print('REAL TOOL JOB PASS',flush=True)
    except Exception as error:
        (output/'failure.json').write_text(json.dumps({'error':str(error),'traceback':traceback.format_exc()}),encoding='utf-8')
        raise


if __name__=='__main__':main()
