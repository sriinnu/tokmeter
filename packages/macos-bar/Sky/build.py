"""Build the separate, offline Sky target from the shared native views."""

import argparse
import os
import plistlib
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
BAR = ROOT.parent
OUT = ROOT / ".build"
WORK = OUT / "package"
APP = OUT / "Tokmeter Sky.app"


def run(*args, cwd=ROOT):
    subprocess.run(args, cwd=cwd, check=True)


def prepare():
    """Only listed native views may enter the offline build."""
    dest = WORK / "Sources" / "TokmeterPreview"
    dest.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(ROOT / "Package.swift", WORK / "Package.swift")
    with tempfile.TemporaryDirectory(dir=OUT) as tmp:
        stage = Path(tmp)
        for name in (ROOT / "Shared.txt").read_text().splitlines():
            if Path(name).name != name or not name.endswith(".swift"):
                raise ValueError(f"Bad native view name {name}")
            shutil.copyfile(BAR / "Sources" / "TokmeterBar" / name, stage / name)
        run("git", "apply", "--no-index", ROOT / "Shared.patch", cwd=stage)
        # CoreSVG needs explicit separators for adjacent single-bit arc flags.
        logos = stage / "ProviderLogos.swift"

        def expand_flags(match):
            return re.sub(r" 0 ([01])([01])(?=[-0-9.])", r" 0 \1 \2 ", match.group())

        logos.write_text(re.sub(r"[aA][0-9., -]+", expand_flags, logos.read_text()))
        for path in (ROOT / "Sources").glob("*.swift"):
            if (stage / path.name).exists():
                raise ValueError(f"Duplicate Sky source {path.name}")
            shutil.copyfile(path, stage / path.name)
        for path in dest.glob("*.swift"):
            if not (stage / path.name).exists():
                path.unlink()
        for path in stage.glob("*.swift"):
            target = dest / path.name
            if not target.exists() or path.read_bytes() != target.read_bytes():
                shutil.copyfile(path, target)
    run(sys.executable, "-B", ROOT / "sample.py", OUT / "fixture.json")


def bundle():
    run("swift", "build", "-c", "release", "--jobs", "5", cwd=WORK)
    with tempfile.TemporaryDirectory(dir=OUT) as tmp:
        stage = Path(tmp) / APP.name
        contents = stage / "Contents"
        resources = contents / "Resources"
        resources.mkdir(parents=True)
        (contents / "MacOS").mkdir()
        binary = WORK / ".build" / "release" / "TokmeterPreview"
        shutil.copy2(binary, contents / "MacOS" / binary.name)
        # Never copy a directory that could contain a personal usage export.
        for path in (
            BAR / "AppIcon.icns",
            ROOT / "Resources" / "SomaLake.png",
            ROOT / "Resources" / "SuryaGhat.png",
            OUT / "fixture.json",
        ):
            shutil.copyfile(path, resources / path.name)
        shutil.copyfile(ROOT / "Info.plist", contents / "Info.plist")
        run(
            "codesign",
            "--force",
            "--sign",
            "-",
            "--timestamp=none",
            "--entitlements",
            ROOT / "offline.plist",
            stage,
        )
        run("codesign", "--verify", "--strict", stage)
        info = plistlib.loads((contents / "Info.plist").read_bytes())
        if info["CFBundleIdentifier"] != "dev.sriinnu.tokmeter.sky-preview":
            raise ValueError("Sky must keep its own sandbox")
        if APP.exists():
            APP.rename(Path(tmp) / "previous")
        stage.rename(APP)
    print(APP)


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--prepare",
        action="store_true",
        help="Generate Swift sources and sample data only",
    )
    args = parser.parse_args()
    prepare()
    if not args.prepare:
        bundle()
