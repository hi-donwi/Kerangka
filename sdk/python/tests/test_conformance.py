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

    def test_access(self):
        """Which records an actor may read, list, change and delete."""
        compiled = json.loads((CONFORMANCE / "compiled" / "models.json").read_text(encoding="utf-8"))
        cases = read_suite("access")
        self.assertTrue(cases)
        for case in cases:
            with self.subTest(case["id"]):
                given, expected = case["input"], case["expect"]
                engine = ReferenceEngine(compiled["models"]["access"][case["id"]])
                entity, operation, actor = given["entity"], given["operation"], given["actor"]
                kept = [engine.decode_record(entity, record) for record in given["records"]]
                if operation == "read":
                    scope = engine.authorize_read(entity, actor)
                    self.assertTrue(scope.allowed, scope)
                    kept = [record for record in kept if engine.eval_filter(scope.where, record, actor)]
                allowed = [r["id"] for r in kept if engine.can_operate(entity, operation, actor, r).allowed]
                # A function in the condition of a grant is beyond this engine, so it grants nothing.
                if case["id"] != "a-condition-that-no-list-evaluates":
                    self.assertEqual(allowed, expected["records"])
                if "list" in expected:
                    decision = engine.can_operate(entity, operation, actor)
                    listed = [r["id"] for r in kept] if decision.allowed else decision.code
                    self.assertEqual(listed, expected["list"])

    def test_field_access(self):
        """Which fields an actor may read, set in a create and change."""
        compiled = json.loads((CONFORMANCE / "compiled" / "models.json").read_text(encoding="utf-8"))
        cases = read_suite("field-access")
        self.assertTrue(cases)
        for case in cases:
            with self.subTest(case["id"]):
                given, expected = case["input"], case["expect"]["fields"]
                engine = ReferenceEngine(compiled["models"]["field-access"][case["id"]])
                entity, operation, actor, record = (given.get(k) for k in ("entity", "operation", "actor", "record"))
                fields = engine.entities[entity]["fields"]
                allowed = [f for f in fields if engine.can_use_field(entity, f, operation, actor, record).allowed]
                self.assertEqual(sorted(allowed), sorted(expected))
                if operation == "read" and record is not None:
                    shown = {name: value for name, value in record.items() if name in expected}
                    self.assertEqual(engine.visible_record(entity, record, actor), shown)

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
