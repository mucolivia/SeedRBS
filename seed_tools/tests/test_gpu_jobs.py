import hashlib
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from types import SimpleNamespace

from seed_tools import gpu_jobs
from seed_tools.service import Service


class GpuSafetyTests(unittest.TestCase):
    def test_resource_probe_passes_string_path_on_windows(self):
        with patch('psutil.virtual_memory',return_value=SimpleNamespace(available=16*2**30)),\
             patch('psutil.disk_usage',return_value=SimpleNamespace(free=50*2**30)) as disk,\
             patch('torch.cuda.is_available',return_value=True),\
             patch('torch.cuda.mem_get_info',return_value=(12*2**30,16*2**30)):
            gpu_jobs.resources()
            self.assertIsInstance(disk.call_args.args[0],str)

    def test_unknown_gpu_tasks_cannot_launch(self):
        with tempfile.TemporaryDirectory() as directory:
            registry=Path(directory)/'registry.json';registry.write_text('{"executions":{}}')
            with patch.dict(os.environ,{'SEED_TOOLS_REGISTRY':str(registry)}):
                for tool in ('seedsam_infer','mcl_mine'):
                    service=Service(Path(directory)/tool)
                    with patch('seed_tools.gpu_jobs.subprocess.run') as spawn:
                        value=service.call(tool,{'task_id':'../../train','spec_sha256':'bad'})
                        self.assertFalse(value['ok']);spawn.assert_not_called()
                    service.close()

    def test_cross_operation_and_stale_hash_rejected_before_launch(self):
        with patch('seed_tools.gpu_jobs.resolve_task',return_value=({'spec_sha256':'valid'},{'operation':'sam-infer'})):
            with patch('seed_tools.gpu_jobs.subprocess.run') as spawn:
                with self.assertRaisesRegex(ValueError,'PLAN_CHANGED'):gpu_jobs.submit('SAM','invalid')
                spawn.assert_not_called()

    def test_missing_terminal_marker_not_passed(self):
        with tempfile.TemporaryDirectory() as directory:
            folder=Path(directory);log=folder/'stdout.log';log.write_text('REAL TOOL JOB PASS\n')
            state=folder/'state.json';state.write_text(json.dumps({'experiments':{'TASK':{'status':'passed','log':str(log)}}}))
            (folder/'result.json').write_text('{"status":"completed"}')
            value=gpu_jobs.job_state({'state':str(state)},{'task_id':'TASK','operation':'sam-infer','output':str(folder)})
            self.assertNotEqual(value['status'],'completed');self.assertIsNone(value['exit_code'])

    def test_plan_binding_no_epoch_override_and_no_cpu_fallback(self):
        with tempfile.TemporaryDirectory() as directory:
            service=Service(directory)
            with patch('seed_tools.gpu_jobs.resolve_task',return_value=({'spec_sha256':'pin','operation':'train30',
                'approval':'user-authorized-once','scope':'engineering'},{'operation':'train30'})):
                result=service.call('cil_plan',{'kind':'registered-gpu','task_id':'TRAIN'})
                self.assertTrue(result['ok']);self.assertEqual(result['result']['epochs'],30)
                bad=service.call('cil_plan',{'kind':'registered-gpu','task_id':'TRAIN','epochs':1})
                self.assertFalse(bad['ok'])
            service.close()


if __name__=='__main__':unittest.main(verbosity=2)
