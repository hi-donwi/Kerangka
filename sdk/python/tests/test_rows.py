"""What an embedded entity declares holds for its rows."""

import unittest

from kerangka.engine.engine import ReferenceEngine


def _call_sum(name):
    return {"type": "call", "func": "sum", "args": [{"type": "ref", "name": name}]}


MODEL = {
    "kir": "0.1",
    "app": "rows",
    "entities": {
        "Part": {"embedded": True, "fields": {"qty": {"type": "int"}, "unitPrice": {"type": "int"}}},
        "Line": {
            "embedded": True,
            "fields": {
                "qty": {"type": "int"},
                "parts": {"type": "list", "element": {"type": "ref", "target": "Part"}},
                "unitPrice": {"type": "int", "compute": _call_sum("parts")},
            },
            "rules": [
                {
                    "id": "qty",
                    "message": "a quantity",
                    "field": "qty",
                    "check": {"$expr": ">", "args": [{"$bind": "qty"}, {"literal": 0}]},
                }
            ],
            "invariants": [
                {"id": "few", "message": "at most 10", "assert": {"$expr": "<=", "args": [{"$bind": "qty"}, {"literal": 10}]}}
            ],
        },
        "Order": {
            "fields": {
                "status": {"type": "string"},
                "lines": {"type": "list", "element": {"type": "ref", "target": "Line"}},
                "total": {"type": "int", "compute": _call_sum("lines")},
            },
            "workflow": {"field": "status", "initial": "draft", "transitions": {"place": {"from": "draft", "to": "placed"}}},
        },
    },
}


class TestRows(unittest.TestCase):
    def setUp(self):
        self.engine = ReferenceEngine(MODEL)

    def test_a_row_is_held_to_its_entity(self):
        cases = [
            ([{"qty": 1}], []),
            ([{"qty": 1}, {"qty": 0}], [("RULE_FAILED", "lines.1.qty")]),
            ([{"qty": 11}], [("INVARIANT_FAILED", "lines.0")]),
        ]
        for lines, expected in cases:
            with self.subTest(lines=lines):
                errors = self.engine.validate("Order", {"lines": lines}).errors
                self.assertEqual([(error.code, error.field) for error in errors], expected)

    def test_rows_are_computed_before_the_record_reads_them(self):
        record = {"lines": [{"qty": 2, "unitPrice": 99, "parts": [{"qty": 3, "unitPrice": 4}]}]}
        computed = self.engine.compute("Order", record)
        self.assertEqual(computed["lines"][0]["unitPrice"], 12)
        self.assertEqual(computed["total"], 24)
        self.assertEqual(record["lines"][0]["unitPrice"], 99)

    def test_a_row_invariant_holds_after_a_transition(self):
        done = self.engine.transition("Order", {"status": "draft", "lines": [{"qty": 11}]}, "place")
        self.assertFalse(done.ok)
        self.assertEqual(done.error, "INVARIANT_FAILED")
