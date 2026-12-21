"""python -m seed_tools.cli call TOOL --json '{...}' (or --input FILE)."""
import argparse
import contextlib
import json
from pathlib import Path
import sys

from .service import Service


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['call','dispatch'])
    parser.add_argument('tool', nargs='?')
    parser.add_argument('--json', default=None)
    parser.add_argument('--input', type=Path)
    parser.add_argument('--output-root', type=Path)
    args = parser.parse_args()
    if args.action == 'dispatch':
        message = json.load(sys.stdin)
        tool, arguments = message['tool'], message.get('arguments', {})
    else:
        tool = args.tool
        arguments = json.loads(args.input.read_text(encoding='utf-8-sig') if args.input else args.json or '{}')
    service = Service(args.output_root)
    try:
        with contextlib.redirect_stdout(sys.stderr):
            result = service.call(tool, arguments)
        print(json.dumps(result, ensure_ascii=True, allow_nan=False), flush=True)
        return 0 if result['ok'] else 1
    finally:
        service.close()


if __name__ == '__main__':
    sys.exit(main())
