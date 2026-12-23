"""The shared conformance cases, which every engine answers alike."""

import json
import unittest
from pathlib import Path

from kerangka.engine.engine import ReferenceEngine

CASES = Path(__file__).resolve().parents[3] / "conformance" / "cases"


def read_suite(name):
    return json.loads((CASES / f"{name}.json").read_text(encoding="utf-8"))["cases"]


class TestConformance(unittest.TestCase):
    def test_decision_tables(self):
        engine = ReferenceEngine({"entities": {}})
        cases = read_suite("decision-tables")
        self.assertTrue(cases)
        for case in cases:
            with self.subTest(case["id"]):
                given, expected = case["input"], case["expect"]
                got = engine.decide(given["table"], given["values"])
                self.assertEqual(got["matched"], expected["matched"], got)
                self.assertEqual(got.get("code"), expected.get("code"))
                self.assertEqual(got.get("outputs"), expected.get("outputs"))


if __name__ == "__main__":
    unittest.main()
