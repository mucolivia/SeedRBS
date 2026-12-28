"""SeedSAM settings shared by the A4 predictor, training feedback and evaluation."""
from dataclasses import dataclass
from hashlib import sha256
import json
from pathlib import Path


@dataclass(frozen=True)
class MaskProfile:
    profile: str
    base_imgsz: int
    band_px: int
    region_margin_px: int
    sam_fallback_iou: float
    soft_threshold: float
    t_keep: float
    t_add: float
    max_modify_ratio: float


A4_PATH = Path(__file__).with_name('seedsam_a4_1px.json')
_raw = A4_PATH.read_bytes()
A4_SHA256 = sha256(_raw).hexdigest()
if A4_SHA256 != 'c31dd4cd58c0d9a1331dad90fc30cbb107daf34fcf24d3e0f824a230545ededf':
    raise ValueError(f'A4 mask profile SHA-256 mismatch: {A4_PATH}')
A4 = MaskProfile(**json.loads(_raw))
if (A4.profile, A4.base_imgsz, A4.band_px) != ('SeedSAM-A4-640-1px', 640, 1):
    raise ValueError(f'Expected the 640 / 1 px A4 profile in {A4_PATH}')
