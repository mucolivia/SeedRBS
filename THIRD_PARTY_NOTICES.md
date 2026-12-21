# Third-party notices

This repository is distributed under the GNU Affero General Public License v3.0 (`LICENSE`). The components listed
below are either dependencies installed by the user, or files that are redistributed here under their own terms.

## Redistributed in this repository

| File | Origin | License |
| --- | --- | --- |
| `workspace/data/model/library/seed-rbs-19class-a4/weights/seed202608281_window_e030.pt`, `seed202608282_window_e030.pt`, `seed202608283_window_e030.pt` | trained in this study (Seed-RBS A4, 19 classes, epoch 30, seeds 202608281/202608282/202608283) | AGPL-3.0 |
| `workspace/data/model/library/seed-rbs-19class-a4/extras/cnn_model.pt` | trained in this study (A4 replay-selection CNN, seed 202608281) | AGPL-3.0 |
| `workspace/data/model/library/seed-rbs-19class-a4/extras/mobile_sam.pt` | MobileSAM (`vit_t`), ChaoningZhang/MobileSAM (Zhang et al., 2023) | Apache-2.0 (MobileSAM) |
| `public/fonts/SourceHanSansSC-subset.woff2` | Source Han Sans SC, subset | SIL Open Font License 1.1 |
| `public/fonts/seed-vision-script.woff` | subset of Zhi Mang Xing (Wei Zhimang, The ZhiMangXing Project Authors) | SIL Open Font License 1.1 — full text in `public/fonts/OFL-ZhiMangXing.txt` |
| `public/fonts/InterVariable.woff2` | Inter, Rasmus Andersson | SIL Open Font License 1.1 |

The three `window_e030.pt` checkpoints are the epoch-30 weights of the A4 arm of the 19-class main experiment — the
configuration the paper reports. Seed-RBS was developed from YOLO11n-seg; the COCO-pretrained `yolo11n-seg.pt`
starting weight is **not** redistributed in this repository.

## Dependencies installed by the user (not redistributed here)

| Component | License | Notes |
| --- | --- | --- |
| UltraLytics YOLO (`ultralytics`) | AGPL-3.0 | training, prediction, evaluation and measurement |
| `torch`, `torchvision` | BSD-3-Clause | see `requirements.txt` |
| `opencv-python` | Apache-2.0 / MIT | image I/O and mask operations |
| `numpy`, `pandas` | BSD-3-Clause | arrays and tables |
| `matplotlib` | PSF-based | Manhattan plots |
| `openpyxl` | MIT | Excel export |
| `labelme` | MIT | optional, only for the "launch desktop LabelMe" annotation mode |
| Vue 3, Vite 8, Konva, `idb`, `lucide-vue-next`, `csv-parse`, `yaml` | MIT / ISC / Apache-2.0 | front end, see `package-lock.json` |
| PLINK 1.9 (`plink.exe`) | GPL-3.0 | GWAS, user-supplied — must be placed in `bin/` or set `GWAS_PLINK` |
| GEMMA (`gemma.exe`) | GPL-3.0+ | GWAS, user-supplied — must be placed in `bin/` or set `GWAS_GEMMA` |
| DeepSeek Harness desktop application and the DeepSeek API | vendor terms | optional assistant panel; requires a user-supplied API key |
| SeedShelf (`https://seedrbs.smarttwig.cn/`) | service terms | external seed-image sharing community |

## Data

Seed images and annotations are distributed through **SeedShelf** (<https://seedrbs.smarttwig.cn/>), not in this
repository. They include photographs collected for the study and images from public datasets cited in the paper.
Genotype data (VCF) and GWAS association outputs are not redistributed. If you reuse the images, check the terms of
the original sources cited in the paper.
