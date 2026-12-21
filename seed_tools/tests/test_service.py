import copy
import tempfile
import unittest

from seed_tools.service import Service


class ServiceTests(unittest.TestCase):
    def setUp(self):
        self.folder=tempfile.TemporaryDirectory(prefix='seed-tools-')
        self.service=Service(self.folder.name)

    def tearDown(self):
        self.service.close(); self.folder.cleanup()

    def test_catalog_docs_and_four_algorithms(self):
        self.assertTrue(self.service.call('catalog_query',{})['ok'])
        for module in ('overview','replay_select','balance_update','seedsam_refine','mcl_compose'):
            self.assertTrue(self.service.call('module_help',{'module':module})['ok'])
        for tool,fixture in [('replay_select','demo-selection'),('balance_update','demo-balance'),
                             ('seedsam_refine','demo-seedsam'),('mcl_compose','demo-mcl')]:
            args={'fixture_id':fixture}
            if tool=='mcl_compose':args['version']='mcl_v31_dynamic_edges_guard_recovery_boundary_v1'
            result=self.service.call(tool,args)
            self.assertTrue(result['ok'],result)
            self.assertFalse(result['result']['training_executed'])

    def test_synchronous_job_idempotency_persistence_and_tamper(self):
        plan=self.service.call('cil_plan',{'kind':'algorithm-smoke'})['result']
        args={k:plan[k] for k in ('plan_id','plan_hash')} | {'idempotency_key':'test-key'}
        first=self.service.call('cil_submit',args)
        self.assertTrue(first['ok'],first)
        second=self.service.call('cil_submit',args)
        self.assertTrue(second['result']['duplicate'])
        self.assertEqual(first['result']['job_id'],second['result']['job_id'])
        self.service.close();self.service=Service(self.folder.name)
        status=self.service.call('job_status',{'job_id':first['result']['job_id']})['result']
        self.assertEqual(status['status'],'completed'); self.assertEqual(status['exit_code'],0)
        artifact=status['artifact']['artifact_id']
        self.assertTrue(self.service.call('artifact_verify',{'artifact_id':artifact})['ok'])
        path=self.service.root/'artifacts'/(artifact+'.json')
        path.write_text('{}')
        self.assertFalse(self.service.call('artifact_verify',{'artifact_id':artifact})['ok'])

    def test_full_training_block_and_cross_parent(self):
        args={'kind':'paper-training','arm':'A4_FULL','seed':202608281}
        plan=self.service.call('cil_plan',args)['result']
        self.assertFalse(plan['ready_to_run']); self.assertIn('ALREADY_COMPLETED',plan['blockers'])
        submit={k:plan[k] for k in ('plan_id','plan_hash')} | {'idempotency_key':'cannot-run'}
        self.assertFalse(self.service.call('cil_submit',submit)['ok'])
        self.assertFalse(self.service.call('cil_plan',args|{'parent_arm':'A1_SELECT'})['ok'])
        self.assertEqual(self.service.db.execute('SELECT count(*) FROM jobs').fetchone()[0],0)

    def test_commands_paths_and_ambiguous_version_rejected(self):
        for tool,args in [('catalog_query',{'command':'remove'}),('module_help',{'module':'../../config.json'}),
                          ('mcl_compose',{'fixture_id':'demo-mcl'}),
                          ('balance_update',{'fixture_id':'demo-balance','output_path':'../weights'}),
                          ('replay_select',{'fixture_id':'demo-selection','input':{}})]:
            self.assertFalse(self.service.call(tool,args)['ok'])

    def test_bounded_selection_and_verified_pagination(self):
        result=self.service.call('replay_select',{'fixture_id':'demo-selection'})['result']
        self.assertEqual(result['selected_total'],4)
        self.assertEqual(len(result['selected_preview']['Old']),3)
        artifact=result['full_result_artifact']['artifact_id']
        page=self.service.call('artifact_verify',{'artifact_id':artifact,'pointer':['selected','Old'],'offset':2,'limit':2})
        self.assertTrue(page['ok'],page)
        self.assertEqual(page['result']['total'],4)
        self.assertEqual(page['result']['value'][0]['rank'],2)
        self.assertFalse(self.service.call('artifact_verify',{'artifact_id':artifact,'limit':1000})['ok'])


if __name__=='__main__':unittest.main(verbosity=2)
