"""What a model asks for is done or refused, never passed over (ADR-0008)."""

import datetime
import unittest

from kerangka.engine.cells import Clock, Unknown
from kerangka.engine.engine import ReferenceEngine

LOCKED = {"type": "bool", "compute": {"$expr": "==", "args": [{"$bind": "status"}, {"literal": "open"}]}}
STORED = {"id": "d-1", "status": "open", "title": "Draft", "createdBy": "u-1"}


def engine(transition=None, meta=None, **entity):
    fields = {name: {"type": "string"} for name in ("id", "status", "title", "createdBy", "team")}
    fields["locked"] = LOCKED
    fields.update(entity.pop("fields", {}))
    transitions = {"close": {"from": "open", "to": "closed", **(transition or {})}}
    doc = {"key": "id", "fields": fields, "workflow": {"field": "status", "transitions": transitions}, **entity}
    return ReferenceEngine({"meta": meta or {}, "entities": {"Doc": doc}})


class TestFailClosed(unittest.TestCase):
    def test_a_guard_knows_the_actor(self):
        not_the_author = {"$expr": "!=", "args": [{"$bind": "actor.id"}, {"$bind": "createdBy"}]}
        not_locked = {"$expr": "!", "args": [{"$bind": "locked"}]}
        for guard, actor, code in (
            (not_the_author, {"id": "u-1"}, "GUARD_FAILED"),
            (not_the_author, {"id": "u-2"}, None),
            (not_locked, {"id": "u-2"}, "GUARD_UNSUPPORTED"),
        ):
            got = engine({"when": guard}).transition("Doc", STORED, "close", actor)
            self.assertEqual((got.ok, got.error), (code is None, code))

    def test_a_permission_does_not_hold_on_a_field_without_a_value(self):
        got = engine(permissions={"update": {"lead": "!locked"}}).can_operate("Doc", "update", {"roles": ["lead"]}, STORED)
        self.assertFalse(got.allowed)

    def test_statements_are_run_or_refused(self):
        for transition, code in (
            ({"then": [{"set": {"title": "addDays(today(), 3)"}}]}, "STATEMENT_UNSUPPORTED"),
            ({"then": [{"set": {"title": "actor.id"}}]}, "STATEMENT_UNSUPPORTED"),
            ({"then": [{"fail": {"code": "X"}}]}, "STATEMENT_UNSUPPORTED"),
            ({"then": [{"emit": "Closed", "data": "record"}]}, "STATEMENT_UNSUPPORTED"),
            ({"then": [{"sett": {}}]}, "STATEMENT_UNKNOWN"),
            ({"emit": "Closed"}, "STATEMENT_UNKNOWN"),
        ):
            got = engine(transition).transition("Doc", STORED, "close")
            self.assertEqual((got.ok, got.error, got.record), (False, code, None), transition)

    def test_events_are_raised_with_the_values_of_the_record(self):
        got = engine({
            "then": [{"set": {"title": "'Final'"}}, {"emit": "First", "data": {"title": "title", "to": "high-risk"}}],
            "emit": ["Closed", {"name": "Named", "data": {"title": "title"}}],
        }).transition("Doc", STORED, "close")
        self.assertEqual(got.events, [
            {"name": "First", "data": {"title": "Final", "to": "high-risk"}},
            {"name": "Closed", "data": {}},
            {"name": "Named", "data": {"title": "Final"}},
        ])

    def test_list_conditions(self):
        same_team = ["==", ["get", "team"], ["actor", "team"]]
        kept = ["==", ["get", "deleted"], False]
        for where, record, actor, keeps in (
            (same_team, {"team": "sales"}, {"team": "sales"}, True),
            (same_team, {}, {}, False),
            (["and", kept, same_team], {}, {}, False),
            (kept, {}, {}, True),
            (kept, {"deleted": True}, {}, False),
            (["not", kept], {}, {}, False),
        ):
            self.assertEqual(engine().eval_filter(where, record, actor), keeps, (where, record))

    def test_reads_are_refused_without_what_narrows_them(self):
        self.assertEqual(engine(readFilter=False).authorize_read("Doc").code, "READ_FILTER_NOT_COMPILED")
        self.assertFalse(engine(traits=["std:tenantScoped"]).authorize_read("Doc", {"id": "u-1"}).allowed)

    def test_rules_and_invariants(self):
        titled = {"$expr": "isSet", "args": [{"$bind": "title"}]}
        subject = engine(rules=[{"id": "titled", "check": titled}], invariants=[{"id": "free", "assert": {"$bind": "locked"}}])
        codes = [error.code for error in subject.validate("Doc", {"id": "d-1", "status": "open"}).errors]
        self.assertEqual(codes, ["RULE_FAILED", "INVARIANT_UNSUPPORTED"])

    def test_defaults_and_the_day_of_the_application(self):
        subject = engine(fields={"on": {"type": "date", "default": "today()"}, "due": {"type": "date", "default": "addDays(today(), 3)"}})
        record = subject.compute("Doc", STORED)
        datetime.date.fromisoformat(record["on"])
        self.assertNotIn("due", record)
        self.assertEqual([error.code for error in subject.validate("Doc", record).errors], ["DEFAULT_UNSUPPORTED"])
        late = datetime.datetime(2026, 3, 1, 20, tzinfo=datetime.timezone.utc)
        self.assertEqual(Clock(late).today(), "2026-03-01")
        self.assertEqual(Clock(late, "Asia/Jakarta").today(), "2026-03-02")
        with self.assertRaises(Unknown):
            Clock(late, "Mars/Olympus").today()


if __name__ == "__main__":
    unittest.main()
