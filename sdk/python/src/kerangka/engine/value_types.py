"""The values of the object types of a model (ADR-0066).

A value of one is an object with no key besides the fields of its type, each held to what its field
says, and the whole to the rules of the type. It is found wherever a field holds it: itself, as an
entry of a list, or in a row of an embedded entity. A row is held to the rules of its entity on the
way.
"""

import datetime
import math
import re
from typing import Any, Callable, Dict, List, Optional, Tuple
from urllib.parse import urlsplit

from .decimals import exact, is_numeric

MAX_DEPTH = 16
LARGEST_WHOLE = 9_007_199_254_740_991

_EMAIL = re.compile(r"[^\s@]+@[^\s@]+\.[^\s@]+")
_UUID = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")
_DATE = re.compile(r"([0-9]{4})-([0-9]{2})-([0-9]{2})")
_MOMENT = re.compile(
    r"([0-9]{4})-([0-9]{2})-([0-9]{2})T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\.[0-9]{1,9})?Z"
)
_TEXTS = ("string", "text", "email", "url")

# A refusal: the field's path, the code, the message.
Found = Tuple[Optional[str], str, str]


def object_type(doc: Dict[str, Any], name: Any) -> Optional[Dict[str, Any]]:
    """The object type of a name. An entity of the same name comes first."""
    if not isinstance(name, str) or name in doc.get("entities", {}):
        return None
    declared = (doc.get("types") or {}).get(name)
    if isinstance(declared, dict) and isinstance(declared.get("fields"), dict):
        return declared
    return None


def named(field: Any) -> Optional[str]:
    """The type or entity a compiled field holds."""
    if not isinstance(field, dict):
        return None
    name = field.get("target") if field.get("type") == "ref" else field.get("type")
    return name if isinstance(name, str) else None


class Values:
    def __init__(
        self,
        doc: Dict[str, Any],
        rules: Callable[[Dict[str, Any], Dict[str, Any]], List[Found]],
        row_rules: Callable[[str, Dict[str, Any]], List[Found]],
    ):
        self.doc = doc
        # What the rules and invariants of an embedded entity say of one of its rows.
        self.row_rules = row_rules
        # What the rules and invariants of a type say of one of its values.
        self.rules = rules

    def find(self, field: Any, value: Any, path: str, depth: int = 0) -> List[Found]:
        """What is wrong with the values of object types that a field of a record holds."""
        if depth > MAX_DEPTH or value is None or value == "" or not isinstance(field, dict):
            return []
        if field.get("type") == "list":
            element = field.get("element")
            if not isinstance(value, list):
                return []
            return [
                found
                for index, item in enumerate(value)
                for found in self.find(element, item, f"{path}.{index}", depth + 1)
            ]
        name = named(field)
        of = object_type(self.doc, name)
        if of is not None:
            return self._typed(name, of, value, path, depth)
        entity = self.doc.get("entities", {}).get(name) if name else None
        if entity and entity.get("embedded") and isinstance(value, dict):
            broken = [
                found
                for key, inner in entity.get("fields", {}).items()
                for found in self.find(inner, value.get(key), f"{path}.{key}", depth + 1)
            ]
            # As for a value of a type: a rule is only asked about a row whose fields hold.
            return broken or self._placed(self.row_rules(name, value), path)
        return []

    def _placed(self, broken: List[Found], path: str) -> List[Found]:
        return [(path if field is None else f"{path}.{field}", code, message) for field, code, message in broken]

    def _typed(self, name: str, of: Dict[str, Any], value: Any, path: str, depth: int) -> List[Found]:
        if not isinstance(value, dict):
            return [(path, "TYPE_MISMATCH", f"Field '{path}' must be an object")]
        fields = of["fields"]
        if any(not isinstance(field, dict) for field in fields.values()):
            return [(path, "TYPE_UNSUPPORTED", f"The type {name} is not compiled; compile the model again")]
        found: List[Found] = [
            (f"{path}.{key}", "UNKNOWN_FIELD", f"Field '{path}.{key}' is not a field of {name}")
            for key in sorted(value)
            if key not in fields
        ]
        for key, field in fields.items():
            found += self._field(field, value.get(key), f"{path}.{key}", depth + 1)
        # A rule is only asked about a value whose fields hold, so that it cannot fail for them.
        if found:
            return found
        return self._placed(self.rules(of, value), path)

    def _field(self, field: Dict[str, Any], value: Any, path: str, depth: int) -> List[Found]:
        if value is None or value == "":
            if field.get("required"):
                return [(path, "REQUIRED_FIELD", f"Field '{path}' is required")]
            return []
        kind = field.get("type")
        problem = self._mismatch(field, kind, value)
        if problem:
            code, expected = problem
            return [(path, code, f"Field '{path}' must be {expected}")]

        found: List[Found] = []
        size = len(value) if kind in _TEXTS or kind == "list" else None
        for key, code, word, sign in (("min", "MIN_CONSTRAINT", "least", ">="), ("max", "MAX_CONSTRAINT", "most", "<=")):
            bound = field.get(key)
            if bound is None:
                continue
            limit = exact(float(bound) if isinstance(bound, str) else bound)
            measured = exact(value if size is None else size)
            if limit is None or measured is None:
                continue
            if measured < limit if key == "min" else measured > limit:
                if size is None:
                    message = f"Field '{path}' must be {sign} {bound}"
                else:
                    unit = "item" if kind == "list" else "character"
                    message = f"Field '{path}' must have at {word} {bound} {unit}{'' if bound == 1 else 's'}"
                found.append((path, code, message))
        if kind == "enum" and field.get("values") and str(value) not in field["values"]:
            allowed = ", ".join(field["values"])
            found.append((path, "INVALID_ENUM_VALUE", f"Field '{path}' must be one of: {allowed}"))

        if kind == "list":
            element = field.get("element")
            if isinstance(element, dict):
                for index, item in enumerate(value):
                    if item is not None and item != "":
                        found += self._field(element, item, f"{path}.{index}", depth + 1)
        elif depth <= MAX_DEPTH and isinstance(value, dict):
            name = named(field)
            of = object_type(self.doc, name)
            entity = self.doc.get("entities", {}).get(name) if name else None
            if of is not None:
                found += self._typed(name, of, value, path, depth)
            elif entity and entity.get("embedded"):
                before = len(found)
                for key, inner in entity.get("fields", {}).items():
                    found += self._field(inner, value.get(key), f"{path}.{key}", depth + 1)
                if len(found) == before:
                    found += self._placed(self.row_rules(name, value), path)
        return found

    def _mismatch(self, field: Dict[str, Any], kind: Any, value: Any) -> Optional[Tuple[str, str]]:
        def typed(holds: bool, expected: str) -> Optional[Tuple[str, str]]:
            return None if holds else ("TYPE_MISMATCH", expected)

        def formatted(holds: Callable[[str], bool], expected: str) -> Optional[Tuple[str, str]]:
            if not isinstance(value, str):
                return "TYPE_MISMATCH", "text"
            return None if holds(value) else ("INVALID_FORMAT", expected)

        if kind in ("string", "text"):
            return typed(isinstance(value, str), "text")
        if kind == "email":
            return formatted(lambda text: _EMAIL.fullmatch(text) is not None,
                             'an email address, such as "name@example.com"')
        if kind == "url":
            return formatted(_is_web_url,
                             'a web address starting with http:// or https://, such as "https://example.com"')
        if kind == "uuid":
            return formatted(lambda text: _UUID.fullmatch(text) is not None,
                             'a UUID, such as "123e4567-e89b-12d3-a456-426614174000"')
        if kind == "decimal":
            if is_numeric(value) and exact(value) is not None:
                return None
            return "INVALID_DECIMAL", 'a decimal number, such as "12.50"'
        if kind in ("int", "integer"):
            whole = is_numeric(value) and math.isfinite(value) and value == int(value)
            return typed(whole and abs(value) <= LARGEST_WHOLE,
                         "a whole number between -9007199254740991 and 9007199254740991")
        if kind in ("float", "number", "double"):
            return typed(is_numeric(value) and math.isfinite(value), "a number")
        if kind in ("bool", "boolean"):
            return typed(isinstance(value, bool), "true or false")
        if kind == "date":
            return typed(_is_day(_DATE, value), 'a date written YYYY-MM-DD, such as "2026-12-06"')
        if kind in ("datetime", "instant"):
            return typed(_is_day(_MOMENT, value),
                         'a UTC datetime written YYYY-MM-DDTHH:MM:SSZ, such as "2026-12-06T04:50:10.000Z"')
        if kind == "list":
            return typed(isinstance(value, list), "a list")
        name = named(field)
        entity = self.doc.get("entities", {}).get(name) if name else None
        if kind == "ref":
            if entity and entity.get("embedded"):
                return typed(isinstance(value, dict), "an object")
            is_key = isinstance(value, str) or is_numeric(value)
            return typed(is_key, f"the key of a {name or 'referenced'} record")
        if (entity and entity.get("embedded")) or object_type(self.doc, name) is not None:
            return typed(isinstance(value, dict), "an object")
        return None


def _is_day(shape: "re.Pattern[str]", value: Any) -> bool:
    match = shape.fullmatch(value) if isinstance(value, str) else None
    if not match:
        return False
    try:
        datetime.date(int(match[1]), int(match[2]), int(match[3]))
    except ValueError:
        return False
    return True


def _is_web_url(text: str) -> bool:
    if any(char.isspace() for char in text):
        return False
    try:
        url = urlsplit(text)
        url.port  # Raises for a port that is none.
    except ValueError:
        return False
    return url.scheme in ("http", "https") and bool(url.hostname)
