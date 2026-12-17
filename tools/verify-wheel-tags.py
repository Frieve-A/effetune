"""Check the wheels produced by a single cibuildwheel job."""

import argparse
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("expected_tag")
    args = parser.parse_args()
    wheels = sorted(args.directory.glob("*.whl"))
    if not wheels:
        parser.error(f"no wheels in {args.directory}, expected {args.expected_tag}")
    unexpected = [wheel.name for wheel in wheels if args.expected_tag not in wheel.name]
    if unexpected:
        parser.error(f"expected {args.expected_tag} in {args.directory}, got {unexpected}")


if __name__ == "__main__":
    main()
