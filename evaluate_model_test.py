"""在 test 划分上评估**单个**模型，输出一行 RESULT| 与一份 JSON。

为什么不用 evaluate_stage_test.py：
  那个脚本把 per-class 结果按 4 类 ROUTES（GL/FQ/HL/HG）硬编码，并且用 `seg.maps`
  按下标取列。`seg.maps` 的列数等于**该数据集里实际出现过的类数**，不等于模型 nc。
  于是「30 类模型 × 2 类测试集」这种组合必崩：
      IndexError: index 19 is out of bounds for axis 0 with size 19
  而单类测试集反而不崩 —— 这类错误只有真跑一次才暴露，静态检查看不出来。
  所以这里改用 `seg.ap` + `seg.ap_class_index`：两者等长，且 ap_class_index 给的是
  **真实类别 id**，天然与 names 对齐，不需要假设类数。

用法：
  python evaluate_model_test.py --model <best.pt> --data <dataset.yaml> \
      [--imgsz 640] [--conf 0.25] [--batch 8] [--device ""] [--workers 0] \
      [--json-out <result.json>] [--ultralytics-path <ultralytics 源码目录>]

输出（stdout）：
  RESULT|mAP50=0.9949|mAP50-95=0.7939|images=129|classes=2
  失败时：ERROR|<一句话原因>，退出码 1

只读 test 划分：不训练、不改动任何数据。
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import traceback
from datetime import datetime, timezone
from pathlib import Path

IMAGE_SUFFIXES = {".jpg", ".jpeg", ".png", ".webp", ".bmp", ".tif", ".tiff"}


def list_images(target: Path | None) -> list[str] | None:
    """列出 split 里的图片名（小写 basename，去重排序）；目录或 .txt 清单都认。"""
    if target is None or not target.exists():
        return None
    try:
        if target.is_file():
            lines = target.read_text(encoding="utf-8").splitlines()
            names = [Path(line.strip()).name.lower() for line in lines if Path(line.strip()).suffix.lower() in IMAGE_SUFFIXES]
        else:
            names = [item.name.lower() for item in target.iterdir() if item.is_file() and item.suffix.lower() in IMAGE_SUFFIXES]
        return sorted(set(names))
    except OSError:
        return None


def verify_expected_images(expected: list[str] | None, split_path: Path | None, split: str) -> None:
    """核对「预检看到的成员」与「加载器实际能拿到的成员」是不是**同一批图片**。

    为什么需要：页面的测试集列表、预检张数、真正参与评估的那批图，曾经是三套规则：

      · 列表/预检（testEvalRunner.js）只认 jpg|jpeg|png|webp，
        而这里认 jpg|jpeg|png|webp|bmp|tif|tiff
        → 目录写法下同一个测试集，页面显示 1 张、实际评估 3 张；
      · 清单写法下那边只要非空行就数，这边按扩展名过滤
        → 清单里混一行非图片路径，页面多数 1 张。

    **只比张数也不够**：两个不同的测试集完全可能都是 155 张，
    「预检指 A 集、加载器读 B 集」会静默给出 A 的成绩。所以比名字集合。

    `expected` 为 None 时跳过（老 job.json 没有这个字段，保持向后兼容）。
    """
    if expected is None:
        return
    actual = list_images(split_path)
    if actual is None:
        return
    want = sorted({Path(str(item)).name.lower() for item in expected})
    if want == actual:
        return
    actual_set = set(actual)
    want_set = set(want)
    only_expected = [name for name in want if name not in actual_set][:3]
    only_actual = [name for name in actual if name not in want_set][:3]
    detail = []
    if only_expected:
        detail.append(f"预检有而加载器没有：{'、'.join(only_expected)}")
    if only_actual:
        detail.append(f"加载器有而预检没有：{'、'.join(only_actual)}")
    raise SystemExit(
        f"ERROR|测试集成员不一致（{split}）：预检 {len(want)} 张 / 加载器 {len(actual)} 张"
        + (f"；{'；'.join(detail)}" if detail else "")
        + "。两侧的图片规则或 yaml 的 test: 指向不同，请先对齐 —— "
        "预检在 testEvalRunner.js 的 listTestImages()，加载器在 evaluate_model_test.py 的 list_images()。"
    )


def log(message: str) -> None:
    print(message, flush=True)


def fail(message: str) -> "None":
    """失败统一走这里：前端只认 ERROR| 前缀，不会把 traceback 当成结果。"""
    print(f"ERROR|{message}", flush=True)
    raise SystemExit(1)


def setup_ultralytics(extra: str | None) -> None:
    """把 ultralytics 源码目录放到 sys.path 最前面。

    必须放在 site-packages 之前：工作区依赖的是 8.3.163 源码版，
    用 pip 装的那份行为可能不同（seg.ap / ap_class_index 的形状就变过）。
    """
    if not extra:
        return
    path = Path(extra)
    if not path.exists():
        fail(f"--ultralytics-path 不存在：{path}")
    sys.path.insert(0, str(path))


def resolve_split(yaml_path: Path, split: str = "test") -> Path | None:
    """把 yaml 里的 split 解析成绝对路径。

    三种写法都要认（本项目三种都存在，实测过）：

    ① `path:` 缺省 → 取 yaml 自身目录（Ultralytics 语义）
    ② `path:` 绝对   → 直接用它
    ③ `path:` 相对   → **不能想当然**。Ultralytics 会相对自己的 DATASETS_DIR 解析；
       而本项目「制作数据集」写的是 `path: .` + `test: <作物>/images/test`，
       那个 `.` 指**数据集根**（训练时以数据集根为 cwd 启动）。
       按 yaml 目录解析会拼成 `<根>/<作物>/<作物>/images/test`（多一层），
       自建测试集于是整个解析不到。

    yaml 里没有任何字段能说明 cwd 是什么，所以把候选都算出来，取「目标真实存在」那个。
    """
    try:
        import yaml as pyyaml
    except ImportError:
        fail("缺少 PyYAML，无法读取 data.yaml")

    try:
        doc = pyyaml.safe_load(yaml_path.read_text(encoding="utf-8")) or {}
    except OSError as error:
        fail(f"读不到 data yaml：{error}")

    declared = doc.get(split)
    if not declared:
        return None
    declared = os.path.expandvars(str(declared).strip())

    def under(root: Path) -> Path:
        target = Path(declared)
        return target if target.is_absolute() else (root / target).resolve()

    root = doc.get("path")
    if root is not None and str(root).strip() != "":
        base = Path(os.path.expandvars(str(root).strip()))
        if base.is_absolute():
            return under(base)
        candidates = [(yaml_path.parent / base).resolve(), (yaml_path.parent.parent / base).resolve()]
        try:
            from ultralytics.utils import DATASETS_DIR

            candidates.append((Path(DATASETS_DIR) / base).resolve())
        except Exception:
            pass
    else:
        candidates = [yaml_path.parent, yaml_path.parent.parent]

    seen: list[Path] = []
    for cand in candidates:
        if cand in seen:
            continue
        seen.append(cand)
        target = under(cand)
        if target.exists():
            return target
    return under(seen[0]) if seen else None


def count_images(target: Path | None) -> int | None:
    """数测试集里到底有多少张图。两种写法都要认：

    目录       —— 数目录里的图片文件
    .txt 清单  —— 每行一个图片路径（页面「制作测试集」写的就是这种）
    """
    if target is None or not target.exists():
        return None
    if target.is_file():
        try:
            lines = target.read_text(encoding="utf-8").splitlines()
        except OSError:
            return None
        return sum(1 for line in lines if Path(line.strip()).suffix.lower() in IMAGE_SUFFIXES)
    try:
        return sum(1 for item in target.iterdir() if item.is_file() and item.suffix.lower() in IMAGE_SUFFIXES)
    except OSError:
        return None


def class_name_of(names: object, class_id: int) -> str:
    if isinstance(names, dict):
        return str(names.get(class_id, f"class_{class_id}"))
    if isinstance(names, (list, tuple)) and 0 <= class_id < len(names):
        return str(names[class_id])
    return f"class_{class_id}"


def evaluate(args: argparse.Namespace) -> dict:
    from ultralytics import YOLO

    model = YOLO(str(args.model))
    names = getattr(model, "names", None)
    nc = int(getattr(model, "nc", 0) or 0)

    metrics = model.val(
        data=str(args.data),
        split="test",
        imgsz=args.imgsz,
        conf=args.conf,
        batch=args.batch,
        device=args.device,
        workers=args.workers,
        cache=False,
        plots=False,
        save_json=False,
        verbose=False,
    )
    seg = metrics.seg

    # 不能写 `getattr(seg, "ap", None) or []`：ap 是 numpy 数组时 `or` 会触发
    # 数组真值歧义（ValueError: truth value of an array ... is ambiguous）。
    raw_ap = getattr(seg, "ap", None)
    raw_index = getattr(seg, "ap_class_index", None)
    ap = [float(value) for value in raw_ap] if raw_ap is not None else []
    evaluated_ids = [int(value) for value in raw_index] if raw_index is not None else []
    if len(ap) != len(evaluated_ids):
        fail(
            f"seg.ap({len(ap)}) 与 seg.ap_class_index({len(evaluated_ids)}) 长度不一致，"
            "无法把分数对齐到类别；不要退回 seg.maps"
        )

    # 实例数：nt_per_class 挂在 **外层 metrics** 上，不在 metrics.seg 上。
    # （DetMetrics.process() 里 self.nt_per_class = np.bincount(...)，而 metrics.seg 只是个 Metric，
    #   它的 nt_per_class 恒为 None —— 直接读 seg 会得到「实例数未知」，看着像数据缺失。）
    raw_nt = getattr(seg, "nt_per_class", None)
    if raw_nt is None:
        raw_nt = getattr(metrics, "nt_per_class", None)
    if raw_nt is None:
        raw_nt = getattr(getattr(metrics, "box", None), "nt_per_class", None)
    per_class_targets = [int(value) for value in raw_nt] if raw_nt is not None else []

    per_class = []
    for class_id, score in zip(evaluated_ids, ap):
        instances = per_class_targets[class_id] if 0 <= class_id < len(per_class_targets) else None
        per_class.append(
            {
                "id": class_id,
                "name": class_name_of(names, class_id),
                "ap50_95": round(float(score), 6),
                "instances": instances,
            }
        )
    per_class.sort(key=lambda item: item["id"])

    split_path = resolve_split(Path(args.data), "test")
    images = count_images(split_path)
    # 与预检清单核对（job.json 里有 expected_images 时才查）
    verify_expected_images(getattr(args, "expected_images", None), split_path, "test")

    return {
        "model": str(Path(args.model).resolve()),
        "data": str(Path(args.data).resolve()),
        "split": "test",
        "splitPath": str(split_path) if split_path else None,
        "imgsz": args.imgsz,
        "conf": args.conf,
        "batch": args.batch,
        "device": args.device,
        "nc": nc,
        "classCount": len(per_class),
        "map50": round(float(seg.map50), 6),
        "map50_95": round(float(seg.map), 6),
        "images": images,
        "instances": sum(item["instances"] for item in per_class if item["instances"] is not None) or None,
        "perClass": per_class,
        "evaluatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "note": "只读 test 划分；不参与训练、不改动任何训练数据",
    }


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="在 test 划分上评估单个 YOLO 分割模型")
    parser.add_argument("--model", required=True, help="权重路径（.pt）")
    parser.add_argument("--data", required=True, help="声明了 test: 的 data yaml")
    parser.add_argument("--imgsz", type=int, default=640)
    parser.add_argument("--conf", type=float, default=0.25)
    parser.add_argument("--batch", type=int, default=8)
    parser.add_argument("--device", default="", help='留空=自动；"cpu" / "0"')
    parser.add_argument("--workers", type=int, default=0)
    parser.add_argument("--json-out", default="", help="把完整结果写成 JSON")
    parser.add_argument("--ultralytics-path", default="", help="ultralytics 源码目录")
    # 页面预检认定的成员清单（JSON 数组）。给了就在这里核对张数 ——
    # 两边的扩展名规则不同时必须失败，不能给出与页面不符的成绩。
    parser.add_argument("--expected-images", default="", help="预检成员清单（JSON 数组字符串）")
    parser.add_argument("--expected-images-file", default="", help="预检成员清单文件（job.json）")
    return parser.parse_args(argv)


def main(argv: list[str]) -> int:
    args = parse_args(argv)
    setup_ultralytics(args.ultralytics_path or os.environ.get("YOLO_ULTRALYTICS_PATH", ""))

    # 把预检清单解出来，挂到 args 上供 verify_expected_images() 使用。
    args.expected_images = None
    try:
        if args.expected_images_file:
            payload = json.loads(Path(args.expected_images_file).read_text(encoding="utf-8-sig"))
            listed = payload.get("test_images") if isinstance(payload, dict) else None
            if isinstance(listed, list):
                args.expected_images = [str(item) for item in listed]
        elif args.expected_images:
            parsed = json.loads(args.expected_images)
            if isinstance(parsed, list):
                args.expected_images = [str(item) for item in parsed]
    except Exception as error:  # noqa: BLE001 - 清单坏了不该让整次评估失败
        print(f"[warn] 预检清单读不了，跳过一致性核对：{error}", flush=True)
        args.expected_images = None

    model_path = Path(args.model)
    if not model_path.exists():
        fail(f"权重不存在：{model_path}")
    data_path = Path(args.data)
    if not data_path.exists():
        fail(f"data yaml 不存在：{data_path}")

    try:
        result = evaluate(args)
    except SystemExit:
        raise
    except Exception as error:  # noqa: BLE001 - 前端需要一句话原因，不要裸 traceback
        traceback.print_exc()
        fail(f"评估失败：{type(error).__name__}: {error}")

    if args.json_out:
        out = Path(args.json_out)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8", newline="\n")
        log(f"JSON|{out}")

    log(
        "RESULT|mAP50={map50:.4f}|mAP50-95={map50_95:.4f}|images={images}|classes={classes}".format(
            map50=result["map50"],
            map50_95=result["map50_95"],
            images=result["images"] if result["images"] is not None else -1,
            classes=result["classCount"],
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
