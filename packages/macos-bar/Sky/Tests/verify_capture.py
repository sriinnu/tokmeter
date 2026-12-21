import argparse
import json
import math
from collections import defaultdict
from pathlib import Path

if not __debug__:
    raise RuntimeError("Run without optimization")
cmd = argparse.ArgumentParser(
    description="Compare an offline journal copy with its Sky export."
)
cmd.add_argument("journal", type=Path)
cmd.add_argument("export", type=Path)
args = cmd.parse_args()
raw = json.loads(args.journal.read_bytes())
data = json.loads(args.export.read_text())
unique = {}
dupes = 0
for tag in ["carried", "seen"]:
    for rows in raw[tag].values():
        for r in rows:
            key = (r["provider"], r["apiCallId"])
            buckets = (
                r["inputTokens"],
                r["cacheReadTokens"],
                r["cacheWriteTokens"],
                r["outputTokens"],
                r["reasoningTokens"],
            )
            record = (
                r["project"],
                r["provider"],
                r["model"],
                bool(r.get("isSubagent")),
                sum(buckets),
                r["cost"],
            )
            if key in unique:
                assert unique[key] == record
                dupes += 1
            unique[key] = record
audit = defaultdict(list)
for project, prov, model, child, tokens, cost in unique.values():
    if tokens or cost:
        audit[project, prov, child].append((tokens, cost))
board = defaultdict(list)
for r in data["people"]:
    board[r["project"], r["provider"], r["child"]].append(r)
assert audit.keys() == board.keys()
for key, rows in audit.items():
    v = board[key]
    assert sum(x["responses"] for x in v) == len(rows)
    assert sum(x["tokens"] for x in v) == sum(r[0] for r in rows)
    assert math.isclose(
        math.fsum(x["cost"] for x in v), math.fsum(r[1] for r in rows), abs_tol=1e-8
    )
assert sum(x[4] for x in unique.values()) == data["daily"][0]["totalTokens"]
assert math.isclose(math.fsum(x[5] for x in unique.values()), data["daily"][0]["cost"])
assert all(
    k not in args.export.read_text()
    for k in [
        "sourceFile",
        "apiCallId",
        "threadKey",
        "/Users/",
        "system_prompt",
        "session_id",
        "requestShape",
    ]
)
print(
    len(unique),
    "IDs,",
    dupes,
    "duplicates,",
    len(audit),
    "project/provider/role checks passed",
)
print(
    sum(len(a) for a in audit.values()),
    "responses with usage,",
    len(data["people"]),
    "participants by project,",
    len(data["projects"]),
    "projects.",
)
print(
    "Verified one complete partition including subagents. No prompts, raw session paths or response IDs exported."
)
