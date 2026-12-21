"""Exercise the offline adapter with fictional, single-day, local records."""

import datetime as dt
import json
import tempfile
import unittest
from pathlib import Path

import snapshot


class TestSnapshot(unittest.TestCase):
    def setUp(self):
        day = dt.datetime(2026, 12, 20, 12)
        self.stamp = int(day.timestamp() * 1000)
        self.main = dict(
            apiCallId="shared-id",
            sourceFile="root.jsonl",
            timestamp=self.stamp,
            provider="codex",
            project="one",
            model="demo",
            inputTokens=21,
            outputTokens=10,
            cacheReadTokens=70,
            cacheWriteTokens=5,
            cacheWrite1hTokens=4,
            reasoningTokens=2,
            cost=1.5,
            usage={"cost": "calculated"},
        )
        self.child = dict(
            self.main,
            provider="claude-code",
            isSubagent=True,
            sourceFile="child.jsonl",
            cost=0.5,
        )
        self.journal = dict(
            date="2026-12-20",
            seen={"a": [self.main, self.child]},
            carried={"b": [dict(self.main, sourceFile="old.jsonl")]},
        )

    def test_grouping_is_a_partition(self):
        rows = snapshot.canonical(self.journal)
        data = snapshot.make(
            rows,
            self.journal["date"],
            self.stamp,
            lambda path, provider: (
                {"teamName": "Web"} if path == "root.jsonl" else {"swarmName": "Review"}
            ),
        )
        snapshot.verify(data)
        self.assertEqual(len(rows), 2)
        self.assertEqual(len(data["projects"]), 1)
        self.assertEqual(len(data["models"]), 2)
        self.assertEqual(
            {p["group"] for p in data["people"]}, {"Team · Web", "Swarm · Review"}
        )
        project = data["projects"][0]
        self.assertEqual((project["totalTokens"], project["totalCost"]), (216, 2.0))
        self.assertEqual(
            (project["subagentTokens"], project["subagentCost"]), (108, 0.5)
        )
        self.assertEqual(sum(p["responses"] for p in data["people"]), 2)

    def test_conflicts_and_wrong_days_fail_closed(self):
        for changed in (
            {"inputTokens": 0},
            {"timestamp": self.stamp - 86400000},
            {"apiCallId": ""},
        ):
            with self.subTest(changed=changed), self.assertRaises(AssertionError):
                snapshot.canonical(
                    dict(self.journal, carried={"b": [dict(self.main, **changed)]})
                )

    def test_zero_placeholder_and_private_export(self):
        self.journal["seen"]["a"].append(
            dict(
                self.child,
                apiCallId="placeholder",
                cost=0,
                cacheWrite1hTokens=0,
                **dict.fromkeys(snapshot.fields, 0),
            )
        )
        self.assertEqual(len(snapshot.canonical(self.journal)), 2)
        with tempfile.TemporaryDirectory() as tmp:
            src, dst = Path(tmp) / "day.json", Path(tmp) / "usage.json"
            original = json.dumps(self.journal)
            src.write_text(original)
            snapshot.export(src, dst)
            self.assertEqual(src.read_text(), original)
            self.assertEqual(dst.stat().st_mode & 0o777, 0o400)
            for raw in ("root.jsonl", "shared-id", "sourceFile", "apiCallId"):
                self.assertNotIn(raw, dst.read_text())
            with self.assertRaises(FileExistsError):
                snapshot.export(src, dst)
