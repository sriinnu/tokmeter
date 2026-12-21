import subprocess as sp
import time
from pathlib import Path

qa = Path(__file__).resolve().parents[1] / ".build"
qa.mkdir(exist_ok=True)
sp.run(
    ["swiftc", Path(__file__).parent / "status.swift", "-o", qa / "status"], check=True
)
binary = Path.home() / "Applications/Tokmeter Sky.app/Contents/MacOS/TokmeterPreview"


def proc():
    items = sp.check_output(
        ["ps", "-axo", "pid=,time=,rss=,comm="], text=True
    ).splitlines()
    matching = [row.split(None, 3) for row in items if row.endswith(str(binary))]
    if not matching:
        return None
    assert len(matching) == 1
    pid, cpu, rss, path = matching[0]
    assert path == str(binary)
    return (
        int(pid),
        sum(float(v) * 60**i for i, v in enumerate(reversed(cpu.split(":")))),
        float(rss) / 1024,
    )


for _ in range(24):
    if proc() and sp.run([str(qa / "status")], stdout=sp.DEVNULL).returncode == 0:
        break
    time.sleep(0.5)
else:
    raise RuntimeError("No active Sky window")
print(sp.check_output([str(qa / "status")], text=True).strip(), flush=True)
time.sleep(4)
start = time.monotonic()
pid, cpu, memory = proc()
for _ in range(4):
    time.sleep(5)
    check, current, mem = proc()
    assert check == pid
    print(
        "Elapsed %.1fs CPU %.2fs (%.2f%% of a core), RSS %.1f MiB"
        % (
            time.monotonic() - start,
            current - cpu,
            100 * (current - cpu) / (time.monotonic() - start),
            mem,
        ),
        flush=True,
    )
paths = sp.check_output(["lsof", "-nP", "-p", str(pid)], text=True)
assert all(
    s not in paths
    for s in [
        "/.cache/tokmeter",
        "/.tokmeter/",
        "/.claude/",
        "/.codex/sessions/",
        "/.kosha/",
    ]
)
assert (
    sp.run(["lsof", "-nP", "-a", "-p", str(pid), "-i"], stdout=sp.DEVNULL).returncode
    == 1
)
print("No internet sockets or live ledger / session files open.")
