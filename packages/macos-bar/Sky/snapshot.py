"""Make one scoped, local point-in-time view. Never invoke a daemon or a parser."""

import argparse
import collections
import datetime as dt
import json
import math
import os
import re
from pathlib import Path

if not __debug__:
    raise RuntimeError("The snapshot checks require Python without optimization")
fields = (
    "inputTokens outputTokens cacheReadTokens cacheWriteTokens reasoningTokens".split()
)


def group(rows, key):
    out = collections.defaultdict(list)
    for r in rows:
        out[key(r) if callable(key) else r[key]].append(r)
    return out


def totals(rows):
    t = {k: sum(r[k] for r in rows) for k in fields}
    return dict(
        totalTokens=sum(t.values()), cost=math.fsum(r["cost"] for r in rows), **t
    )


def costbasis(rows):
    e = [r for r in rows if r["usage"]["cost"] == "calculated"]
    t = [r for r in rows if r["usage"]["cost"] == "direct"]
    assert len(e) + len(t) == len(rows)
    return dict(
        estimatedCost=totals(e)["cost"],
        reportedCost=totals(t)["cost"],
        unclassifiedCost=0,
        estimatedRecords=len(e),
        reportedRecords=len(t),
        unavailableRecords=0,
    )


def breakdown(rows, key):
    total = totals(rows)
    result = []
    for name, g in group(rows, key).items():
        t = totals(g)
        pct = 100 * (
            t["cost"] / total["cost"]
            if total["cost"]
            else t["totalTokens"] / total["totalTokens"]
        )
        result.append(
            dict(
                provider=g[0]["provider"],
                percentageOfTotal=pct,
                **(
                    dict(models=sorted({r["model"] for r in g}))
                    if key == "provider"
                    else dict(model=g[0]["model"])
                ),
                **t,
            )
        )
    return sorted(result, key=lambda m: -m["totalTokens"])


def by_model(x):
    return x["provider"], x["model"]


def models(rows):
    return breakdown(rows, by_model)


def daily(rows, date):
    return [dict(date=date, records=len(rows), **totals(rows))]


def projects(rows, date):
    result = []
    for n, g in group(rows, "project").items():
        t = totals(g)
        sub = [r for r in g if r.get("isSubagent")]
        st = totals(sub)
        times = [r["timestamp"] for r in g]
        result.append(
            dict(
                project=n,
                totalCost=t.pop("cost"),
                **t,
                models=models(g),
                providers=breakdown(g, "provider"),
                dailyBreakdown=daily(g, date),
                activeDays=1,
                firstUsed=min(times),
                lastUsed=max(times),
                subagentTokens=st["totalTokens"],
                subagentCost=st["cost"],
                subagentRecords=len(sub),
            )
        )
    return sorted(result, key=lambda p: -p["totalTokens"])


def canonical(j):
    seen = {}
    for bucket in ["seen", "carried"]:
        for block in j[bucket].values():
            for r in block:
                key = r["provider"], r["apiCallId"]
                assert key[1] and r["project"] and r["model"]
                assert (
                    dt.datetime.fromtimestamp(r["timestamp"] / 1000).date().isoformat()
                    == j["date"]
                )
                assert all(isinstance(r[k], int) and r[k] >= 0 for k in fields)
                assert math.isfinite(r["cost"]) and r["cost"] >= 0
                if key in seen:
                    prev = seen[key]
                    # Only exact duplicate usage is safe to collapse in this snapshot.
                    assert all(
                        prev.get(k) == r.get(k)
                        for k in (
                            *fields,
                            "cost",
                            "model",
                            "project",
                            "timestamp",
                            "isSubagent",
                            "cacheWrite1hTokens",
                            "usage",
                        )
                    )
                else:
                    seen[key] = r
    return [r for r in seen.values() if any(r[k] for k in fields) or r["cost"]]


def safe(name):
    if isinstance(name, str) and re.fullmatch(r"[\w. /-]{1,48}", name):
        return name


def metadata(path, provider):
    # Only local metadata from provider-owned paths. No prompts or messages are exported.
    f = Path(path).resolve()
    if not f.is_file() or f.suffix != ".jsonl":
        return {}
    try:
        if provider == "codex" and f.is_relative_to(Path.home() / ".codex/sessions"):
            with f.open("rb") as f1:
                line = json.loads(f1.readline(4 * 1024 * 1024))
            if line["type"] == "session_meta":
                return line["payload"]
        if (
            provider == "claude-code"
            and f.is_relative_to(Path.home() / ".claude/projects")
            and f.parent.name == "subagents"
        ):
            m = f.with_suffix(".meta.json")
            if m.is_file() and not m.is_symlink() and m.stat().st_size < 1000000:
                return json.loads(m.read_bytes())
    except (ValueError, OSError, KeyError):
        pass
    return {}


def participants(rows, metadata_reader):
    # Explicit team/swarm tags win. Parent links describe a run, not necessarily a team.
    links = {}
    lab = {}
    roles = {}
    tags = {}
    for (provider, path, sub), rs in group(
        rows, lambda r: (r["provider"], r["sourceFile"], bool(r.get("isSubagent")))
    ).items():
        m = metadata_reader(path, provider)
        p = Path(path)
        key = (provider, path, sub)
        stem = p.stem
        root = None
        if provider == "claude-code":
            root = p.parent.parent.name if p.parent.name == "subagents" else stem
            label = safe(m.get("agentName")) or safe(m.get("agentType"))
        elif provider == "codex":
            root = m.get("parent_thread_id") or m.get("id")
            label = safe(m.get("agent_nickname")) or safe(
                (m.get("agent_path") or "").split("/")[-1]
            )
        else:
            label = None
        if root:
            links[key] = (provider, root)
        lab[key] = label or ("Subagent" if sub else "Session")
        roles[key] = sub
        for kind in ("team", "swarm"):
            value = safe(m.get(kind + "Name")) or safe(m.get(kind + "_name"))
            ident = m.get(kind + "Id") or m.get(kind + "_id") or value
            if ident:
                tags[key] = (kind.title(), str(ident), value)
    labels = {}
    names = {}
    serial = collections.Counter()

    def name(key):
        if key not in names:
            provider = key[0]
            serial[provider] += 1
            names[key] = lab[key] + " · " + str(serial[provider]).zfill(2)
        return names[key]

    def grouping(r):
        key = (r["provider"], r["sourceFile"], bool(r.get("isSubagent")))
        if key in tags:
            k, i, v = tags[key]
            g = (k, key[0], i)
            if g not in labels:
                labels[g] = k + " · " + (v or str(len(labels) + 1))
            bundle = labels[g]
        elif key in links:
            g = links[key]
            if g not in labels:
                labels[g] = "Run " + str(len(labels) + 1).zfill(2)
            bundle = labels[g]
        else:
            bundle = "No group recorded"
        return (r["project"], key[0], name(key), roles[key], bundle)

    data = []
    for (proj, prov, agent, child, bundle), g in group(
        sorted(rows, key=lambda x: x["timestamp"]), grouping
    ).items():
        t = totals(g)
        data.append(
            dict(
                project=proj,
                provider=prov,
                name=agent,
                child=child,
                group=bundle,
                tokens=t["totalTokens"],
                cost=t["cost"],
                responses=len(g),
            )
        )
    return data


def make(rows, date, stamp, metadata_reader=lambda path, provider: {}):
    t = totals(rows)
    amt = t["cost"]
    sub = [r for r in rows if r.get("isSubagent")]
    st = totals(sub)
    comp = [r for r in rows if r.get("kind") == "compaction"]
    ct = totals(comp)
    recent = [r for r in rows if stamp - 3600000 < r["timestamp"] <= stamp]
    rt = totals(recent)
    i, c, w = t["inputTokens"], t["cacheReadTokens"], t["cacheWriteTokens"]
    a = max(i + c + w, 1)
    signals = dict(
        costBasisToday=costbasis(rows),
        modelCostBasisToday={
            p + "::" + m: costbasis(g) for (p, m), g in group(rows, by_model).items()
        },
        burnRate=dict(
            costPerHour=rt["cost"],
            tokensPerHour=rt["totalTokens"],
            windowMinutes=60,
            recordsInWindow=len(recent),
        ),
        cacheHitToday=dict(
            inputTokens=i,
            cacheReadTokens=c,
            cacheWriteTokens=w,
            rate=c / max(i + c, 1),
            canonicalRate=c / a,
            missRate=(i + w) / a,
            freshInputShare=i / a,
            cacheWriteShare=w / a,
        ),
        pace=dict(typicalCostByNow=0, actualCostByNow=amt, daysOfHistory=0),
        compactionToday=dict(
            cost=ct["cost"],
            tokens=ct["totalTokens"],
            share=ct["cost"] / amt if amt else 0,
            events=len(comp),
        ),
        subagentToday=dict(
            cost=st["cost"],
            records=len(sub),
            tokens=st["totalTokens"],
            share=st["totalTokens"] / t["totalTokens"],
            shareBasis="tokens",
        ),
        reasoningToday=dict(
            tokens=t["reasoningTokens"],
            outputTokens=t["outputTokens"],
            share=t["reasoningTokens"] / max(t["outputTokens"], 1),
            records=sum(r["reasoningTokens"] > 0 for r in rows),
        ),
        toolCallsToday=dict(byTool=[], totalCost=0, callCount=0, turnsWithTools=0),
    )
    records = [
        dict(date=date, project=p, provider=v, model=m, **totals(g))
        for (p, v, m), g in group(rows, lambda r: (r["project"], *by_model(r))).items()
    ]
    rates = dict(models=[], scope="today", pricingUnavailable=True, registryMtime=0)
    ps = projects(rows, date)
    ms = models(rows)
    return dict(
        stamp=stamp,
        people=participants(rows, metadata_reader),
        signals=signals,
        projects=ps,
        allProjects=ps,
        details=ps,
        models=ms,
        allModels=ms,
        daily=daily(rows, date),
        records=records,
        rates=rates,
        allRates=dict(rates, scope="all"),
        streak=1,
    )


def verify(data):
    t = data["daily"][-1]
    ps = data["people"]
    assert (
        sum(r["tokens"] for r in ps) == t["totalTokens"]
        and abs(math.fsum(r["cost"] for r in ps) - t["cost"]) < 1e-6
    )
    for p in data["projects"]:
        g = [r for r in ps if r["project"] == p["project"]]
        assert (
            sum(r["tokens"] for r in g) == p["totalTokens"]
            and abs(math.fsum(r["cost"] for r in g) - p["totalCost"]) < 1e-6
        )
        assert sum(r["tokens"] for r in g if r["child"]) == p.get("subagentTokens", 0)
        assert (
            abs(sum(r["cost"] for r in g if r["child"]) - p.get("subagentCost", 0))
            < 1e-6
        )
        for v in p["providers"]:
            vg = [r for r in g if r["provider"] == v["provider"]]
            assert (
                sum(r["tokens"] for r in vg) == v["totalTokens"]
                and abs(sum(r["cost"] for r in vg) - v["cost"]) < 1e-6
            )
    print(
        len(ps),
        "participant rows,",
        len(data["projects"]),
        "projects, totals reconciled.",
    )


def export(source, output, include_metadata=False):
    if output.resolve().is_relative_to(Path(__file__).resolve().parents[3]):
        raise ValueError("Choose a private destination outside the repository")
    if output.resolve().is_relative_to(Path.home() / ".cache/tokmeter"):
        raise ValueError("Keep the ledger separate from exported views")
    with source.open("rb") as f:
        stamp = int(os.fstat(f.fileno()).st_mtime * 1000)
        journal = json.load(f)
    rows = canonical(journal)
    if not rows or totals(rows)["totalTokens"] <= 0:
        raise ValueError("The journal has no token usage")
    options = {"metadata_reader": metadata} if include_metadata else {}
    data = make(rows, journal["date"], stamp, **options)
    verify(data)
    encoded = json.dumps(data, allow_nan=False).encode()
    with os.fdopen(
        os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o400), "wb"
    ) as file:
        file.write(encoded)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="A private copy of one day's journal")
    parser.add_argument(
        "output", type=Path, help="New owner-only file outside the repository"
    )
    parser.add_argument(
        "--metadata",
        action="store_true",
        help="Include local Claude and Codex session labels and parent links",
    )
    args = parser.parse_args()
    export(args.source, args.output, args.metadata)
