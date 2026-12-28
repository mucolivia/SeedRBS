# Seed-RBS and Seed Vision Lab

[中文说明](README.zh-CN.md) | [Getting started](#getting-started) | [Add a class](#add-a-class-to-your-model) | [Study results](#the-study-protocol-and-ongoing-use-of-the-platform) | [Trained models](#the-bundled-model)

**Seed Vision Lab** is a local web application for measuring individual seeds in RGB photographs. It outlines each seed and reports its size, shape, colour and texture. You can review the outlines and summarise traits by sample. Sample IDs let you match phenotypes to genotypes for a genome-wide association study (GWAS).

**Seed-RBS** is the class-incremental instance segmentation method in the training workbench. As your seed collection grows, you can add one class at a time to an existing YOLO segmentation model and track how well it recognises and segments both new and earlier classes.

The repository contains the application, Python modules and trained models for *Seed-RBS: Class-Incremental Instance Segmentation for High-Throughput Seed Phenotyping*.

## Getting started

Use Node.js `^20.19.0` or `>=22.12.0` and Python 3.10 to 3.12. In a new checkout, run:

```bash
git clone https://github.com/mucolivia/SeedRBS.git
cd SeedRBS
npm install
python -m pip install -r requirements.txt
cp config.example.json config.json          # Windows cmd: copy config.example.json config.json
npm run dev
```

Open <http://127.0.0.1:5178/>. Check [the local environment](http://127.0.0.1:5178/api/environment) if you need to set the Python interpreter or data directory in `config.json`. Each failed check includes a `hint`.

| Task | Where to start |
| --- | --- |
| Segment a photograph | Select a [19-class A4 checkpoint](#the-bundled-model) in the model library. **Predict** exports the native YOLO masks. |
| Prepare training data | Trace contours or import LabelMe annotations. Pair each image with its labels, check the class IDs and define the data splits. [SeedShelf](https://seedrbs.smarttwig.cn/) provides shared images and annotations. |
| Add a class | Select a model and dataset in the training workbench. Set the class order, training parameters and modules, then review the plan before training. |
| Analyse traits | Review the masks and export per-seed measurements or sample summaries. The GWAS workspace uses PLINK and GEMMA for association analysis. |

## Add a class to your model

Suppose a model recognises wheat (`0`) and rice (`1`). To add barley, keep the first two IDs and label barley `2`. Prepare training and validation images with polygon labels for all three classes. The [training guide](seed_tools/docs/balance.md) gives the directory layout and a command-line example.

| Training option | What it does |
| --- | --- |
| [Replay selection](seed_tools/docs/selection.md) | Selects images of earlier classes to train alongside the new class. Ranking combines P4 foreground features with the Poincaré distance between structural CNN embeddings. |
| [Balance and IRPD](seed_tools/docs/balance.md) | Balance allocates replay images by class and adjusts each class's distillation weight λ. IRPD uses the frozen parent model to supervise learning inside the masks of earlier classes. |
| [SeedSAM](seed_tools/docs/seedsam.md) | Combines predictions from the full image and a crop around each seed to refine mask boundaries. |
| [MCL](seed_tools/docs/mcl.md) | Selects earlier training images where the model misses or misclassifies seeds. These images count towards the replay budget. |

If you use your own trainer, run `python -m seed_tools.replay --help`. The [replay example](seed_tools/docs/selection.md) fits the structural CNN and writes a window of images, labels and a record of which files it selected. The separate `mcl_compose` tool allocates slots from scores you supply.

## The study protocol and ongoing use of the platform

The study introduced one class per stage and trained YOLO11n-seg for 30 epochs at each stage. A4 used all four modules. The table reports results at epoch 30 of the final stage, averaged over three runs with seeds `202608281`, `202608282` and `202608283`.

| Evaluation set | Mask output | Mask mAP at IoU 0.50 to 0.95 |
| --- | --- | ---: |
| Development validation, 19 classes, 730 images | Native YOLO | 87.35% |
| Development validation, 19 classes, 730 images | SeedSAM | 91.62% |
| Held-out test, FQ, HL, HG and GL, 155 images | SeedSAM | 96.23% |

The two validation rows use the same checkpoints and detections. The evaluator computes 101-point interpolated AP at ten IoU thresholds, then averages the results equally across classes.

<details>
<summary>Class order, data splits and checkpoint selection</summary>

### Class order and output head

The model learned the first 15 classes one at a time, followed by FQ, HL, HG and GL. Class IDs follow the order of introduction:

```text
0 Bitter Gourd, 1 Bottle Gourd, 2 Corn, 3 Cucumber, 4 Hyacinth Bean,
5 Malabar Spinach, 6 Okra, 7 Papaya, 8 Pea, 9 Pumpkin, 10 Ribbed Gourd,
11 Snake Gourd, 12 Sponge Gourd, 13 String Bean, 14 Wax Gourd,
15 FQ, 16 HL, 17 HG, 18 GL
```

The main experiment allocated all 19 classification outputs at initialisation, then loaded the COCO-pretrained parameters whose shapes matched the model. Training examples and positive labels for each class first appeared at that class's stage. Its logits contributed to the classification loss from the start.

At inference, the model received only the image. All 19 classes were eligible for prediction, including those scheduled for later stages. The evaluator retained detections with confidence ≥ 0.25 and averaged mask AP over the classes introduced so far.

During the first 18 stages, the team evaluated the model every 10 epochs. Across the three runs, this produced 63,558 image evaluations. All 79,407 retained detections had a predicted class that the model had already encountered.

In subsequent experiments, starting with class 20, the model added one output per new class and retained the existing parameters.

### Data splits

| Data | Use in the study |
| --- | --- |
| 2,597 training records | At each stage, only training images from classes introduced so far were used to fit the structural CNN, rank replay images, mine hard examples and train the segmentation model. |
| 732 validation records, 730 distinct images | The team removed two duplicate records by file hash. Validation labels remained available for all classes introduced so far, including earlier classes. The resulting scores guided Balance updates, MCL safeguards and recovery, checkpoint selection and development reporting. |
| 155 held-out test images, 2,104 instances | The team reserved 30 FQ, 50 HL, 50 HG and 25 GL images exclusively for testing. The first 15 classes had no separate test split. |

No two splits shared an image SHA-256. The check compared files. Different photographs of the same physical specimen can have different hashes.

### Checkpoint selection

Each stage ran for the full 30 epochs. The checkpoint with the highest validation score among epochs 10, 20 and 30 supplied the starting weights for the next stage. Of the 54 A4 transitions, 3 used epoch 10, 18 used epoch 20 and 33 used epoch 30.

</details>

<details>
<summary>Forgetting, classification errors and reference models</summary>

For each earlier class, segmentation forgetting is the difference between its highest previous refined mask AP and its current AP, with negative differences set to zero. The evaluator averages over earlier classes at each update. Classification forgetting uses per-class image Top-1 accuracy. Both use percentage points (pp).

| Panel and endpoint | Result | Calculation |
| --- | ---: | --- |
| Development, average segmentation forgetting | 1.81 pp | Mean over 18 updates, each with equal weight. |
| 19-class development, final forgetting | 6.21 pp masks, 2.97 pp classification | Mean over the 18 earlier classes at the GL stage. |
| Four-class test, final segmentation forgetting | 2.04 pp | At the GL stage, the earlier classes are FQ, HL and HG. |
| Image classification | 96.99% final Top-1, 3.01% final error, 1.34% mean error across updates | Use the highest-confidence prediction at ≥ 0.25 per image. Divide wrong or missing predictions by all images at the stage. Average the 18 stage error rates equally. |
| Instance classification | 1.42% update-average error | Match boxes one-to-one in descending IoU order, across classes, at IoU ≥ 0.50. Divide wrong-class matches by all ground-truth instances of each class. Average seen classes, then updates, then seeds. Misses are counted separately. |

A0 trained 19 independent single-class models, so cross-stage forgetting is undefined. JOINT trained one offline model on all 19 classes together for 30 epochs. For seed `202608281`, native mask mAP at epoch 30 on the same 730 validation images was 95.62% for JOINT and 89.99% for A4. SeedSAM refinement of that A4 checkpoint gave 94.03%.

</details>

<details>
<summary>Replay budget, Balance weights and SeedSAM corrections</summary>

### Replay budget and hard examples

The study retained the training archive and labelled validation images for earlier classes. At a given stage and window, all replay methods drew the same number of earlier images: `max(round(0.5 × number of new-class training images), 70, number of earlier classes)`. Updates 1 to 14 used 76 to 82 images per window. The last four used 70. With replay enabled and Balance off, the total stays the same, λ is zero and the trainer skips the teacher forward pass.

In A4, MCL v3.1 scored earlier training images with the parent model at the start of each stage. At epochs 10 and 20 it refreshed the ranking with the current exponential moving average (EMA) model. Hard examples took slots within the same budget.

### Distillation weights in Balance

Balance started each earlier class at λ = 30. If its AP95 fell by more than 0.015 since the previous evaluation and the new class's mAP exceeded 0.60, Balance set `λ = min(100, max(30, 2λ))`. The range `[30, 100]` applies only to this increase. If the new class's mAP was below 0.50 and the largest drop among earlier classes was below 0.005, Balance halved λ and set values below 3 to zero. Otherwise λ stayed the same.

Across all classes and windows, the three A4 runs recorded 1,539 values of λ. The value was 30 in 1,013 cases, 60 in 506 cases and 100 in 20 cases.

### SeedSAM spatial consistency and boundary correction

A4 used a full-image input size of 640. SeedSAM processed each detection in three steps:

1. **Check mask alignment.** Expand the detection box by 8 pixels on each side. The SAM mask must contain foreground in this region, and its intersection over union (IoU) with the native YOLO mask across the full image must be at least 0.05. If either check fails, use pixels with a fused foreground probability above 0.5. If no valid probability map is available, use the native YOLO mask.
2. **Refine the boundary.** For detections that pass both checks, keep the SAM mask for predicted class `HG`. For other classes, edit a 1-pixel band on each side of the boundary. Add outside pixels with foreground probability above 0.75 and remove inside pixels with probability at or below 0.15.
3. **Check the edited area.** If the total number of proposed additions and removals exceeds 5% of the original SAM foreground area inside the expanded box, discard the edits and keep the original SAM mask.

At epoch 30 of the final A4 stage, the 5% rule rejected edits in 1, 2 and 4 validation detections for seeds `202608281`, `202608282` and `202608283`, respectively. The sensitivity study in Table S4d used a 2-pixel reference band at e015 and e025.

See [candidate selection and mask checks](seed_tools/algorithms/seedsam_runtime.py) and [pixel correction rules](seed_tools/algorithms/seedsam.py).

</details>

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

The model library is the part of `workspace/` tracked in Git. Your datasets, analysis outputs, `dist/`, `bin/` and `config.json` stay local. See [Data availability](#data-availability) for the study datasets.

## Requirements

| Item | Requirement |
| --- | --- |
| Node.js | `^20.19.0` or `>=22.12.0` (required by Vite 8) |
| Python | 3.10 to 3.12 with `torch` and `ultralytics`. See `requirements.txt` or `environment-standalone.yml`. |
| GPU | We recommend an NVIDIA GPU with at least 8 GB VRAM for training and accelerated prediction. Measurement from existing masks and PLINK/GEMMA analysis can run on the CPU. |
| GWAS binaries | Install PLINK 1.9 (`plink.exe`) and GEMMA (`gemma.exe`) in `bin/` or set `GWAS_PLINK` and `GWAS_GEMMA`. |
| Seed images and annotations | Put your datasets in `workspace/data/datasets/`. See [Data availability](#data-availability) for sources. |
| Strict A3 training | Provide the COCO-pretrained `yolo11n-seg.pt` starting weight. The trainer verifies its SHA-256. |
| HARNESS assistant | Install the DeepSeek Harness desktop app and supply a DeepSeek API key to use the assistant. |

`npm run dev` serves the front end and the API from the same Vite middleware (hot reload). `npm run build` followed by
`npm run start` runs the same API in preview mode, so no second backend process is needed. On Windows, `启动.cmd`
checks the configuration, installs `node_modules` if missing, builds the front end if `dist/index.html` is missing,
then starts the server.

To check the environment from a terminal, run:

```bash
curl http://127.0.0.1:5178/api/environment
```

## Data availability

| Item | Where |
| --- | --- |
| Publicly shared seed images and annotations | Browse or contribute images on [SeedShelf](https://seedrbs.smarttwig.cn/). The paper cites the sources for the public evaluation datasets. |
| The exact train/validation splits and the 155-image held-out test panel used in the paper (`hb19_paper19_20261109`, `hb19_test4_155_20261202`), and the complete training archive | **available from the corresponding author on reasonable request** |
| A4 checkpoints, selection CNN and MobileSAM | [Model library](workspace/data/model/library/seed-rbs-19class-a4/) in this repository. |
| GWAS | Section 4.5, Fig. 9 and Tables S9a to S9e report the cabbage results. Raw genotypes and full association outputs are outside this repository. Supply your own VCF and phenotype table for a new analysis. |
| COCO-pretrained YOLO11n-seg for strict A3 training | Place your copy of `yolo11n-seg.pt` in the data root or set `SEEDS_STRICT_A3_START`. |

## The bundled model

The repository ships `workspace/data/model/library/seed-rbs-19class-a4/`:

| File | Size | What it is |
| --- | --- | --- |
| `weights/seed202608281_window_e030.pt` | 5.76 MB | Seed-RBS A4, 19 classes, epoch 30, seed 202608281 |
| `weights/seed202608282_window_e030.pt` | 5.76 MB | same, seed 202608282 |
| `weights/seed202608283_window_e030.pt` | 5.76 MB | same, seed 202608283 |
| `extras/cnn_model.pt` | 0.07 MB | the A4 replay-selection CNN (seed 202608281) |
| `extras/mobile_sam.pt` | 38.84 MB | MobileSAM, the fixed backend of SeedSAM |

The three A4 checkpoints use Ultralytics YOLO11n-seg with an input size of 640. In Table 2 and Table S7, the Seed-RBS row reports the mean of the three runs. Each of the four baseline rows reports seed `202608281`. The saved selection CNN comes from that seed.

### Compare native and refined masks

For the study's validation split, place `hb19_paper19_20261109` under `workspace/data/datasets/` and run the following command from the repository root. For your own data, use a checkpoint with matching class IDs and point `--dataset` at the corresponding directory.

```bash
python tools/evaluate_seedsam.py --checkpoint workspace/data/model/library/seed-rbs-19class-a4/weights/seed202608281_window_e030.pt --dataset workspace/data/datasets/hb19_paper19_20261109 --split val --mode both --out output/check281
```

The [SeedSAM evaluator](seed_tools/algorithms/seedsam_runtime.py) runs YOLO on expanded crops and combines their scores with the full-image scores. The training workbench uses the same evaluator. In `output/check281/metrics-both.json`, `native` contains the YOLO results and `f3d` contains the SeedSAM results.

## Configuration

Copy `config.example.json` to `config.json` for local settings. The default workspace is `workspace/`. Under it, `data/datasets/` holds the datasets and `data/labeled_dataset/` holds annotated samples. Class IDs follow the manifest for the selected dataset. The model library and per-stage training records live in `data/model/library/` and `data/model/process/`, respectively.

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
| `SEEDS_STRICT_A3_START` | path to your COCO `yolo11n-seg.pt` for strict A3 training |
| `GWAS_PLINK`, `GWAS_GEMMA` | PLINK and GEMMA binaries |
| `DEEPSEEK_API_KEY`, `SEEDS_HARNESS_*` | HARNESS assistant provider, model, executable and permissions |
| `SEEDSHELF_ORIGIN`, `SEEDSHELF_TIMEOUT_MS` | SeedShelf origin and timeout |
| `SEED_TOOLS_PYTHON`, `SEED_TOOLS_REGISTRY`, `SEED_TOOLS_OUTPUT` | tool service interpreter, registry and output directory |

## HARNESS assistant

The HARNESS panel on the right connects the five workspace skills to a local DeepSeek Harness installation. To use the assistant, configure the desktop application and your API key on the machine running Seed Vision Lab.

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

For evaluation, use the bundled checkpoints, the SeedSAM evaluator and the [study splits](#data-availability). For a full training run, request the training archive for all arms, stages and seeds. It contains the original training YAMLs, parent checkpoints and historical source files. Use each stage's `checkpoints/` directory to locate the weights. Absolute paths in `training_summary.json` refer to the original machine.

For a new project, record the class IDs, splits, starting checkpoint and module settings with each update. The workbench uses your local data and the implementations in `seed_tools/`.

## Tests

To check replay, IRPD and MCL with the repository's own test data, run:

```bash
python -m unittest seed_tools.tests.test_replay seed_tools.tests.test_irpd seed_tools.tests.test_mcl_runtime
```

For the full Python suite, set `SEEDS_WORKSPACE_ROOT` to the study archive. Two checks in `test_algorithms.py` compare replay quotas and λ against `h_final_train.py` and pixel edits against `f03d_common.py`. If those files are absent, the two comparisons report missing files.

```bash
python -m unittest discover -s seed_tools/tests -t .     # algorithm and tool-service tests
python -m unittest measure_prediction_test                  # root-level Python test modules (also: evaluate_model_test, evaluate_stage_test, shape_metrics_test, scale_bar_test, plot_phenotype_grade_test)
```

The JavaScript tests live in the development workspace. In this checkout `npm test` runs `node --test` without the development test files.

## Documentation

The [Chinese guide](README.zh-CN.md) covers the workbench, training on your own data and the study protocol. The [HARNESS](HARNESS_SETUP.md) and [SeedShelf](SEEDSHELF_SETUP.md) guides describe how to configure each service.

## License

The repository uses the [GNU Affero General Public License v3.0](LICENSE), the same licence as Ultralytics YOLO. See [third-party notices](THIRD_PARTY_NOTICES.md) for MobileSAM and the fonts.

## Citation

If you use this code, please cite the paper above. The [citation file](CITATION.cff) contains the metadata.
