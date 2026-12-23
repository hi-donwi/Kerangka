"""The statements of a transition, and the cells they hold (spec/semantics/cells.md).

`resolveCell` and `applyStatements` in packages/engine-ts/src/engine.ts are the reference. This
engine runs `set` and `emit`, and evaluates less than the reference does. What it cannot run or
evaluate refuses the transition (ADR-0008): a skipped statement, or the text of an expression in
place of its value, would be stored as if the model had been followed.
"""

import datetime
import json
import re
from dataclasses import dataclass
from typing import Any, Callable, Dict, List, Optional, Set
from zoneinfo import ZoneInfo

from .eval import eval_node, resolve_path

_PATH = re.compile(r"[A-Za-z_]\w*(\.[A-Za-z_]\w*)*", re.ASCII)
_NUMBER = re.compile(r"\d+(\.\d+)?", re.ASCII)
_ARITHMETIC = re.compile(r"\s*[-+*/%]\s*")
# A text with none of these does not parse as an expression, unless it is one path or one number.
_OPERATORS = re.compile(r"[-+*/%!<>=&|()\[\]'\"]")
_CALL = re.compile(r"([A-Za-z_]\w*)\s*\(.*\)", re.ASCII | re.DOTALL)
_NOW = re.compile(r"now\s*\(\s*\)")
_TODAY = re.compile(r"today\s*\(\s*\)")
_CONSTANTS = ("true", "false", "null")
# The functions of K1, in packages/k1/src/builtins.ts and its evaluator.
_FUNCTIONS = frozenset(
    "abs addDays addDuration avg ceil clamp coalesce concat contains count diffDays exp floor if in isSet "
    "isUnchanged len log log10 lower max min now pow power round sqrt startsWith sum today trim upper "
    "and or not neg eq neq lt lte gt gte add subtract multiply divide mod".split()
)
# The names a path may begin with, of which a default that is one word is none.
_SCOPES = ("event", "eventMetadata", "record", "state", "data", "user", "actor", "input")
# The statements of the vocabulary that only the reference runs.
_LACKING = ("if", "append", "remove", "create", "transition", "call", "fail", "timer", "after")


class Refused(Exception):
    """A statement this engine does not run, with the code and the reason of the refusal."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


class Unknown(Exception):
    """A cell this engine cannot evaluate."""


@dataclass
class Clock:
    """The moment of an operation, in the time zone of the application."""

    now: datetime.datetime
    timezone: Optional[str] = None

    def moment(self) -> str:
        utc = self.now.astimezone(datetime.timezone.utc)
        return utc.isoformat(timespec="milliseconds").replace("+00:00", "Z")

    def today(self) -> str:
        """The day in `meta.timezone`, or in UTC for an application that names none."""
        zone: datetime.tzinfo = datetime.timezone.utc
        if self.timezone not in (None, "", "UTC"):
            try:
                zone = ZoneInfo(self.timezone)
            except (KeyError, ValueError, OSError, TypeError) as error:
                raise Unknown(f"no data of the time zone {self.timezone}") from error
        return self.now.astimezone(zone).date().isoformat()


class Cells:
    """Resolves the cells of a statement against a record."""

    def __init__(
        self,
        record: Dict[str, Any],
        clock: Clock,
        left_empty: Callable[[Dict[str, Any]], Set[str]],
        is_event: bool = False,
    ):
        self.record = record
        self.clock = clock
        # The computed fields that this engine has no value for.
        self.left_empty = left_empty
        # The data of an event sees neither the actor nor the input.
        self.is_event = is_event

    def resolve(self, cell: Any) -> Any:
        if isinstance(cell, str):
            return self._text(cell)
        if isinstance(cell, list):
            return [self.resolve(item) for item in cell]
        if not isinstance(cell, dict):
            return cell
        if isinstance(cell.get("operator"), str):
            raise Unknown()
        if "literal" in cell:
            return cell["literal"]
        if "$bind" in cell or "$expr" in cell:
            supported, value = eval_node(self._filled(cell))
            if not supported or value is None:
                raise Unknown()  # Without a value the node itself would stand in the record.
            return value
        return {name: self.resolve(entry) for name, entry in cell.items()}

    def _text(self, cell: str) -> Any:
        text = cell.strip()
        if len(text) > 1 and text[0] in "'\"" and text[-1] == text[0]:
            return text[1:-1]
        if _NOW.fullmatch(text):
            return self.clock.moment()
        if _TODAY.fullmatch(text):
            return self.clock.today()
        if text in _CONSTANTS or _NUMBER.fullmatch(text):
            return cell
        if _PATH.fullmatch(text):
            value = self._path(text)
            return cell if value is None else value
        if not _OPERATORS.search(text):
            return cell
        # Words with an operator between them are an expression, which has no value when one of
        # them has none. So `high-risk` and `N/A` are the words they look like.
        words = _ARITHMETIC.split(text)
        if all(_PATH.fullmatch(word) or _NUMBER.fullmatch(word) for word in words):
            values = [self._path(word) for word in words if _PATH.fullmatch(word)]
            if None in values:
                return cell
        raise Unknown()

    def _filled(self, node: Any) -> Any:
        """The node with the value of each path in place of the path."""
        if not isinstance(node, dict) or "literal" in node:
            return node
        if isinstance(node.get("$bind"), str):
            return {"literal": self._path(node["$bind"])}
        args = node.get("args") or []
        if node.get("$expr") in ("now", "today") and not args:
            return {"literal": self.clock.moment() if node["$expr"] == "now" else self.clock.today()}
        return {**node, "args": [self._filled(arg) for arg in args]} if isinstance(args, list) else node

    def _path(self, path: str) -> Any:
        """What a path names: the record, unless it begins with a name of the scope."""
        root, _, rest = path.partition(".")
        if root == "now":
            return None if rest else self.clock.moment()
        if root in ("actor", "input") and not self.is_event:
            raise Unknown()
        if root in ("record", "data"):
            if not rest and self.is_event and not self.left_empty(self.record):
                return self.record
            path = rest
        if not path or "[" in path or path.partition(".")[0] in self.left_empty(self.record):
            raise Unknown()
        return resolve_path("record." + path, self.record)


def apply(statements: Any, record: Dict[str, Any], cells: Callable[[bool], Cells]) -> List[Dict[str, Any]]:
    """Runs the statements of a transition on the record, in place, and returns the events they raise."""
    if statements is None:
        return []
    if not isinstance(statements, list):
        raise Refused("STATEMENT_UNKNOWN", "has a 'then' that is not a list of statements")
    events: List[Dict[str, Any]] = []
    for statement in statements:
        held = statement if isinstance(statement, dict) else {}
        for name in _LACKING:
            if name in held:
                raise Refused(
                    "STATEMENT_UNSUPPORTED",
                    f"has the statement '{name}', which this engine cannot run yet; "
                    "run it through the reference engine",
                )
        event = _event_name(held.get("emit"))
        if "set" in held and not isinstance(held["set"], dict):
            raise Refused("STATEMENT_UNKNOWN", "has a 'set' that is not an object of fields")
        if ("emit" in held) != (event is not None) or ("set" not in held and event is None):
            raise Refused(
                "STATEMENT_UNKNOWN",
                f"has a statement that is not one of the vocabulary: {_described(statement)}",
            )
        for name, cell in held.get("set", {}).items():
            record[name] = _resolved(cells(False), cell, f"sets '{name}' to")
        if event is not None:
            data = _resolved(cells(True), held.get("data"), f"emits '{event}' with")
            events.append({"name": event, "data": data})
    return events


def emitted(declared: Any, cells: Cells) -> List[Dict[str, Any]]:
    """The events that a transition names in its `emit` list, by name or with data."""
    if declared is None:
        return []
    if not isinstance(declared, list):
        raise Refused("STATEMENT_UNKNOWN", "has an 'emit' that is not a list of events")
    events = []
    for entry in declared:
        event, data = _event_name(entry), {}
        if isinstance(entry, dict):
            event, data = event or _event_name(entry.get("name")), entry.get("data")
        if event is None:
            raise Refused("STATEMENT_UNKNOWN", f"has an event without a name in its 'emit': {_described(entry)}")
        events.append({"name": event, "data": _resolved(cells, data, f"emits '{event}' with")})
    return events


def default_of(default: Any, clock: Clock, has_decision: Callable[[str], bool]) -> Any:
    """The value a field takes from the default its model gives it. Raises Unknown for an expression
    that this engine cannot evaluate, whose text is not a value of the field."""
    if not isinstance(default, str):
        return default
    text = default.strip()
    if _NOW.fullmatch(text):
        return clock.moment()
    if _TODAY.fullmatch(text):
        return clock.today()
    root, _, rest = text.partition(".")
    call = _CALL.fullmatch(text)
    if (rest and root in _SCOPES and _PATH.fullmatch(text)) or (
        call and (call[1] in _FUNCTIONS or has_decision(call[1]))
    ):
        raise Unknown()
    return default


def _resolved(cells: Cells, cell: Any, does: str) -> Any:
    try:
        return cells.resolve(cell)
    except Unknown:
        raise Refused(
            "STATEMENT_UNSUPPORTED",
            f"{does} {_described(cell)}, which this engine cannot evaluate yet; run it through the "
            "reference engine, or put a text in quotes",
        ) from None


def _event_name(emit: Any) -> Optional[str]:
    """The event of an `emit`, which is its name or an object that holds it under `event`."""
    if isinstance(emit, dict):
        emit = emit.get("event")
    return emit if isinstance(emit, str) and emit else None


def _described(part: Any) -> str:
    return json.dumps(part, default=str)
