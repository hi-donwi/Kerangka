"""The values of object types (ADR-0066)."""

import unittest

from kerangka.engine.engine import ReferenceEngine

LENGTH_OF_THREE = {"$expr": "==", "args": [{"$expr": "len", "args": [{"$bind": "currency"}]}, {"literal": 3}]}

MODEL = {
    "kir": "0.1",
    "app": "types",
    "types": {
        "Money": {
            "fields": {
                "amount": {"type": "decimal", "required": True},
                "currency": {"type": "string", "required": True, "default": "USD"},
            },
            "rules": [{"id": "Money_rule_1", "message": "three letters", "check": LENGTH_OF_THREE}],
        }
    },
    "entities": {
        "Line": {"embedded": True, "fields": {"price": {"type": "Money"}}},
        "Doc": {
            "fields": {
                "total": {"type": "Money"},
                "parts": {"type": "list", "element": {"type": "Money"}},
                "lines": {"type": "list", "element": {"type": "ref", "target": "Line"}},
            }
        },
    },
}


CASES = [
    ({"total": {"amount": "1.00"}}, []),
    ({"total": ""}, []),
    ({"total": "1.00"}, [("TYPE_MISMATCH", "total")]),
    ({"total": {"amount": "1.00", "currency": "TOOLONG"}}, [("RULE_FAILED", "total")]),
    ({"total": {"amount": "1.00", "extra": 1}}, [("UNKNOWN_FIELD", "total.extra")]),
    ({"parts": [{"currency": "USD"}]}, [("REQUIRED_FIELD", "parts.0.amount")]),
    ({"lines": [{"price": {"amount": "x"}}]}, [("INVALID_DECIMAL", "lines.0.price.amount")]),
]


class TestValueTypes(unittest.TestCase):
    def found(self, model, record):
        errors = ReferenceEngine(model).validate("Doc", record).errors
        return [(error.code, error.field) for error in errors]

    def test_a_value_of_an_object_type_holds_what_its_type_says(self):
        for record, expected in CASES:
            with self.subTest(record=record):
                self.assertEqual(self.found(MODEL, record), expected)

    def test_a_type_that_was_not_compiled_refuses_its_values(self):
        model = {
            "kir": "0.1",
            "app": "types",
            "types": {"Money": {"fields": {"amount": "decimal!"}}},
            "entities": {"Doc": {"fields": {"total": {"type": "Money"}}}},
        }
        self.assertEqual(self.found(model, {"total": {"amount": "1.00"}}), [("TYPE_UNSUPPORTED", "total")])
