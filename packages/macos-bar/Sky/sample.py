"""Deterministic, fictional demo data for the Sky native views."""

import json
import sys
from collections import defaultdict
from datetime import datetime, timedelta
from pathlib import Path
from random import Random
from zoneinfo import ZoneInfo

from snapshot import verify

w = Path(__file__).resolve().parents[3]
r = Random(1701)
data = json.loads((w / "docs/assets/demo/snapshots.json").read_text())[-1]
now = datetime(2026, 12, 20, 20, 21, 7, 276000, tzinfo=ZoneInfo("Europe/Vienna"))
epoch = int(now.timestamp() * 1000)
day = now.date().isoformat()
keys = [
    "totalTokens",
    "inputTokens",
    "outputTokens",
    "cacheReadTokens",
    "cacheWriteTokens",
    "reasoningTokens",
    "cost",
]
records = []
days = {}
streak = 0
longest = 0
for i in reversed(range(180)):
    date = (now - timedelta(days=i)).date()
    if i > 5 and r.random() < (0.48 if date.weekday() >= 5 else 0.09):
        streak = 0
        continue
    streak += 1
    longest = max(streak, longest)
    d = date.isoformat()
    days[d] = int((now - timedelta(days=i)).timestamp() * 1000)
    for project in data["projects"]:
        for m in project["models"]:
            scale = 1 if i == 0 else r.choice([0, 1, 1, 1, 2, 2, 3, 4, 5, 7, 9, 13])
            if scale:
                records.append(
                    dict(
                        date=d,
                        project=project["project"],
                        provider=m["provider"],
                        model=m["model"],
                        **{k: round(m[k] * scale, 4) for k in keys},
                    )
                )


def group(rows, key):
    out = defaultdict(list)
    for row in rows:
        out[row[key]].append(row)
    return out


def totals(rows):
    return {k: round(sum(a[k] for a in rows), 4) for k in keys}


def daily(rows):
    return [
        dict(date=d, records=len(g), **totals(g))
        for d, g in group(rows, "date").items()
    ]


def models(rows):
    return sorted(
        [
            dict(
                model=m,
                provider=g[0]["provider"],
                percentageOfTotal=100 * totals(g)["cost"] / totals(rows)["cost"],
                **totals(g),
            )
            for m, g in group(rows, "model").items()
        ],
        key=lambda m: -m["cost"],
    )


def projects(rows):
    result = []
    for name, g in group(rows, "project").items():
        t = totals(g)
        prov = [
            dict(
                provider=p,
                models=list(group(b, "model")),
                percentageOfTotal=100 * totals(b)["cost"] / t["cost"],
                **totals(b),
            )
            for p, b in group(g, "provider").items()
        ]
        dd = daily(g)
        subset = [row for row in g if row["provider"] == "claude-code"]
        result.append(
            dict(
                project=name,
                totalCost=t.pop("cost"),
                **t,
                models=models(g),
                providers=prov,
                dailyBreakdown=dd,
                activeDays=len(dd),
                firstUsed=days[dd[0]["date"]] - 540000,
                lastUsed=days[dd[-1]["date"]] - 5000,
                subagentTokens=totals(subset)["totalTokens"] // 5,
                subagentCost=round(totals(subset)["cost"] / 5, 4),
                subagentRecords=len(subset),
            )
        )
    return sorted(result, key=lambda p: -p["totalTokens"])


def rates(rows, scope):
    cards = []
    for m in models(rows):
        prices = {
            "codex": [5, 30, 1.3333333333, 0, 0, 30],
            "cursor": [10, 40, 0, 0, 0, 0],
            "claude-code": [5, 25, 0.5, 6.25, 10, 0],
        }[m["provider"]]
        fields = [
            "input",
            "output",
            "cacheRead",
            "cacheWrite",
            "cacheWrite1h",
            "reasoning",
        ]
        assert (
            abs(
                sum(m.get(k + "Tokens", 0) * v for k, v in zip(fields, prices)) / 1e6
                - m["cost"]
            )
            < 1e-5
        )
        cards.append(
            dict(
                model=m["model"],
                provider=m["provider"],
                source=dict(tier="seeded"),
                rates={
                    k: dict(perMillion=v or None, derived=False)
                    for k, v in zip(fields, prices)
                },
                usage=m,
                effectivePerMillion=m["cost"] * 1e6 / m["totalTokens"],
            )
        )
    return dict(
        models=cards, scope=scope, pricingUnavailable=False, registryMtime=epoch
    )


today = group(records, "date")[day]
signals = data["signals"]
signals["subagentToday"] = dict(cost=0.2, records=1, share=0.2 / 2.45)
for p in signals["projectContextToday"]:
    p["lastUsed"] = epoch - 5000


def redate(v):
    if isinstance(v, dict):
        return {k: redate(f) for k, f in v.items()}
    if isinstance(v, list):
        return list(map(redate, v))
    if isinstance(v, (int, float)) and 1.78e12 < v < 1.79e12:
        return epoch + (v - 1788688800000)
    return v


d = dict(
    signals=redate(signals),
    projects=projects(today),
    allProjects=projects(records),
    details=projects(records),
    models=models(today),
    allModels=models(records),
    daily=daily(records),
    records=records,
    rates=rates(today, "today"),
    allRates=rates(records, "all"),
    streak=longest,
)
assert totals(today)["totalTokens"] == 1_000_000 and totals(today)["cost"] == 2.45
assert sum(p["totalTokens"] for p in d["details"]) == totals(records)["totalTokens"]

sample = d
sample["people"] = [
    dict(
        project=p,
        provider=v,
        name=n,
        child=c,
        group=g,
        tokens=t,
        cost=cost,
        responses=1,
    )
    for p, v, n, c, g, t, cost in [
        ("sample-web", "claude-code", "Coordinator", False, "Team · Web", 280000, 0.80),
        ("sample-web", "claude-code", "Reviewer", True, "Team · Web", 70000, 0.20),
        ("sample-web", "cursor", "Designer", False, "Team · Web", 25000, 0.40),
        ("sample-api", "codex", "Builder", False, "Swarm · API", 410000, 0.70),
        ("sample-api", "codex", "Tester", False, "Swarm · API", 215000, 0.35),
    ]
]
verify(sample)
sample["signals"]["burnRate"]["recordsInWindow"] = len(sample["people"])
sample["daily"][-1]["records"] = len(sample["people"])

Path(sys.argv[1]).write_text(json.dumps(sample, allow_nan=False))
