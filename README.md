# Seed-RBS · Seed Vision Lab

Replication code and application platform for

> **Continual Seed Instance Segmentation with Few Annotations for High-Precision and High-Throughput Phenotyping**
> (submitted to *Artificial Intelligence in Agriculture*)

**Seed-RBS** is a class-incremental instance-segmentation framework for ordinary RGB images of seeds. Built on
YOLO11n-seg, it learns new seed classes from a handful of annotations without forgetting the old ones: replay images
are selected in three similarity spaces, replay quotas and instance-region prototype distillation are balanced
dynamically (Balance), masks are refined by fusing two probability sources (SeedSAM), and misclassified regions are
coordinated at the boundary (MCL).

**Seed Vision Lab** is the accompanying web application that turns the method into a working pipeline:

| Workspace | What it does |
| --- | --- |
| Annotation and curation | trace seed contours online, import and review LabelMe annotations, browse the shared seed library |
| Dataset construction | pair images with annotations, normalise class ids, split train/val/test |
| Model library and incremental update | register weights, run the incremental chain, compare runs |
| Phenotyping | per-seed size, shape, colour and texture traits plus sample-level summaries (trait definitions in the paper) |
| GWAS | link phenotypes to genotypes through PLINK and GEMMA (linear mixed model) |

Two supporting pieces ship with it: **HARNESS**, a task-specific assistant that maps natural-language instructions to
workspace skills and external programs, and **SeedShelf** (`https://seedrbs.smarttwig.cn/`), the seed-image sharing
community the application can search and upload to.

## Repository layout

| Path | Contents |
| --- | --- |
| `src/` | Vue 3 single-page front end (workbenches, panels, i18n, styles) |
| `*.js` (repository root) | server-side API middleware mounted by `vite.config.js`: training, prediction, measurement, dataset building, GWAS, SeedShelf bridge, HARNESS bridge |
| `*.py` (repository root) | training, prediction, evaluation and measurement scripts invoked by the API |
| `seed_tools/` | algorithm library (`selection.py`, `balance.py`, `seedsam.py`, `mcl.py`), the tool service and Python tests |
| `harness/skills/*/SKILL.md` | the five HARNESS workspace skills (written in Chinese) |
| `tools/` | development and verification utilities, packaging script (`package.ps1`), absolute-path audit |
| `public/` | images, fonts (OFL) and demo samples |
| `workspace/data/model/library/yolo11n-seg__empty-baseline/` | COCO-pretrained YOLO11n-seg baseline weight (5.9 MB) used as the starting point of the single-class experiment |

`workspace/` is otherwise **not tracked here** — the data archive is distributed separately (see
[Data availability](#data-availability)). `dist/`, `bin/`, `config.json` and analysis output directories are also
ignored; the front end is built locally (`npm run build`) and the GWAS binaries are supplied by the user.

## Requirements

| Item | Requirement |
| --- | --- |
| Node.js | `^20.19.0` or `>=22.12.0` (required by Vite 8) |
| Python | 3.10 – 3.12 with `torch` and `ultralytics` (see `requirements.txt`, or `environment-standalone.yml`) |
| GPU | NVIDIA GPU with 8 GB VRAM or more is recommended; the interface opens without one, but training, prediction, measurement and GWAS need it |
| GWAS binaries | PLINK 1.9 (`plink.exe`) and GEMMA (`gemma.exe`). **Not bundled**: place them in `bin/` or set `GWAS_PLINK` / `GWAS_GEMMA` |
| HARNESS assistant | **optional** — needs the DeepSeek Harness desktop app and your own DeepSeek API key; see [HARNESS assistant](#harness-assistant--when-it-works). Everything else works without it |

## Getting started

```bash
git clone https://github.com/mucolivia/SeedRBS.git
cd SeedRBS
npm install
python -m pip install -r requirements.txt
```

```bash
# 1. configuration: copy the template and point `python` at your interpreter
cp config.example.json config.json          # Windows: copy config.example.json config.json
# 2. data: download the data archive (see Data availability) and extract it at the repository root,
#    so that ./workspace/data/... exists
# 3. run
npm run dev                                  # http://127.0.0.1:5178
```

`npm run dev` serves the front end and the API from the same Vite middleware (hot reload). `npm run build` followed by
`npm run start` runs the same API in preview mode, so no second backend process is needed. On Windows, `启动.cmd`
checks the configuration, installs `node_modules` if missing, builds the front end if `dist/index.html` is missing,
then starts the server.

Check the environment before clicking anything:

```bash
curl http://127.0.0.1:5178/api/environment
```

Every check carries `ok` and, when it fails, a `hint` that names the setting to fix.

## Data availability

| Item | Where |
| --- | --- |
| `workspace/` data archive (about 13 GB): registered datasets, labelled samples, the bundled baseline weight, the trained weights and historical experiment snapshots, phenotype input tables and result tables | Zenodo, DOI `10.5281/zenodo.XXXXXXXXX` *(to be minted)* |
| Public seed-image library (browse and download without an account) | SeedShelf — <https://seedrbs.smarttwig.cn/> |
| Genotype data (VCF) and GWAS association outputs | **not redistributed** — the GWAS workspace accepts the user's own VCF files and phenotype tables |
| COCO-pretrained YOLO11n-seg baseline weight | this repository: `workspace/data/model/library/yolo11n-seg__empty-baseline/` |

Extract the archive at the repository root so that the data root the application expects (`./workspace`) exists.

## Configuration

`config.example.json` is the template; `config.json` is yours and is git-ignored.

| Key | Meaning |
| --- | --- |
| `dataRoot` | data root (`workspace` by default); it must contain `data/` and `.opencode/` |
| `python` | shared Python interpreter for training, prediction, evaluation, measurement and GWAS. Empty means auto-detect (conda `envs/yolo`, conda base, `python` on `PATH`) |
| `pythonPaths` | optional per-task overrides (`train`, `predict`, `test`, `measure`, `gwas`) |
| `port`, `host` | server address; keep `127.0.0.1` — the API middleware only answers same-origin local requests |
| `harness` | provider, model, reasoning effort, **your own API key**, and optional path to the DeepSeek Harness desktop app |
| `seedshelf` | SeedShelf origin and request timeout |

Environment variables override the configuration file (all are optional):

| Variable | Meaning |
| --- | --- |
| `SEEDS_CONFIG` | path to `config.json` |
| `SEEDS_WORKSPACE_ROOT` | data root, overrides `dataRoot` |
| `YOLO_TRAIN_PYTHON`, `YOLO_PREDICT_PYTHON`, `YOLO_TEST_PYTHON`, `GL_MEASURE_PYTHON`, `GWAS_PYTHON`, `LABELME_PYTHON` | per-task Python interpreter |
| `YOLO_ULTRALYTICS_PATH` | a local checkout of the Ultralytics source used instead of the installed package |
| `SEEDS_STRICT_A3_START` | starting weight for the strict A3 stage (defaults to the bundled COCO baseline) |
| `GWAS_PLINK`, `GWAS_GEMMA` | PLINK and GEMMA binaries |
| `DEEPSEEK_API_KEY`, `SEEDS_HARNESS_*` | HARNESS assistant provider, model, executable and permissions |
| `SEEDSHELF_ORIGIN`, `SEEDSHELF_TIMEOUT_MS` | SeedShelf origin and timeout |
| `SEED_TOOLS_PYTHON`, `SEED_TOOLS_REGISTRY`, `SEED_TOOLS_OUTPUT` | tool service interpreter, registry and output directory |

## HARNESS assistant — when it works

HARNESS is the assistant panel on the right of the interface. **This repository ships the client side only** — the
panel, the bridge and the five workspace skills. The runtime is not redistributed here, so the panel works only when
**both** of the following are present on the machine running the application:

| Requirement | Why | Where to get it |
| --- | --- | --- |
| the **DeepSeek Harness desktop application** installed (an Electron app, ~1 GB) | the application spawns it as its local agent runtime | not bundled here; install it yourself and, if it is not in a default location, point `harness.home` (or `SEEDS_HARNESS_HOME`) at its install root — the bridge looks for `resources/app.asar` inside it |
| **your own DeepSeek API key** | the only supported route is the official API key route (`provider: deepseek-official`); there is no free/logged-in-account route | `harness.apiKey` in `config.json`, or the `DEEPSEEK_API_KEY` environment variable (takes precedence), or the panel's own settings |

With **either** of the two missing the panel reports it explicitly — `未找到 DeepSeek Harness 安装目录…` when the desktop
app is absent, a yellow hint when the API key is absent — and **nothing else is affected**: annotation, dataset
construction, dataset and model management, training, prediction, phenotyping and GWAS all work without HARNESS.

Config, wording and troubleshooting of the panel are documented in `HARNESS_SETUP.md` (Chinese). The five skills under
`harness/skills/` encode each workspace's input requirements, execution order and error-handling rules; they are written
in Chinese, as is the assistant's user-facing text.

The assistant is optional: nothing in the application depends on it. Set nothing and simply ignore the panel.

## Reproducibility notes

- The original 19-class training YAMLs, the frozen development validation panel and the parent weights required to
  rerun the whole incremental chain are not part of the archive. The archive carries
  `hb19_paper19_20261109` (train/val source images of the 19-class sequence) and
  `hb19_test4_155_20261202` (the 155-image held-out test panel of the last four classes).
- The Python environment is not bundled; recreate it from `requirements.txt` or `environment-standalone.yml` and point
  `config.json` at it.
- Paths recorded inside the historical training receipts (`training_summary.json`) refer to the machine that produced
  them and are not valid elsewhere; locate weights through the stage's `checkpoints/` directory instead.

## Tests

```bash
python -m unittest discover -s seed_tools/tests -t .     # algorithm and tool-service tests
python -m unittest measure_prediction_test                  # root-level Python test modules (also: evaluate_model_test, evaluate_stage_test, shape_metrics_test, scale_bar_test, plot_phenotype_grade_test)
```

The JavaScript test suite of the development repository is not part of this release snapshot: `npm test` (`node --test`)
finds no test files here and exits with a non-zero code. Only the Python tests above are included.

## Documentation

The user and setup documents are in Chinese:

| File | Contents |
| --- | --- |
| `README.zh-CN.md` | Chinese README (data layout, model library and sample library rules) |
| `安装说明.md` | installation and first run |
| `STANDALONE.md` | copying a single folder and running it elsewhere |
| `交付说明.md` | packaging and delivery from the recipient's point of view |
| `HARNESS_SETUP.md` | HARNESS assistant setup |
| `SEEDSHELF_SETUP.md` | SeedShelf setup |
| `harness/skills/*/SKILL.md` | the five HARNESS workspace skills |
| `seed_tools/docs/*.md` | algorithm notes for selection, Balance, SeedSAM and MCL |

## License

This repository is licensed under the **GNU Affero General Public License v3.0** (`LICENSE`) — the same license as
Ultralytics YOLO, on which the training and inference code depends. Third-party components, including the bundled
COCO-pretrained weight and the fonts, are listed in `THIRD_PARTY_NOTICES.md`.

## Citation

Citation metadata is in `CITATION.cff`. If you use this code or the data archive, please cite the paper above and the
archived release DOIs (code and dataset) once they are minted.
