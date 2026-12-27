"""Run this application as a regular Python module or installed command."""
import argparse
import json

from .runner import run


def main(argv=None):
    parser = argparse.ArgumentParser(description="Run the generated Python application")
    parser.add_argument("question", help="Input question or text")
    parser.add_argument("--json", action="store_true", help="Print structured output")
    args = parser.parse_args(argv)
    result = run(args.question)
    print(json.dumps(result, ensure_ascii=False) if args.json else result["answer"])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
