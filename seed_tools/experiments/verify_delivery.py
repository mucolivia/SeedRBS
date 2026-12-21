"""Read-only final source, log, and protected-input checks."""
import argparse
import hashlib
import json
from pathlib import Path
import sys
import time


def sha(path):return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def freeze(app, campaign, workspace):
    paths=list((app/'seed_tools').rglob('*.py'))+list((app/'seed_tools/docs').glob('*.md'))
    paths += [app/x for x in ('harnessBridge.js','seedToolsIntegration.js','seedToolServer.js','pilotScoring.js',
                             'seedTools.test.js','src/HarnessPanel.vue','tools/package.ps1','package.json')]
    paths += list((app/'seed_tools/experiments').glob('*.mjs'))+[app/'seed_tools/experiments/pilot.tasks.json']
    return {'time':time.strftime('%Y-%m-%d %H:%M:%S'),'files':{str(p.relative_to(app)):sha(p) for p in paths},
            'workspace':str(workspace),'note':'Frozen AFTER development repairs; not an unseen or independent benchmark.'}


def verify(app,campaign):
    record=json.loads((campaign/'final-code-manifest.json').read_text(encoding='utf-8'))
    revision_path=campaign/'verification-revision.json'
    revision=json.loads(revision_path.read_text(encoding='utf-8')) if revision_path.exists() else {}
    for name,expected in record['files'].items():
        current=sha(app/name)
        if Path(name).as_posix()=='seed_tools/experiments/verify_delivery.py' and current!=expected:
            assert revision.get('before_sha256')==expected and revision.get('after_sha256')==current,('Unregistered verifier revision',name)
        else:
            assert current==expected,('Code changed during frozen validation',name)
    original=json.loads((campaign/'provenance.json').read_text(encoding='utf-8'))
    root=Path(record['workspace'])
    for name,expected in original['source_sha256'].items():
        assert sha(root/name)==expected,('Protected historical source changed',name)
    for key in ('checkpoint','image','label'):
        assert sha(original[key])==original[key+'_sha256'],('Protected input changed',key)
    home=app/'.opencode/harness-tools-validation-20261114'
    legacy_missing=[]
    for filename in ('core.state.json','pilot.state.json','final.state.json','closeout.state.json'):
        path=home/filename
        if not path.exists():continue
        state=json.loads(path.read_text(encoding='utf-8-sig'))
        for key,item in state['experiments'].items():
            if key in ('F20-VERIFY','C03-VERIFY'):continue
            assert item['status']=='passed',(filename,key,item['status'])
            log=Path(item['log']).read_text(encoding='utf-8',errors='replace')
            if not any(line.strip()=='EXIT=0' for line in log.splitlines()):
                # Preserve old logs. npm.cmd used without CALL exits the batch before EXIT.
                # These exact legacy runs have the runner's captured process exit and result.
                assert key in ('T10-REGRESSION','T11-BUILD','F08-REGRESSION','F09-BUILD'),('Missing terminal exit',key)
                result=json.loads((Path(item['log']).parent/'result.json').read_text(encoding='utf-8-sig'))
                assert result['exit']==0 and result['status']=='passed'
                legacy_missing.append({'id':key,'evidence':'runner captured process exit=0; original log has no EXIT marker'})
    if legacy_missing:
        closeout=json.loads((home/'closeout.state.json').read_text(encoding='utf-8-sig'))
        for key in ('C01-REGRESSION','C02-BUILD'):
            item=closeout['experiments'][key]
            assert item['status']=='passed'
            assert 'EXIT=0' in Path(item['log']).read_text(encoding='utf-8')
    print(json.dumps({'status':'passed','source_files_checked':len(record['files']),
        'protected_source_files_checked':len(original['source_sha256']),
        'protected_model_and_input_unchanged':True,'current_tasks_closed':True,
        'legacy_missing_exit_markers_disclosed':legacy_missing,
        'verifier_audit_only_revision':bool(revision)}))
    print('DELIVERY VERIFY PASS')


def main():
    parser=argparse.ArgumentParser();parser.add_argument('mode',choices=['freeze','verify'])
    parser.add_argument('--campaign',type=Path,required=True);parser.add_argument('--workspace',type=Path)
    args=parser.parse_args();app=Path.cwd();campaign=args.campaign.resolve()
    if args.mode=='freeze':
        value=freeze(app,campaign,args.workspace.resolve())
        with (campaign/'final-code-manifest.json').open('x',encoding='utf-8') as stream:
            json.dump(value,stream,ensure_ascii=False,indent=2)
        print('CODE FROZEN',len(value['files']))
    else:verify(app,campaign)


if __name__=='__main__':main()
