"""Read-only registered protocol. No frozen training manifest is written here."""
from .algorithms.seedsam_config import A4

NAMES = ['Bitter Gourd', 'Bottle Gourd', 'Corn', 'Cucumber', 'Hyacinth Bean',
         'Malabar Spinach', 'Okra', 'Papaya', 'Pea', 'Pumpkin', 'Ribbed Gourd',
         'Snake Gourd', 'Sponge Gourd', 'String Bean', 'Wax Gourd', 'FQ', 'HL', 'HG', 'GL']
ARMS = {name: dict(selector=True, balance=i >= 2, irpd=i >= 2, f3d=i >= 3, mcl=i >= 4)
        for i, name in enumerate(['A1_SELECT', 'A2_BALANCE', 'A3_F3D', 'A4_FULL'], 1)}
PROTOCOL = {'id': 'hb19-last4-floor70-20261110', 'names': NAMES, 'arms': ARMS,
            'epochs_per_stage': 30, 'early_stopping': False, 'imgsz': A4.base_imgsz, 'f3d_band_px': A4.band_px,
            'replay_ratio_min_max': [.5, .5], 'minimum_replay': 70,
            'seeds': [202608281, 202608282, 202608283],
            'stage_transfer': 'own-arm best at e10/e20/e30; report fixed e30 separately',
            'historical_campaign_completed': True, 'training_submission_enabled': False}
