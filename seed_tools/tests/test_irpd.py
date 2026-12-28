"""Check the actual gradient path, denominator, instance IDs and feedback boundaries."""
import unittest
import torch
from torch import nn

from seed_tools.algorithms import balance, irpd


class TestIRPD(unittest.TestCase):
    def test_per_image_instances_and_new_class_exclusion(self):
        ids = torch.tensor([0, 1, 0])
        masks = irpd.expand_overlap_masks(torch.tensor([[[1, 1], [2, 2]], [[1, 1], [1, 1]]]), ids)
        self.assertEqual(masks.sum((1, 2)).tolist(), [2, 4, 2])
        student = torch.zeros(2, 1, 2, 2, requires_grad=True)
        teacher = torch.arange(8.).reshape(2, 1, 2, 2).requires_grad_()
        options = dict(old_classes=(0, 1), lambda_per_class={'0': 30., '1': 60.}, min_region_pixels=2)
        loss, diag = irpd.instance_region_proto_kl(student, teacher, masks, ids, torch.tensor([0, 2, 2]), **options)
        loss.backward()
        self.assertEqual(diag['per_class_count'], {'0': 1})
        self.assertAlmostEqual(float(loss.detach()), 15 * diag['per_class_raw_kl']['0'], places=6)
        self.assertIsNone(teacher.grad)
        self.assertGreater(float(student.grad[0, :, 0].abs().sum()), 0)
        self.assertEqual(float(student.grad[0, :, 1].abs().sum() + student.grad[1].abs().sum()), 0)

    def test_controller_changes_next_gradient_not_teacher_or_budget(self):
        class Head(nn.Module):
            def __init__(self):
                super().__init__()
                self.proto = nn.Conv2d(1, 1, 1, bias=False)

            def forward(self, x):
                return self.proto(x)

        class Segmenter(nn.Module):
            def __init__(self, weight):
                super().__init__()
                self.model = nn.Sequential(Head())
                self.model[0].proto.weight.data.fill_(weight)
                self.criterion = lambda pred, batch: (pred.sum().expand(4) * 0, None)

            def forward(self, x):
                return self.model(x)

        ctrl = balance.Controller(dict(names=['A', 'B'], stage='B', current_count=12, capacities={'A': 80}))
        def feedback(ap95):
            return {'per_class': {c: {'mAP50-95': .8, 'AP95': ap95} for c in ['A', 'B']}}
        first = ctrl.action(feedback(.9))
        second = ctrl.action(feedback(.7))
        self.assertEqual([a['replay_total'] for a in (first, second)], [70, 70])
        student, teacher = Segmenter(0.), Segmenter(1.)
        batch = dict(img=torch.arange(4.).reshape(1, 1, 2, 2), masks=torch.ones(1, 2, 2),
                     cls=torch.zeros(1), batch_idx=torch.zeros(1))
        kd = irpd.DistilledCriterion(student, teacher, [0], first)
        self.addCleanup(kd.close)
        def gradient(action):
            kd.set_action(action)
            loss, _ = student.criterion(student(batch['img']), batch)
            return torch.autograd.grad(loss.sum(), next(student.parameters()))[0]
        g = gradient(first)
        self.assertGreater(float(g.abs().sum()), 0)
        torch.testing.assert_close(gradient(second), 2 * g)
        batch['cls'].fill_(1)
        self.assertEqual(float(gradient(second).abs().sum()), 0.)
        batch['cls'].zero_()
        self.assertEqual(float(gradient({'lambda_by_class': {'0': 0}}).abs().sum()), 0.)
        self.assertEqual(kd.teacher_calls, 2)
        self.assertFalse(teacher.training)
        self.assertTrue(all(p.grad is None and not p.requires_grad for p in teacher.parameters()))

    def test_off_cannot_restore_nonzero_coefficients(self):
        settings = dict(names=['Foo', 'Bar'], stage='Bar', current_count=150, capacities={'Foo': 90}, enabled=False)
        with self.assertRaises(ValueError):
            balance.Controller(dict(**settings, lambda0=30))
        fixed = balance.Controller(settings).action()
        self.assertEqual(fixed['lambda_by_class'], {'0': 0})
        self.assertEqual(fixed['replay_total'], 75)
