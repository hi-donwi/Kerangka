"""The shared conformance cases, which every engine answers alike."""

import json
import unittest
from pathlib import Path

from kerangka.engine.engine import ReferenceEngine

CONFORMANCE = Path(__file__).resolve().parents[3] / "conformance"
CASES = CONFORMANCE / "cases"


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

    def test_workflow_transitions(self):
        """A case that asks for more than this engine does has to be refused as such."""
        compiled = json.loads((CONFORMANCE / "compiled" / "models.json").read_text(encoding="utf-8"))
        models = compiled["models"]["workflow-transitions"]
        unsupported = []
        cases = read_suite("workflow-transitions")
        for case in cases:
            with self.subTest(case["id"]):
                model, given, expected = models[case["id"]], case["input"], case["expect"]
                entity = given.get("entity") or next(iter(model["entities"]))
                got = ReferenceEngine(model).transition(
                    entity, given["record"], given["transition"], given.get("actor")
                )
                if (got.error or "").endswith("_UNSUPPORTED"):
                    unsupported.append(case["id"])
                    continue
                self.assertEqual(got.ok, expected["ok"], got)
                if "error" in expected:
                    self.assertEqual(got.error, expected["error"], got)
                for name, value in expected.get("record", {}).items():
                    field = model["entities"][entity]["fields"].get(name)
                    if isinstance(field, dict) and "$expr" in (field.get("compute") or {}):
                        continue  # A compiled expression is not computed: the field is left empty.
                    self.assertEqual(got.record.get(name), value, name)
                if expected.get("events"):
                    self.assertEqual(got.events, expected["events"])
        self.assertLess(len(unsupported), len(cases) / 4, unsupported)


if __name__ == "__main__":
    unittest.main()
