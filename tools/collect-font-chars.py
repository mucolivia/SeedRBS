# 收集项目里实际用到的字符，用于字体子集化。
#
# 为什么要先扫一遍：中文字体 36MB / 26MB 的体积几乎全在字形数量上（各 6 万+）。
# 只保留「界面里真会出现的字」，就能把字形数从 6 万降到 1 万以内。
# 但只扫源码是不够的 —— 用户输入、数据集名、模型路径里都可能有生僻字，
# 所以还要叠加 GB2312 一级+二级（6763 字，覆盖现代汉语 99.9%）。
import json
import os
import sys

# 项目根目录由命令行传入，不要靠 __file__ 往上推 —— 这个脚本放在 d:\tmp 下，
# 向上两级会变成 d:\，扫不到任何源码（第一次跑就是这样拿到 0 个字符的）。
PROJECT = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else '.')
ROOT = os.path.dirname(PROJECT)

SOURCE_GLOBS = [
    ('src', ('.vue', '.js', '.css')),
    ('', ('.js', '.md', '.py')),
]
SKIP_DIRS = {'node_modules', 'dist', 'public', 'backup', '.git', '__pycache__'}


def iter_sources():
    for sub, exts in SOURCE_GLOBS:
        base = os.path.join(PROJECT, sub) if sub else PROJECT
        if not os.path.isdir(base):
            continue
        for dirpath, dirnames, filenames in os.walk(base):
            dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
            # 顶层只扫文件，不递归（数据目录在别处）
            if not sub and dirpath != base:
                continue
            for name in filenames:
                if name.endswith(exts):
                    yield os.path.join(dirpath, name)


def main():
    chars = set()
    for path in iter_sources():
        try:
            with open(path, encoding='utf-8') as handle:
                chars |= set(handle.read())
        except (UnicodeDecodeError, OSError):
            continue

    # 只关心中日韩统一表意文字 + 常用标点 + ASCII 可见字符
    cjk = {c for c in chars if '\u4e00' <= c <= '\u9fff'}
    punct = {c for c in chars if c in '，。、；：？！（）《》【】“”‘’—…·〈〉「」『』～'}
    ascii_printable = {chr(c) for c in range(0x20, 0x7f)}

    # GB2312 全集（一级 3755 + 二级 3008）：生僻字兜底，避免用户输入变豆腐块
    gb2312 = set()
    for high in range(0xA1, 0xF8):
        for low in range(0xA1, 0xFF):
            try:
                gb2312.add(bytes([high, low]).decode('gb2312'))
            except UnicodeDecodeError:
                continue
    gb2312 = {c for c in gb2312 if '\u4e00' <= c <= '\u9fff'}

    final = cjk | punct | ascii_printable | gb2312
    out = os.path.join(ROOT, 'font-charset.txt')
    with open(out, 'w', encoding='utf-8') as handle:
        handle.write(''.join(sorted(final)))

    print(f'源码 CJK:      {len(cjk)}')
    print(f'GB2312 汉字:   {len(gb2312)}')
    print(f'标点:          {len(punct)}')
    print(f'ASCII 可打印:  {len(ascii_printable)}')
    print(f'合并后字符数:  {len(final)}')
    print(f'写入: {out}')


if __name__ == '__main__':
    sys.exit(main())
