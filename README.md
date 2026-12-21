# Seed-RBS · Seed Vision Lab

Application, algorithm modules, and trained checkpoints accompanying

> **Seed-RBS: Class-Incremental Instance Segmentation for High-Throughput Seed Phenotyping**

**Seed-RBS** is a class-incremental instance-segmentation framework for ordinary RGB images of seeds. Built on
YOLO11n-seg, it learns new seed classes from few annotations and reduces forgetting of old classes. Replay selection
combines P4 foreground features with a CNN-based structural distance in Poincaré space. Balance adjusts class replay
quotas and instance-region prototype distillation weights. SeedSAM refines masks using two sources of foreground
evidence, and MCL prioritizes hard examples within the replay budget.

The repository includes the final checkpoints and application source. The original incremental training chain and
the paper's exact evaluation cannot be rerun from this checkout alone. See [Reproducibility notes](#reproducibility-notes).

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
| `workspace/data/model/library/seed-rbs-19class-a4/` | the paper's main model: Seed-RBS A4 (MCL full system), 19 classes, e30 — three seed checkpoints plus the selection CNN and the MobileSAM backend |

`workspace/` is otherwise **not tracked here**: the seed images and annotations are in
[SeedShelf](https://seedrbs.smarttwig.cn/), and the exact splits used in the paper are available on reasonable request
(see [Data availability](#data-availability)). `dist/`, `bin/`, `config.json` and analysis output directories are also
ignored; the front end is built locally (`npm run build`) and the GWAS binaries are supplied by the user.

## Requirements

| Item | Requirement |
| --- | --- |
| Node.js | `^20.19.0` or `>=22.12.0` (required by Vite 8) |
| Python | 3.10 – 3.12 with `torch` and `ultralytics` (see `requirements.txt`, or `environment-standalone.yml`) |
| GPU | An NVIDIA GPU with at least 8 GB VRAM is recommended for training and accelerated prediction. Measurement from existing masks and the PLINK/GEMMA pipeline do not require a GPU |
| GWAS binaries | PLINK 1.9 (`plink.exe`) and GEMMA (`gemma.exe`). **Not bundled**: place them in `bin/` or set `GWAS_PLINK` / `GWAS_GEMMA` |
| Seed images and annotations | **not bundled** — browse and download them from SeedShelf (<https://seedrbs.smarttwig.cn/>); see [Data availability](#data-availability) |
| COCO YOLO11n-seg starting weight | **not bundled** — only the strict A3 training entry needs it; supply it yourself (see [Data availability](#data-availability)) |
| HARNESS assistant | Requires the DeepSeek Harness desktop app and a user-supplied DeepSeek API key. The GWAS page delegates runs through HARNESS; the underlying GWAS pipeline API can be used independently |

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
# 2. data: download the seed images and annotations you need from SeedShelf
#    (https://seedrbs.smarttwig.cn/) and put them under ./workspace/data/... ; the
#    paper's main model is already in the repository (workspace/data/model/library/...)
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
| Publicly shared seed images and annotations | **SeedShelf** — <https://seedrbs.smarttwig.cn/>. The public specimen library is not the frozen study dataset. See the paper's cited sources for the public datasets used for evaluation |
| The exact train/validation splits and the 155-image held-out test panel used in the paper (`hb19_paper19_20261109`, `hb19_test4_155_20261202`), and the complete training archive | **available from the corresponding author on reasonable request** |
| The paper's main model — Seed-RBS A4 (MCL full system), 19 classes, e30, three seeds, plus its selection CNN and MobileSAM backend | **this repository**: `workspace/data/model/library/seed-rbs-19class-a4/` |
| Raw genotype files (VCF) and complete GWAS association outputs | Not included in this repository. The paper reports the cabbage results in Section 4.5, Fig. 9, and Tables S9a–S9e. The GWAS workspace accepts the user's own VCF and phenotype table |
| COCO-pretrained YOLO11n-seg starting weight (only needed by the strict A3 training entry) | not bundled; supply `yolo11n-seg.pt` yourself (drop it in the data root or set `SEEDS_STRICT_A3_START`) |

## The bundled model

The repository ships `workspace/data/model/library/seed-rbs-19class-a4/`:

| File | Size | What it is |
| --- | --- | --- |
| `weights/seed202608281_window_e030.pt` | 5.76 MB | Seed-RBS A4, 19 classes, epoch 30, seed 202608281 |
| `weights/seed202608282_window_e030.pt` | 5.76 MB | same, seed 202608282 |
| `weights/seed202608283_window_e030.pt` | 5.76 MB | same, seed 202608283 |
| `extras/cnn_model.pt` | 0.07 MB | the A4 replay-selection CNN (seed 202608281) |
| `extras/mobile_sam.pt` | 38.84 MB | MobileSAM, the fixed backend of SeedSAM |

Seed-RBS was **developed from YOLO11n-seg** (Ultralytics); the three checkpoints above are the epoch-30 weights of
the A4 arm of the 19-class main experiment, trained at image size 640. The Seed-RBS row in Table 2 and Table S7
reports **three-run means**. The four baseline rows each represent seed 202608281. The selection CNN was only
saved for seed 202608281; the other
two seeds are not paired with one.

The application's standard **Predict** action exports native YOLO masks. The paper's A4 mask metrics use SeedSAM
refinement; loading an A4 checkpoint alone does not enable it. `tools/evaluate_seedsam.py` provides an approximate
comparison with the bundled MobileSAM weights, rather than the paper's frozen evaluator. It uses a different ROI
inference procedure and evaluation implementation.

What is *not* in the repository: the COCO-pretrained `yolo11n-seg.pt` starting weight. The strict A3 training entry
locks its starting point to that weight by SHA-256, so without it that one entry stops with an explicit message; every
other entry (prediction, measurement, GWAS, ordinary training) is unaffected.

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
| `SEEDS_STRICT_A3_START` | starting weight for the strict A3 stage — point it at your own COCO `yolo11n-seg.pt` (the weight is not bundled; see [Data availability](#data-availability)) |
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

If either requirement is missing, the panel reports it. Annotation, dataset construction, model management,
training, prediction and measurement do not depend on the assistant. The GWAS page delegates runs to HARNESS,
while the underlying pipeline API does not require the assistant.

Config, wording and troubleshooting of the panel are documented in `HARNESS_SETUP.md` (Chinese). The five skills under
`harness/skills/` encode each workspace's input requirements, execution order and error-handling rules; they are written
in Chinese, as is the assistant's user-facing text.

## Reproducibility notes

- Publicly shared seed images and annotations are in SeedShelf; the exact train/validation splits of the 19-class sequence
  (`hb19_paper19_20261109`) and the 155-image held-out test panel (`hb19_test4_155_20261202`) are available from the
  corresponding author on reasonable request, as is the complete training archive (all arms, stages and seeds).
- The original 19-class training YAMLs, stage-parent checkpoints, historical trainer sources, and frozen evaluation
  configuration are not bundled. Repeating the paper's training or scoring protocol requires the matching study archive.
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

These documents are in Chinese. The standalone, installation and delivery guides describe a historical Windows
package, whose bundled datasets and GWAS binaries are not included in this repository:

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
Ultralytics YOLO, on which the training and inference code depends. Third-party components — the MobileSAM backend,
the fonts — are listed in `THIRD_PARTY_NOTICES.md`.

## Citation

Citation metadata is in `CITATION.cff`. If you use this code, please cite the paper above.
