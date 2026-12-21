"""Capture synthetic native views from an already built Sky bundle."""

import argparse
import io
import os
import re
import subprocess
from pathlib import Path

root = Path(__file__).resolve().parents[1]
exe = root / ".build/Tokmeter Sky.app/Contents/MacOS/TokmeterPreview"
output = root / ".build/shots"
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument(
    "views",
    nargs="*",
    default=["soma-pair-1340", "soma-agents-1340", "surya-pair-513", "terminal-pair"],
)
parser.add_argument(
    "--idle", action="store_true", help="Record CPU seconds for each view"
)
parser.add_argument(
    "--detail-test", action="store_true", help="Open the shared project in Projects"
)
parser.add_argument(
    "--check-usage",
    action="store_true",
    help="Also test an existing Sky sandbox snapshot before sample captures",
)
args = parser.parse_args()
for name in args.views:
    if not re.fullmatch(r"[a-zA-Z]+-[a-zA-Z]+(?:-\d{1,4}(?:-linked)?)?", name):
        parser.error("Use THEME-VIEW or THEME-VIEW-MINUTE")
os.umask(0o077)
output.mkdir(exist_ok=True)
command = [exe, "--audit=" + ",".join(args.views)]
for flag in ("idle", "detail-test", "check-usage"):
    if getattr(args, flag.replace("-", "_")):
        command.append("--" + flag)
run = subprocess.run(command, cwd=root, stdout=subprocess.PIPE, check=True, timeout=180)
stream = io.BytesIO(run.stdout)
remaining = list(args.views)
while line := stream.readline():
    if not line.startswith(b"SAMPLE "):
        continue
    _, name, size, theme = line.decode().split()
    if name not in remaining or name.split("-")[0] != theme:
        raise ValueError("Unexpected view")
    png = stream.read(int(size))
    if len(png) != int(size) or not png.startswith(b"\x89PNG"):
        raise ValueError("Incomplete screenshot")
    (output / (name + ".png")).write_bytes(png)
    remaining.remove(name)
if remaining:
    raise RuntimeError(f"Missing views {remaining}")
print(output)
