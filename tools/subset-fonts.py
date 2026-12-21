# 中文字体子集化：把 36MB / 26MB 的 TTF 压成几 MB 的 woff2。
#
# 用法：
#   python subset-fonts.py <项目根> <字符集文件>
#
# 设计要点：
#   · 输出到**新文件名**（*-subset.woff2），不覆盖原件 —— CSS 里先切到新文件，
#     浏览器实测没问题之后再手工删原件。字体是最容易「看起来没坏但字形变了」的东西。
#   · 保留 OpenType 布局特性（kern/liga/vert/palt）与可变字重轴。
#     中文标题用的是 var(--sv-heading) + font-weight 500/650/700，
#     把 wght 轴丢掉会让所有标题退化成同一个粗细。
#   · 同时保留 `--name-IDs=*`：不保留的话字体族名丢失，@font-face 里的
#     font-family 就匹配不上（表现为「完全没生效」）。
import os
import subprocess
import sys
import time

FONTS = [
    # (源文件, 输出文件, 说明)
    ('SourceHanSansSC-VF.ttf', 'SourceHanSansSC-subset.woff2', '思源黑体 VF：--sv-heading，界面标题'),
    ('LXGWWenKai-Regular.ttf', 'LXGWWenKai-subset.woff2', '霞鹜文楷：--home-script，首页展示字'),
]


def main():
    project = os.path.abspath(sys.argv[1])
    charset_file = os.path.abspath(sys.argv[2])
    font_dir = os.path.join(project, 'public', 'fonts')

    with open(charset_file, encoding='utf-8') as handle:
        charset = handle.read()
    print(f'字符集: {len(charset)} 字\n')

    total_before = 0
    total_after = 0

    for src_name, out_name, note in FONTS:
        src = os.path.join(font_dir, src_name)
        out = os.path.join(font_dir, out_name)
        if not os.path.exists(src):
            print(f'!! 缺少源文件: {src}')
            continue

        before = os.path.getsize(src)
        total_before += before
        print(f'--- {note}')
        print(f'    {src_name}  {before / 1048576:.1f} MB')

        started = time.time()
        cmd = [
            sys.executable, '-m', 'fontTools.subset', src,
            f'--text-file={charset_file}',
            f'--output-file={out}',
            '--flavor=woff2',
            '--layout-features=kern,liga,clig,calt,vert,vrt2,palt,halt,locl,ccmp,mark,mkmk',
            '--name-IDs=*',
            '--name-languages=*',
            '--drop-tables+=DSIG',
            '--recalc-bounds',
            '--recalc-timestamp',
        ]
        result = subprocess.run(cmd, capture_output=True, text=True)
        if result.returncode != 0:
            print(f'    失败: {result.stderr[-800:]}')
            continue

        after = os.path.getsize(out)
        total_after += after
        print(f'    {out_name}  {after / 1048576:.2f} MB   '
              f'(压缩 {before / after:.0f}×, 耗时 {time.time() - started:.0f}s)\n')

    print('=' * 56)
    print(f'合计: {total_before / 1048576:.1f} MB → {total_after / 1048576:.2f} MB')


if __name__ == '__main__':
    sys.exit(main())
