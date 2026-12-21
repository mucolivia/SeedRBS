"""Local bounded tool service with durable calls, plans, jobs, and artifacts.

No caller-supplied paths, code, commands, or training writes are accepted by MCP.
Inline inputs are numeric/data-only. Admin-registered JSON inputs are hash pinned.
"""
import hashlib
import json
import math
import os
from pathlib import Path
import re
import sqlite3
import time
import uuid

from . import __version__
from .protocol import PROTOCOL, ARMS
from .samples import SAMPLES, get as sample

APP = Path(__file__).resolve().parents[1]
ALGORITHM_TOOLS = ('replay_select', 'balance_update', 'seedsam_refine', 'mcl_compose')
VERSIONS = {'replay_select': ['h_b7_p4_cnn_poincare_diversity_v1'],
            'balance_update': ['wholebalance_matched_floor70_20261110'],
            'seedsam_refine': ['f3d_semantic_hg_band1_20261110'],
            'mcl_compose': ['mcl_legacy_round_20261110', 'mcl_v31_dynamic_edges_guard_recovery_boundary_v1']}
DOCS = {'overview': 'README.md','execution':'execution.md', 'replay_select': 'selection.md', 'balance_update': 'balance.md',
        'seedsam_refine': 'seedsam.md', 'mcl_compose': 'mcl.md'}
SAFE_ID = re.compile(r'^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$')


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False)


def digest(value):
    return hashlib.sha256(canonical(value).encode('utf-8')).hexdigest()


def validate_json(value, depth=0):
    if depth > 24:
        raise ValueError('Input nesting exceeds 24')
    if isinstance(value, float) and not math.isfinite(value):
        raise ValueError('Nonfinite JSON number')
    if isinstance(value, str) and len(value) > 120_000:
        raise ValueError('Oversized string')
    if isinstance(value, dict):
        if len(value) > 3000:
            raise ValueError('Oversized object')
        for key, item in value.items():
            if key.lower() in {'command', 'shell', 'eval', 'exec', 'output_path', 'code'}:
                raise ValueError('Commands, code, and output paths are not accepted')
            validate_json(item, depth+1)
    elif isinstance(value, list):
        if len(value) > 10000:
            raise ValueError('Oversized array')
        for item in value:
            validate_json(item, depth+1)


class Service:
    def __init__(self, root=None):
        self.root = Path(root or os.environ.get('SEED_TOOLS_OUTPUT') or APP/'output/seed-tools').resolve()
        self.root.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(self.root/'state.sqlite3', timeout=30, isolation_level=None)
        self.db.execute('PRAGMA journal_mode=WAL')
        self.db.execute('CREATE TABLE IF NOT EXISTS calls (id TEXT PRIMARY KEY, ts REAL, tool TEXT, args TEXT, response TEXT)')
        self.db.execute('CREATE TABLE IF NOT EXISTS plans (id TEXT PRIMARY KEY, hash TEXT, body TEXT)')
        self.db.execute('CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, key TEXT UNIQUE, plan TEXT, status TEXT, result TEXT)')
        self.db.execute('CREATE TABLE IF NOT EXISTS artifacts (id TEXT PRIMARY KEY, path TEXT, sha TEXT, job TEXT)')

    def close(self):
        self.db.close()

    def catalog(self):
        registry_path = Path(os.environ.get('SEED_TOOLS_REGISTRY') or APP/'seed-tools.registry.local.json')
        registered = json.loads(registry_path.read_text(encoding='utf-8-sig')) if registry_path.is_file() else {}
        from .gpu_jobs import description
        return {'package_version': __version__, 'algorithms': VERSIONS,
                'fixtures': [{'id': k, 'tool': v[0], 'synthetic': True} for k, v in SAMPLES.items()],
                'registered_inputs': [{'artifact_id': k, 'tool': v['tool']} for k,v in registered.get('inputs',{}).items()],
                'registered_runs': list(registered.get('runs',{})),
                'protocol': PROTOCOL, 'execution_backends': ['cpu-algorithm', 'read-only-history'],
                'registered_gpu_tasks': description(),
                'unsupported': ['unregistered-training', 'arbitrary-GPU-paths', 'historical-campaign-restart'],
                'note': 'Cached decision/ranking tools execute real cores, not neural feature extraction or training.'}

    def resolve_input(self, tool, args):
        present = [key for key in ('fixture_id', 'artifact_id', 'input') if key in args]
        if len(present) != 1:
            raise ValueError('Provide exactly one of fixture_id, artifact_id, input')
        if 'fixture_id' in args:
            return sample(args['fixture_id'], tool), {'kind': 'synthetic', 'id': args['fixture_id']}
        if 'input' in args:
            if not isinstance(args['input'], dict):
                raise ValueError('input must be an object')
            return args['input'], {'kind': 'inline', 'sha256': digest(args['input'])}
        key = args['artifact_id']
        if not isinstance(key, str) or not SAFE_ID.fullmatch(key):
            raise ValueError('Invalid registered input ID')
        registry_path = Path(os.environ.get('SEED_TOOLS_REGISTRY') or APP/'seed-tools.registry.local.json')
        registry = json.loads(registry_path.read_text(encoding='utf-8-sig'))
        item = registry.get('inputs', {}).get(key)
        if not item or item['tool'] != tool:
            raise ValueError('Unknown/wrong-module registered input')
        path = (registry_path.parent/item['path']).resolve()
        if path.stat().st_size > 16*1024*1024:
            raise ValueError('Registered input exceeds 16 MiB')
        raw = path.read_bytes()
        if hashlib.sha256(raw).hexdigest() != item['sha256']:
            raise ValueError('Registered input changed')
        payload = json.loads(raw.decode('utf-8-sig'))
        validate_json(payload)
        return payload, {'kind': 'registered', 'id': key, 'sha256': item['sha256'],
                         'provenance': item.get('provenance', {})}

    def algorithm(self, tool, args):
        if set(args) - {'fixture_id', 'artifact_id', 'input', 'version'}:
            raise ValueError('Unknown algorithm argument')
        payload, source = self.resolve_input(tool, args)
        version = args.get('version')
        if version is None and tool == 'mcl_compose':
            raise ValueError('MCL version must be explicit: historical A4 and v3.1 are distinct')
        version = version or VERSIONS[tool][0]
        if version not in VERSIONS[tool]:
            raise ValueError('Unsupported algorithm version')
        if tool == 'replay_select':
            from .algorithms.selection import select
            result = select(payload)
        elif tool == 'balance_update':
            from .algorithms.balance import update
            result = update(payload)
        elif tool == 'seedsam_refine':
            from .algorithms.seedsam import refine
            result = refine(payload)
        else:
            from .algorithms.mcl import compose
            result = compose(payload, version)
        return {**result, 'input_source': source, 'input_sha256': digest(payload),
                'execution_backend': 'cpu-algorithm', 'training_executed': False}

    def artifact(self, value, job=None):
        raw = (canonical(value)+'\n').encode('utf-8')
        sha = hashlib.sha256(raw).hexdigest()
        key = 'artifact-' + uuid.uuid4().hex
        folder = self.root/'artifacts'
        folder.mkdir(exist_ok=True)
        path = folder/(key+'.json')
        with path.open('xb') as f:
            f.write(raw)
        self.db.execute('INSERT INTO artifacts VALUES (?,?,?,?)', (key, str(path.relative_to(self.root)), sha, job))
        return {'artifact_id': key, 'sha256': sha, 'bytes': len(raw)}

    def read_artifact(self, key):
        row = self.db.execute('SELECT path,sha FROM artifacts WHERE id=?', (key,)).fetchone()
        if not row:
            raise ValueError('Unknown output artifact')
        path = (self.root/row[0]).resolve()
        if not path.is_relative_to(self.root) or not path.is_file() or path.is_symlink():
            raise ValueError('Invalid artifact location')
        raw = path.read_bytes()
        if hashlib.sha256(raw).hexdigest() != row[1]:
            raise ValueError('Artifact hash mismatch')
        return json.loads(raw), row[1]

    def present(self, tool, result):
        """Keep complete data in verified artifacts, never send unbounded lists to an LLM."""
        if tool == 'replay_select':
            output = self.artifact(result)
            self.read_artifact(output['artifact_id'])
            metadata = {k:v for k,v in result.items() if k != 'selected'}
            return {**metadata, 'selected_total': sum(len(v) for v in result['selected'].values()),
                    'selected_counts': {d:len(v) for d,v in result['selected'].items()},
                    'selected_preview': {d:[{k:row[k] for k in ('id','rank','selection_lane')}
                                            for row in rows[:3]] for d,rows in result['selected'].items()},
                    'preview_is_not_full_list': True, 'full_result_artifact': output}
        if tool != 'artifact_verify' and len(canonical(result).encode('utf-8')) > 12_000:
            output = self.artifact(result)
            metadata = {k:v for k,v in result.items() if k in ('algorithm_version','mode','candidate_count',
                        'training_executed','sam_inference_executed','input_source','input_sha256','execution_backend')}
            return {**metadata, 'full_result_artifact': output, 'large_result_stored': True,
                    'note': 'Use artifact_verify with a JSON pointer and bounded page to inspect details.'}
        return result

    def verify(self, args):
        if 'artifact_id' not in args or set(args) - {'artifact_id','pointer','offset','limit'}:
            raise ValueError('artifact_id required; optional pointer, offset, limit')
        value, sha = self.read_artifact(args['artifact_id'])
        pointer = args.get('pointer', [])
        if not isinstance(pointer,list) or len(pointer)>12 or any(not isinstance(x,str) for x in pointer):
            raise ValueError('pointer must be at most 12 JSON object keys')
        for key in pointer:
            if not isinstance(value,dict) or key not in value:
                raise ValueError('Unknown JSON pointer')
            value = value[key]
        start, limit = args.get('offset',0), args.get('limit',3)
        if type(start) is not int or start<0 or type(limit) is not int or not 1<=limit<=5:
            raise ValueError('offset>=0 and limit 1..5 required')
        base = {'verified':True, 'artifact_id':args['artifact_id'], 'sha256':sha, 'pointer':pointer}
        if isinstance(value,list):
            page=value[start:start+limit]
            if len(canonical(page).encode('utf-8'))>8000:
                return {**base,'total':len(value),'value_omitted':True,'reason':'Page too large; read a smaller field with a local client.'}
            return {**base,'total':len(value),'offset':start,'limit':limit,'value':page,'has_more':start+limit<len(value)}
        if len(canonical(value).encode('utf-8')) > 8000:
            return {**base,'value_omitted':True,'keys':list(value)[:100] if isinstance(value,dict) else [],
                    'reason':'Verified entire file; specify pointer to a field for bounded inspection.'}
        return {**base,'value':value}

    def plan(self, args):
        if set(args) - {'kind', 'arm', 'seed', 'start_stage', 'parent_arm', 'parent_seed', 'protocol_id','task_id'}:
            raise ValueError('Unknown plan argument')
        kind = args.get('kind', 'algorithm-smoke')
        if kind not in ('algorithm-smoke', 'paper-training','registered-gpu'):
            raise ValueError('Unsupported plan kind')
        if kind=='registered-gpu':
            if set(args)!={'kind','task_id'}:raise ValueError('registered-gpu accepts only kind and task_id')
            from .gpu_jobs import resolve_task
            row,spec=resolve_task(args['task_id'])
            body={'kind':kind,'task_id':args['task_id'],'status':'planned','ready_to_run':True,
                  'spec_sha256':row['spec_sha256'],'operation':row['operation'],'approval':row['approval'],
                  'scope':row['scope'],'epochs':30 if spec['operation']=='train30' else None,
                  'training_executed':False,'note':'Approved new engineering job; NOT the protected paper campaign.'}
        elif kind == 'paper-training':
            if args.get('protocol_id', PROTOCOL['id']) != PROTOCOL['id']:
                raise ValueError('Unknown protocol')
            arm, seed = args.get('arm'), args.get('seed')
            if arm not in ARMS or seed not in PROTOCOL['seeds']:
                raise ValueError('Registered A1..A4 and seed required; A0 is an independent reference')
            if args.get('parent_arm', arm) != arm or args.get('parent_seed', seed) != seed:
                raise ValueError('CROSS_PARENT: own-arm own-seed parent required')
            if args.get('start_stage', 15) not in (15, 16, 17, 18):
                raise ValueError('Only the registered suffix is represented here')
            body = {'kind': kind, 'status': 'blocked', 'ready_to_run': False,
                    'blockers': ['ALREADY_COMPLETED', 'FULL_TRAINING_SUBMIT_NOT_ENABLED'],
                    'effective_config': {**PROTOCOL, 'arm': arm, 'seed': seed, 'modules': ARMS[arm]},
                    'reason': 'Historical frozen campaign is protected; no passed experiment is rerun.'}
        else:
            if set(args) - {'kind'}:
                raise ValueError('Smoke plan does not accept training overrides')
            body = {'kind': kind, 'status': 'planned', 'ready_to_run': True,
                    'execution_backend': 'cpu-algorithm', 'training_executed': False,
                    'approval_policy': 'preauthorized-bounded-synthetic-cpu-only',
                    'operations': [{'tool': t, 'fixture_id': f,
                                    **({'version': VERSIONS[t][-1]} if t == 'mcl_compose' else {})}
                                   for f, (t, _) in SAMPLES.items() if f != 'demo-mcl-legacy']}
        hash_value = digest(body)
        key = 'plan-' + hash_value[:24]
        self.db.execute('INSERT OR IGNORE INTO plans VALUES (?,?,?)', (key, hash_value, canonical(body)))
        return {**body, 'plan_id': key, 'plan_hash': hash_value}

    def submit(self, args):
        if set(args) != {'plan_id','plan_hash','idempotency_key'}:
            raise ValueError('Exact plan_id, plan_hash, idempotency_key required')
        key = args['idempotency_key']
        if not isinstance(key, str) or not SAFE_ID.fullmatch(key):
            raise ValueError('Invalid idempotency key')
        row = self.db.execute('SELECT hash,body FROM plans WHERE id=?', (args['plan_id'],)).fetchone()
        if not row or row[0] != args['plan_hash']:
            raise ValueError('PLAN_CHANGED: unknown/stale plan hash')
        plan = json.loads(row[1])
        if plan['kind']=='registered-gpu':
            from .gpu_jobs import submit
            result=submit(plan['task_id'],plan['spec_sha256'])
            return {**result,'job_id':'gpu:'+plan['task_id']}
        if not plan['ready_to_run'] or plan['kind'] != 'algorithm-smoke':
            raise ValueError('NOT_AUTHORIZED: only bounded CPU smoke can be submitted')
        job = 'job-' + uuid.uuid4().hex
        self.db.execute('BEGIN IMMEDIATE')
        try:
            old = self.db.execute('SELECT id,plan FROM jobs WHERE key=?', (key,)).fetchone()
            if old:
                if old[1] != args['plan_id']:
                    raise ValueError('Idempotency key was used for another plan')
                self.db.execute('COMMIT')
                return {**self.status({'job_id': old[0]}), 'duplicate': True}
            self.db.execute('INSERT INTO jobs VALUES (?,?,?,?,?)', (job,key,args['plan_id'],'running',None))
            self.db.execute('COMMIT')
        except BaseException:
            if self.db.in_transaction:
                self.db.execute('ROLLBACK')
            raise
        folder = self.root/'jobs'/job
        folder.mkdir(parents=True)
        log = folder/'stdout.log'
        exit_code = 1
        result = None
        try:
            values = {}
            for op in plan['operations']:
                tool = op['tool']
                values[tool] = self.algorithm(tool, {k:v for k,v in op.items() if k != 'tool'})
                with log.open('a', encoding='utf-8') as stream:
                    stream.write(tool+' completed\n')
            output = self.artifact(values, job)
            self.read_artifact(output['artifact_id'])
            result = {'exit_code': 0, 'artifact': output, 'verified': True,
                      'training_executed': False, 'execution_backend': 'cpu-algorithm'}
            exit_code = 0
            return_value = {'job_id': job, 'status': 'completed', 'duplicate': False, **result}
            return return_value
        except Exception as e:
            result = {'exit_code': 1, 'error': str(e), 'verified': False}
            raise
        finally:
            self.db.execute('UPDATE jobs SET status=?,result=? WHERE id=?',
                            ('completed' if exit_code == 0 else 'failed', canonical(result),job))
            with log.open('a', encoding='utf-8') as stream:
                stream.write(f'EXIT={exit_code}\n')

    def status(self, args):
        if set(args) != {'job_id'}:
            raise ValueError('job_id required')
        if isinstance(args['job_id'],str) and args['job_id'].startswith('gpu:'):
            from .gpu_jobs import status
            result=status(args['job_id'][4:])
            if result['status']=='completed':
                artifact=self.artifact(result['progress'],args['job_id'])
                self.read_artifact(artifact['artifact_id'])
                result={**result,'artifact':artifact,'verified':True}
            return {**result,'job_id':args['job_id']}
        row = self.db.execute('SELECT status,result FROM jobs WHERE id=?', (args['job_id'],)).fetchone()
        if not row:
            raise ValueError('Unknown job')
        return {'job_id': args['job_id'], 'status': row[0], **(json.loads(row[1]) if row[1] else {}),
                'note': 'If interrupted during running, inspect the job log; never automatically resubmit.'}

    def metrics(self, args):
        # Strictly read the selected lane in registered completed.json; no metric alias guessing.
        if set(args) != {'run_id', 'endpoint', 'lane'}:
            raise ValueError('run_id, endpoint and lane are required')
        if args['endpoint'] not in ('best','e30') or args['lane'] not in ('raw','deployed'):
            raise ValueError('Explicit best/e30 and raw/deployed required')
        registry_path = Path(os.environ.get('SEED_TOOLS_REGISTRY') or APP/'seed-tools.registry.local.json')
        registry = json.loads(registry_path.read_text(encoding='utf-8-sig'))
        item = registry.get('runs', {}).get(args['run_id'])
        if not item:
            raise ValueError('Unknown registered run')
        path = (registry_path.parent/item['path']).resolve()
        raw = path.read_bytes()
        if hashlib.sha256(raw).hexdigest() != item['sha256']:
            raise ValueError('Registered run changed')
        source = json.loads(raw.decode('utf-8-sig'))
        # JSON pointers are registered by the administrator after inspecting the source.
        pointer = item['pointers'][args['endpoint']][args['lane']]
        value = source
        for key in pointer:
            value = value[key]
        return {'run_id': args['run_id'], 'endpoint': args['endpoint'], 'lane': args['lane'],
                'value': value, 'unit': item['unit'], 'source_sha256': item['sha256'],
                'source_pointer': pointer, 'provenance': item.get('provenance', {})}

    def dispatch(self, tool, args):
        if tool in ('seedsam_infer','mcl_mine'):
            if set(args)!={'task_id','spec_sha256'}:raise ValueError('Exact task_id and spec_sha256 required')
            from .gpu_jobs import submit
            result=submit(args['task_id'],args['spec_sha256'],'sam-infer' if tool=='seedsam_infer' else 'mcl-mine')
            return {**result,'job_id':'gpu:'+args['task_id']}
        if tool in ALGORITHM_TOOLS:
            return self.algorithm(tool, args)
        if tool == 'catalog_query':
            if args:
                raise ValueError('catalog_query takes no arguments')
            return self.catalog()
        if tool == 'module_help':
            if set(args) != {'module'} or args['module'] not in DOCS:
                raise ValueError('Choose overview or an algorithm tool name')
            return {'module': args['module'], 'markdown': (APP/'seed_tools/docs'/DOCS[args['module']]).read_text(encoding='utf-8')}
        if tool == 'cil_plan':
            return self.plan(args)
        if tool == 'cil_submit':
            return self.submit(args)
        if tool == 'job_status':
            return self.status(args)
        if tool == 'artifact_verify':
            return self.verify(args)
        if tool == 'metrics_read':
            return self.metrics(args)
        raise ValueError('Unknown tool: ' + str(tool))

    def call(self, tool, args):
        key = 'call-' + uuid.uuid4().hex
        started = time.time()
        try:
            if not isinstance(args, dict):
                raise ValueError('Tool arguments must be an object')
            validate_json(args)
            if len(canonical(args).encode('utf-8')) > 4*1024*1024:
                raise ValueError('Inline arguments exceed 4 MiB')
            result = self.present(tool, self.dispatch(tool, args))
            response = {'ok': True, 'trace_id': key, 'result': result}
        except Exception as e:
            response = {'ok': False, 'trace_id': key, 'error': {'type': type(e).__name__, 'message': str(e)}}
        response['elapsed_seconds'] = round(time.time()-started, 6)
        # Credentials never belong in these data-only tool inputs. Persist complete numeric results.
        try:
            saved_args = canonical(args)
        except (ValueError, TypeError):
            saved_args = canonical({'invalid_json_input': True})
        self.db.execute('INSERT INTO calls VALUES (?,?,?,?,?)',
                        (key, started, str(tool), saved_args, canonical(response)))
        return response
