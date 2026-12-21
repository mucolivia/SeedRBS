# Third-party notices

This repository is distributed under the GNU Affero General Public License v3.0 (`LICENSE`). The components listed
below are either dependencies installed by the user, or files that are redistributed here under their own terms.

## Redistributed in this repository

| File | Origin | License |
| --- | --- | --- |
| `workspace/data/model/library/yolo11n-seg__empty-baseline/weights/yolo11n-seg.pt` | COCO-pretrained YOLO11n-seg weight published by Ultralytics (SHA-256 `55ed65c56c91713d23e8402371c6c49a6fd84f257f7dce452e8d70e41dcbe152`) | AGPL-3.0 (Ultralytics) |
| `public/fonts/SourceHanSansSC-subset.woff2` | Source Han Sans SC, subset | SIL Open Font License 1.1 |
| `public/fonts/seed-vision-script.woff` | subset of Zhi Mang Xing (Wei Zhimang, The ZhiMangXing Project Authors) | SIL Open Font License 1.1 — full text in `public/fonts/OFL-ZhiMangXing.txt` |
| `public/fonts/InterVariable.woff2` | Inter, Rasmus Andersson | SIL Open Font License 1.1 |

The bundled weight is the empty (COCO) baseline used as the starting point of the single-class experiment. It is not a
model trained in this study.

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

The `workspace/` data archive distributed through Zenodo contains seed images collected for the study and images from
public datasets cited in the paper. Genotype data (VCF) and GWAS association outputs are not redistributed. If you
reuse the archive, check the terms of the original image sources cited in the paper.
