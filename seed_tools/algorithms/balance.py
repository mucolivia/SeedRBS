"""WholeBalance/FixedBalance with the explicit 20261110 replay floor overlay."""
import copy

VERSION = "wholebalance_matched_floor70_20261110"
KD_SEMANTICS = 'd7a_oldclass_instance_roi_spatial_mean_v1'


def allocate(total, scores, capacities, routes):
    result={d:0 for d in scores}
    total=min(int(total),sum(capacities.values()))
    for domain in scores:
        if sum(result.values())<total and capacities[domain]:
            result[domain]+=1
    while sum(result.values())<total:
        eligible=[d for d in scores if result[d]<capacities[d]]
        if not eligible:break
        domain=max(eligible,key=lambda d:(scores[d]/(1+result[d]),-routes.index(d)))
        result[domain]+=1
    return result


def replay_budget(current_count, old_count, minimum=70):
    if type(minimum) is not int or minimum < 70:
        raise ValueError('Replay minimum must be at least 70')
    return max(minimum, old_count, round(current_count * .5)) if old_count else 0


class Controller:
    def __init__(self, payload):
        self.routes = list(payload['names'])
        self.stage = payload['stage']
        if len(set(self.routes)) != len(self.routes) or self.stage not in self.routes:
            raise ValueError('Unique global class mapping and valid stage required')
        self.domains = self.routes[:self.routes.index(self.stage)]
        self.current_count = payload['current_count']
        if type(self.current_count) is not int or self.current_count < 1:
            raise ValueError('Positive current training count required')
        self.capacities = payload['capacities']
        if set(self.capacities) != set(self.domains) or any(type(n) is not int or n < 1 for n in self.capacities.values()):
            raise ValueError('Exactly the old-class candidate capacities are required')
        self.contexts = payload.get('contexts', {})
        self.enabled = payload.get('enabled', True)
        self.minimum = payload.get('replay_minimum', 70)
        self.paper_pair = payload.get('paper_pair', True)
        initial = float(payload.get('lambda0', 30. if self.enabled else 0.))
        if not 0 <= initial <= 100 or (not self.enabled and initial != 0):
            raise ValueError('Balance off requires lambda0=0; otherwise lambda0 must be in [0,100]')
        identity = {k: payload[k] for k in ('names', 'stage', 'current_count', 'capacities')}
        identity['enabled'] = self.enabled
        if self.enabled and initial != 30.:
            identity['lambda0'] = initial
        if self.minimum != 70 or not self.paper_pair:
            identity.update(replay_minimum=self.minimum, paper_pair=self.paper_pair)
        self.identity = identity
        state = copy.deepcopy(payload.get('state') or {})
        if state and state.get('identity') != identity:
            raise ValueError('Controller state belongs to a different stage/configuration')
        self.lambdas = state.get('lambdas', {str(self.routes.index(d)): initial
                                             for d in self.domains})
        if set(self.lambdas) != {str(self.routes.index(d)) for d in self.domains}:
            raise ValueError('Incomplete lambda state')
        if any(not 0 <= v <= 100 for v in self.lambdas.values()) or (not self.enabled and any(self.lambdas.values())):
            raise ValueError('Invalid lambda or Balance-off nonzero lambda')
        self.reference = state.get('reference')
        self.previous = state.get('previous')
        self.revision = state.get('revision', 0)
        self.fixed = state.get('fixed_action')

    def action(self, metrics=None):
        if self.fixed is not None and not self.enabled:
            return copy.deepcopy(self.fixed)
        reasons=[]
        scores={d:1. for d in self.domains}
        if metrics:
            per_class=metrics['per_class']
            bootstrap = (self.previous is None and self.stage in metrics.get('not_measured', [])
                         and metrics.get('source') == 'parent_checkpoint_evaluated_on_current_stage_panel')
            for d in self.domains + ([] if bootstrap else [self.stage]):
                if not isinstance(per_class.get(d), dict) or any(
                        not isinstance(per_class[d].get(m), (int, float)) or not 0 <= per_class[d][m] <= 1
                        for m in ('mAP50-95','AP95')):
                    raise ValueError('Complete 0..1 per-class feedback required')
            if self.reference is None:self.reference=copy.deepcopy(per_class)
            losses={d:max(0.,self.reference[d]['mAP50-95']-per_class[d]['mAP50-95'])
                    for d in self.domains}
            for domain in self.domains:
                for metric in ('mAP50-95','AP95'):
                    self.reference[domain][metric]=max(self.reference[domain][metric],per_class[domain][metric])
            for domain in self.domains:
                structure=self.contexts.get(domain,{}).get('prediction',[0.,0.,0.])
                small=max(0.,min(1.,float(structure[2])))
                scores[domain]=1.+10*losses[domain]+.25*small
                if self.paper_pair and self.stage=='HG' and domain=='HL':scores[domain]*=1.2
            worst=max(losses.values(),default=0.)
            new_ap=None if bootstrap else per_class[self.stage]['mAP50-95']
            # In this protocol ratio min=max=.5: quota/lambda adapt, NOT total ratio.
            if worst>.01:
                reasons.append('old_domain_drop_increase_total_replay')
            elif self.previous and worst<.003 and new_ap>.75:
                reasons.append('old_domains_stable_reduce_exposure_cost')
            if self.previous:
                previous=self.previous['per_class']
                for domain in self.domains:
                    cls=str(self.routes.index(domain))
                    boundary_drop=previous[domain]['AP95']-per_class[domain]['AP95']
                    if boundary_drop>.015 and new_ap>.6:
                        self.lambdas[cls]=min(100.,max(30.,self.lambdas[cls]*2))
                        reasons.append(domain+':boundary_drop_try_more_KD')
                    if new_ap<.5 and worst<.005:
                        self.lambdas[cls]=max(0.,self.lambdas[cls]/2)
                        if self.lambdas[cls]<3:self.lambdas[cls]=0.
                        reasons.append(domain+':new_learning_priority_reduce_KD')
            self.previous=copy.deepcopy(metrics)
        else:
            reasons.append('bootstrap_whole_replay_ratio_0.5_nonzero_D7A_candidate')
        count=replay_budget(self.current_count, len(self.domains), self.minimum)
        if sum(self.capacities.values()) < count:
            raise ValueError('INSUFFICIENT_CAPACITY: no silent replay underfill')
        quotas=allocate(count,scores,self.capacities,self.routes)
        self.revision+=1
        action={'schema':'h_final_whole_action_v1','revision':self.revision,
                'stage':self.stage,'current_count':self.current_count,
                'replay_total':sum(quotas.values()),'replay_ratio':sum(quotas.values())/self.current_count,
                'domain_quotas':quotas,'lambda_by_class':dict(self.lambdas),
                'lambda_semantics_id':KD_SEMANTICS,'reasons':reasons,
                'selection_algorithm':'h_b7_p4_cnn_poincare_diversity_v1',
                'PIR_enabled':False,'roi_margin':1}
        if not self.enabled:
            action['controller']='fixed_no_feedback'
            action['reasons']=['fixed_schedule_no_feedback']
            self.fixed=copy.deepcopy(action)
        return action

    def state(self):
        return copy.deepcopy({'schema': VERSION, 'identity': self.identity, 'lambdas': self.lambdas,
                              'reference': self.reference, 'previous': self.previous,
                              'revision': self.revision, 'fixed_action': self.fixed})


def update(payload):
    controller = Controller(payload)
    action = controller.action(payload.get('metrics'))
    return {'algorithm_version': VERSION, 'action': action, 'state': controller.state(),
            'teacher_required': bool(payload.get('enabled', True) and any(action['lambda_by_class'].values())),
            'matched_ratio': .5, 'controller_reason_strings_are_historical': True}
