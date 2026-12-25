"""
Kerangka Reference Engine in Python.
Specification Version: 0.1
Status: Draft
License: Apache-2.0
"""

from typing import Dict, Any, List, Optional, Set
from dataclasses import dataclass, field
from decimal import Decimal
import datetime
import operator
import re

from .decimals import add, exact, held, is_numeric, multiply, plain, read_decimal, written
from .cells import Cells, Clock, Refused, Unknown, apply, default_of, emitted
from .value_types import Values, named, object_type
from .eval import eval_list_condition, eval_node, guard_allows, parse_condition, with_known_names, _truthy

DECIMAL_WIRE = re.compile(r"^-?\d+(\.\d+)?$")
_BOUNDS = ((">=", operator.ge), (">", operator.gt), ("<=", operator.le), ("<", operator.lt))
RANGE_PATTERN = re.compile(r"^([\[(])\s*(-?[0-9.]+)\s*\.\.\s*(-?[0-9.]+)\s*([\])])$")


def _snake_case(name: str) -> str:
    return re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", name).lower()


# What a store may keep for a record on its own account, whatever the model declares.
_STORE_OWNED = frozenset(
    spelling
    for name in ("version", "deleted", "deletedAt", "createdAt", "updatedAt", "createdBy", "updatedBy")
    for spelling in (name, _snake_case(name))
)


def _amount(row: Dict[str, Any], name: str) -> Decimal:
    """A number in a row, sent as one or as its wire string; an absent one counts for nothing."""
    value = row.get(name, 0)
    if isinstance(value, str) and DECIMAL_WIRE.match(value.strip()):
        value = read_decimal(value.strip())
    return exact(value) or Decimal(0)


def _field_type_name(def_val: Any) -> str:
    if isinstance(def_val, str):
        parts = def_val.strip().split()
        if parts:
            clean = parts[0].rstrip("!")
            idx = clean.find("(")
            if idx != -1:
                clean = clean[:idx]
            return clean.lower()
    elif isinstance(def_val, dict):
        t = def_val.get("type")
        if isinstance(t, str):
            return t.lower()
    return ""



@dataclass
class Decision:
    allowed: bool
    code: Optional[str] = None
    reason: Optional[str] = None


@dataclass
class ReadScope:
    allowed: bool
    code: Optional[str] = None
    reason: Optional[str] = None
    where: Optional[Any] = None


@dataclass
class ValidationErrorItem:
    message: str
    field: Optional[str] = None
    code: str = "VALIDATION_ERROR"


@dataclass
class ValidationResult:
    valid: bool
    errors: List[ValidationErrorItem] = field(default_factory=list)


@dataclass
class ExecutionResult:
    ok: bool
    record: Optional[Dict[str, Any]] = None
    error: Optional[str] = None
    message: Optional[str] = None
    events: List[Dict[str, Any]] = field(default_factory=list)


# The operations every entity has. An action of the same name is that operation, as the model wants it.
BUILT_IN_WRITES = frozenset({"create", "update", "delete"})


def _holds_role(required: Any, held: Any) -> bool:
    """Whether an actor with these roles may run what names the required ones.

    Where the model names none everyone may. An empty list lets nobody, as it does in
    ``permissions`` (ADR-0044).
    """
    if required is None:
        return True
    return isinstance(required, list) and isinstance(held, list) and any(r in held for r in required)


class ReferenceEngine:
    """Pure in-memory reference execution engine for Kerangka models in Python."""

    def __init__(self, kir_document: Dict[str, Any]):
        self.doc = kir_document
        self.entities = kir_document.get("entities", {})
        self.values = Values(kir_document, self._broken_type_checks, self._broken_row_checks)

    def can_operate(
        self,
        entity_name: str,
        operation: str,
        actor: Optional[Dict[str, Any]] = None,
        record: Optional[Dict[str, Any]] = None,
    ) -> Decision:
        entity = self.entities.get(entity_name)
        if not entity:
            return Decision(allowed=False, code="UNKNOWN_ENTITY", reason=f"Unknown entity '{entity_name}'")

        roles = (actor or {}).get("roles", [])
        if not isinstance(roles, list):
            roles = []

        # A model that declares `create`, `update` or `delete` as an action says who may do that,
        # by whichever way it is asked for (ADR-0064).
        actions = entity.get("actions")
        action = actions.get(operation) if operation in BUILT_IN_WRITES and isinstance(actions, dict) else None
        required = action.get("roles") if isinstance(action, dict) else None
        if not _holds_role(required, roles):
            return Decision(
                allowed=False,
                code="PERMISSION_DENIED",
                reason=f"The action '{operation}' of '{entity_name}' requires one of {required}",
            )

        permissions = entity.get("permissions")
        if not isinstance(permissions, dict) or operation not in permissions:
            return Decision(allowed=True)

        return self._decide_grant(
            entity_name, permissions[operation], f"'{operation}' on '{entity_name}'", actor, record
        )

    def can_use_field(
        self,
        entity_name: str,
        field_name: str,
        operation: str,
        actor: Optional[Dict[str, Any]] = None,
        record: Optional[Dict[str, Any]] = None,
    ) -> Decision:
        """Whether the actor may ``read`` a field, or set it in a ``create`` or an ``update``
        (ADR-0076).

        This narrows what ``can_operate`` answers for the record, so ask that first. A field that
        says nothing is up to its entity. A condition is about the record, and without one the
        answer is ``PERMISSION_NEEDS_RECORD``."""
        field_def = self.entities.get(entity_name, {}).get("fields", {}).get(field_name)
        permissions = field_def.get("permissions") if isinstance(field_def, dict) else None
        if not isinstance(permissions, dict) or operation not in permissions:
            return Decision(allowed=True)
        what = f"'{operation}' of '{entity_name}.{field_name}'"
        return self._decide_grant(entity_name, permissions[operation], what, actor, record)

    def hidden_fields(
        self,
        entity_name: str,
        actor: Optional[Dict[str, Any]] = None,
        record: Optional[Dict[str, Any]] = None,
    ) -> List[str]:
        """The fields that the actor may not read of a record, of those it may read. Without a
        record, the ones that it may not read of every record."""
        fields = self.entities.get(entity_name, {}).get("fields", {})
        return [name for name in fields if not self.can_use_field(entity_name, name, "read", actor, record).allowed]

    def visible_record(
        self, entity_name: str, record: Dict[str, Any], actor: Optional[Dict[str, Any]] = None
    ) -> Dict[str, Any]:
        """The record as the actor may read it: without the fields that ``hidden_fields`` names."""
        hidden = self.hidden_fields(entity_name, actor, record)
        return {name: value for name, value in record.items() if name not in hidden}

    def _decide_grant(
        self,
        entity_name: str,
        declared: Any,
        what: str,
        actor: Optional[Dict[str, Any]],
        record: Optional[Dict[str, Any]],
    ) -> Decision:
        """What a grant of ``permissions`` answers the actor. ``what`` names what is asked for."""
        roles = (actor or {}).get("roles", [])
        if not isinstance(roles, list):
            roles = []

        if isinstance(declared, list):
            if any(r in roles for r in declared):
                return Decision(allowed=True)
            if len(declared) == 0:
                return Decision(
                    allowed=False,
                    code="PERMISSION_DENIED",
                    reason=f"{what} is granted to no role",
                )
            return Decision(
                allowed=False,
                code="PERMISSION_DENIED",
                reason=f"{what} requires one of {declared}",
            )

        if isinstance(declared, dict):
            conditions = []
            for role, value in declared.items():
                if role not in roles:
                    continue
                if value is True:
                    return Decision(allowed=True)
                if value is False:
                    continue
                conditions.append(value)

            if conditions:
                if record is None:
                    return Decision(
                        allowed=False,
                        code="PERMISSION_NEEDS_RECORD",
                        reason=f"{what} is granted to this actor only under a condition on the record",
                    )
                decoded = self._exact_record(entity_name, record) or {}
                for cond in conditions:
                    ok, node = parse_condition(cond) if isinstance(cond, str) else (True, cond)
                    if ok:
                        ok, val = eval_node(self._known(node, entity_name, decoded), decoded, actor)
                    if ok and _truthy(val):
                        return Decision(allowed=True)
                return Decision(
                    allowed=False,
                    code="PERMISSION_DENIED",
                    reason=f"{what} condition evaluated to false or unsupported",
                )

            return Decision(
                allowed=False,
                code="PERMISSION_DENIED",
                reason=f"{what} is not granted to this actor",
            )

        return Decision(
            allowed=False,
            code="PERMISSION_DENIED",
            reason=f"{what} has a permission this engine cannot read",
        )

    def authorize(
        self,
        entity_name: str,
        operation: str,
        roles: Optional[List[str]] = None,
    ) -> Decision:
        dec = self.can_operate(entity_name, operation, {"roles": roles or []}, None)
        if dec.code == "PERMISSION_NEEDS_RECORD":
            return Decision(allowed=False, code="UNSUPPORTED", reason=dec.reason)
        return dec

    def authorize_read(
        self,
        entity_name: str,
        actor: Optional[Dict[str, Any]] = None,
    ) -> ReadScope:
        entity = self.entities.get(entity_name)
        if not entity:
            return ReadScope(
                allowed=False,
                code="UNKNOWN_ENTITY",
                reason=f"Entity '{entity_name}' is not in the model, so nothing is known about who may read it",
            )

        conditions: List[Any] = []
        fields = entity.get("fields", {})
        multitenancy = self.doc.get("multitenancy")
        traits = entity.get("traits") or []
        is_tenant_scoped = "tenantId" in fields or multitenancy is not None or "std:tenantScoped" in traits

        if is_tenant_scoped:
            tenant_id = (actor or {}).get("tenantId")
            if tenant_id is None:
                return ReadScope(
                    allowed=False,
                    code="PERMISSION_DENIED",
                    reason=f"'{entity_name}' is tenant-scoped and the request established no tenant.",
                )
            conditions.append(["==", ["get", self._tenant_field(entity_name)], tenant_id])

        is_soft_delete = (
            "std:softDelete" in traits
            or "deleted" in fields
            or "deletedAt" in fields
        )
        if is_soft_delete:
            if "deleted" in fields:
                conditions.append(["==", ["get", "deleted"], False])
            elif "deletedAt" in fields:
                conditions.append(["is_null", ["get", "deletedAt"]])

        declared = entity.get("readFilter")
        if isinstance(declared, list):
            conditions.append(declared)
        elif declared is not None:
            return ReadScope(
                allowed=False,
                code="READ_FILTER_NOT_COMPILED",
                reason=f"The readFilter on '{entity_name}' is not a compiled condition, so it would be ignored.",
            )

        if not conditions:
            return ReadScope(allowed=True, where=None)
        if len(conditions) == 1:
            return ReadScope(allowed=True, where=conditions[0])
        return ReadScope(allowed=True, where=["and"] + conditions)

    def read_filter(
        self,
        entity_name: str,
        actor: Optional[Dict[str, Any]] = None,
    ) -> Optional[Any]:
        scope = self.authorize_read(entity_name, actor)
        return scope.where if scope.allowed else None

    def eval_filter(
        self,
        predicate: Any,
        record: Optional[Dict[str, Any]],
        actor: Optional[Dict[str, Any]] = None,
    ) -> bool:
        """Whether a list keeps a record. A condition this engine cannot evaluate keeps none.

        Give it the record as `decode_record` reads it, since a decimal on the wire is a text."""
        if predicate is None:
            return True
        ok, val = eval_list_condition(predicate, record, actor)
        return ok and _truthy(val)

    def has_read_filter(self, entity_name: str) -> bool:
        return self.entities.get(entity_name, {}).get("readFilter") is not None

    def decode_record(self, entity_name: str, record: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
        """Reads decimal wire strings by declared type. A decimal that no float holds stays a string."""
        return plain(self._exact_record(entity_name, record))

    def _exact_record(self, entity_name: str, record: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
        if record is None:
            return None
        entity = self.entities.get(entity_name, {})
        fields = entity.get("fields", {})
        return self._decode_fields(fields, record, 0)

    def _decode_fields(self, defs: Dict[str, Any], record: Dict[str, Any], depth: int) -> Dict[str, Any]:
        if depth > 16 or not isinstance(record, dict):
            return record
        out = dict(record)
        for name, field_def in defs.items():
            if name not in out or out[name] is None:
                continue
            out[name] = self._decode_value(field_def, out[name], depth + 1)
        return out

    def _decode_value(self, def_val: Any, val: Any, depth: int) -> Any:
        tname = _field_type_name(def_val)
        # A type is named as it is written, where the name of a primitive is read in any case.
        named = def_val.get("type") if isinstance(def_val, dict) else None
        of = object_type(self.doc, named)
        if of is not None:
            # A form sends "" for a value it left empty.
            if val == "":
                return None
            if not isinstance(val, dict) or depth > 16:
                return val
            defaults = {
                name: inner["default"]
                for name, inner in of["fields"].items()
                if isinstance(inner, dict) and inner.get("default") is not None
            }
            return self._decode_fields(of["fields"], {**defaults, **val}, depth)
        if tname == "decimal":
            if isinstance(val, str) and DECIMAL_WIRE.match(val.strip()):
                number = read_decimal(val.strip())
                return val if number is None else number
            return val
        if tname == "list":
            if isinstance(val, list):
                elem_def = def_val.get("element") if isinstance(def_val, dict) else None
                if elem_def is not None:
                    return [self._decode_value(elem_def, item, depth + 1) for item in val]
            return val

        target = tname
        if isinstance(def_val, dict) and def_val.get("target"):
            target = str(def_val["target"]).lower()

        if target and isinstance(val, dict):
            written_name = def_val.get("target") or named if isinstance(def_val, dict) else None
            target_entity = self.entities.get(written_name) or self.entities.get(target)
            if target_entity and target_entity.get("embedded"):
                return self._decode_fields(target_entity.get("fields", {}), val, depth)

        return val

    def evaluate_decision(
        self,
        table_or_name: Any,
        input_data: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        if input_data is None:
            input_data = {}

        table_def: Optional[Dict[str, Any]] = None
        table_name: str = ""

        if isinstance(table_or_name, str):
            table_name = table_or_name
            decisions = self.doc.get("decisions", {})
            if isinstance(decisions, dict):
                table_def = decisions.get(table_or_name)
        elif isinstance(table_or_name, dict):
            table_def = table_or_name
            table_name = table_def.get("name", "")

        if not table_def or not isinstance(table_def, dict):
            target_name = table_name or str(table_or_name)
            return {
                "matched": False,
                "hit_count": 0,
                "error": f"Decision table '{target_name}' not found",
                "code": "TABLE_NOT_FOUND",
            }

        if not table_name:
            table_name = table_def.get("name", "")

        inputs = table_def.get("inputs", [])
        outputs = table_def.get("outputs", [])
        hit_policy = str(table_def.get("hitPolicy", "first")).lower()

        rules = self._parse_decision_rules(table_def, inputs, outputs)
        matching_outputs: List[Dict[str, Any]] = []

        for rule in rules:
            rule_matched = True
            rule_inputs = rule.get("inputs", [])

            for i, col in enumerate(inputs):
                col_name = col.get("name")
                cell = rule_inputs[i] if i < len(rule_inputs) else "-"
                val = input_data.get(col_name)

                if not self._match_decision_cell(cell, val):
                    rule_matched = False
                    break

            if rule_matched:
                resolved = self._resolve_decision_outputs(rule.get("outputs", {}), outputs, input_data)
                matching_outputs.append(resolved)
                if hit_policy == "first":
                    break

        if len(matching_outputs) == 0:
            return {
                "matched": False,
                "hit_count": 0,
                "error": f"Decision table '{table_name}' matched no row",
                "code": "DECISION_NO_MATCH",
            }

        if hit_policy == "unique":
            if len(matching_outputs) > 1:
                return {
                    "matched": False,
                    "hit_count": len(matching_outputs),
                    "error": f"Unique hit policy violated: {len(matching_outputs)} rules matched in '{table_name}'",
                    "code": "UNIQUE_VIOLATION",
                }
            return {
                "matched": True,
                "hit_count": 1,
                "outputs": matching_outputs[0],
            }

        if hit_policy == "collect":
            return {
                "matched": True,
                "hit_count": len(matching_outputs),
                "outputs": matching_outputs,
            }

        return {
            "matched": True,
            "hit_count": len(matching_outputs),
            "outputs": matching_outputs[0],
        }

    decide = evaluate_decision

    def _match_decision_cell(self, cell: Any, val: Any) -> bool:
        if cell is None or cell == "-":
            return True

        if isinstance(cell, str):
            trimmed = cell.strip()
            if trimmed == "-" or trimmed == "":
                return True

            number = exact(val)

            def bound(text: str) -> Any:
                return exact(read_decimal(text.strip())) if DECIMAL_WIRE.match(text.strip()) else None

            if number is not None:
                for sign, holds in _BOUNDS:
                    if trimmed.startswith(sign):
                        limit = bound(trimmed[len(sign):])
                        return limit is not None and holds(number, limit)

                m = RANGE_PATTERN.match(trimmed)
                if m:
                    left_bracket, min_str, max_str, right_bracket = m.groups()
                    low, high = bound(min_str), bound(max_str)
                    if low is None or high is None:
                        return False
                    min_ok = number >= low if left_bracket == "[" else number > low
                    max_ok = number <= high if right_bracket == "]" else number < high
                    return min_ok and max_ok

            if "," in trimmed:
                parts = [p.strip().strip("'\"") for p in trimmed.split(",")]
                return val is not None and written(val) in parts

            clean = trimmed.strip("'\"")
            return val is not None and written(val) == clean

        if isinstance(cell, (int, float)) and not isinstance(cell, bool):
            return is_numeric(val) and exact(cell) == exact(val)

        if isinstance(cell, bool):
            return isinstance(val, bool) and cell == val

        if isinstance(cell, dict):
            ok, res = eval_node(cell, {"cell": val, "value": val, "input": {}}, None)
            return ok and _truthy(res)

        return False

    def _parse_decision_rules(self, table_def: Dict[str, Any], inputs: list, outputs: list) -> list:
        raw_rules = table_def.get("rules")
        if isinstance(raw_rules, list) and len(raw_rules) > 0:
            return raw_rules

        rows = table_def.get("rows")
        if not isinstance(rows, list):
            return []

        rules = []
        for i, row in enumerate(rows):
            if not isinstance(row, dict):
                continue
            r_inputs = [row.get(col.get("name"), "-") for col in inputs]
            r_outputs = {out.get("name"): row.get(out.get("name")) for out in outputs if out.get("name") in row}
            rules.append({
                "id": f"row-{i+1}",
                "inputs": r_inputs,
                "outputs": r_outputs,
            })
        return rules

    def _resolve_decision_outputs(self, rule_outputs: Dict[str, Any], columns: list, input_data: Dict[str, Any]) -> Dict[str, Any]:
        resolved: Dict[str, Any] = {}
        for col in columns:
            name = col.get("name")
            val = rule_outputs.get(name)
            col_type = str(col.get("type", "")).lower()

            if isinstance(val, str):
                trimmed = val.strip()
                if (trimmed.startswith("'") and trimmed.endswith("'")) or (trimmed.startswith('"') and trimmed.endswith('"')):
                    resolved[name] = trimmed[1:-1]
                elif (col_type.startswith("int") or col_type.startswith("number") or col_type.startswith("decimal")) and DECIMAL_WIRE.match(trimmed):
                    number = read_decimal(trimmed) if "." in trimmed else int(trimmed)
                    resolved[name] = trimmed if number is None else number
                elif col_type.startswith("bool"):
                    resolved[name] = trimmed.lower() == "true"
                else:
                    resolved[name] = trimmed
            else:
                resolved[name] = val

        for k, v in rule_outputs.items():
            if k not in resolved:
                resolved[k] = v
        return resolved

    def compute(self, entity_name: str, record: Dict[str, Any]) -> Dict[str, Any]:
        """Materializes computed fields and default values on a record."""
        record = self._exact_record(entity_name, record) or {}
        entity = self.entities.get(entity_name, {})
        fields = entity.get("fields", {})
        result = dict(record)
        clock = self._clock()

        # The rows of a record are computed first, so that its own fields read what they hold now.
        for field_name, value in record.items():
            result[field_name] = self._compute_rows(fields.get(field_name), value, 0)

        for field_name, raw_def in fields.items():
            field_def = raw_def if isinstance(raw_def, dict) else {}

            # Set default if missing
            if field_name not in result and field_def.get("default") is not None:
                try:
                    result[field_name] = default_of(field_def["default"], clock, self._has_decision)
                except Unknown:
                    pass  # `validate` reports it.

            self._compute_field(field_name, field_def, result)

        return plain(result)

    def _compute_rows(self, field: Any, value: Any, depth: int) -> Any:
        """The value with the rows of embedded entities that it holds computed, at every depth."""
        if depth > 16 or not isinstance(field, dict):
            return value
        if field.get("type") == "list":
            if not isinstance(value, list):
                return value
            return [self._compute_rows(field.get("element"), item, depth + 1) for item in value]
        name = named(field)
        holder = self.entities.get(name) if name else None
        if not (holder and holder.get("embedded")):
            holder = object_type(self.doc, name)
        if holder is None or not isinstance(value, dict):
            return value
        fields = holder.get("fields", {})
        row = {key: self._compute_rows(fields.get(key), inner, depth + 1) for key, inner in value.items()}
        for key, inner in fields.items():
            self._compute_field(key, inner if isinstance(inner, dict) else {}, row)
        return row

    def _compute_field(self, field_name: str, field_def: Dict[str, Any], result: Dict[str, Any]) -> None:
        """Gives a computed field its value, where this engine can evaluate its compute."""
        compute_expr = field_def.get("compute")
        if compute_expr:
            if isinstance(compute_expr, str) and "(" in compute_expr and compute_expr.endswith(")"):
                open_idx = compute_expr.index("(")
                func_name = compute_expr[:open_idx].strip()
                args_str = compute_expr[open_idx + 1 : -1].strip()
                arg_names = [p.strip() for p in args_str.split(",") if p.strip()] if args_str else []
                input_map = {arg_name: result.get(arg_name) for arg_name in arg_names}
                res = self.evaluate_decision(func_name, input_map)
                if res.get("matched"):
                    out_val = res.get("outputs")
                    if isinstance(out_val, dict) and len(out_val) == 1:
                        result[field_name] = next(iter(out_val.values()))
                    else:
                        result[field_name] = out_val

            elif isinstance(compute_expr, dict):
                if compute_expr.get("type") == "call" and compute_expr.get("func") == "sum":
                    args = compute_expr.get("args", [])
                    if len(args) >= 1 and args[0].get("type") == "ref":
                        collection_key = args[0].get("name")
                        lines = result.get(collection_key, [])
                        if isinstance(lines, list):
                            total = Decimal(0)
                            for item in lines:
                                if isinstance(item, dict):
                                    total = add(total, multiply(_amount(item, "qty"), _amount(item, "unitPrice")))
                            result[field_name] = held(total)
                elif compute_expr.get("type") == "call":
                    func_name = compute_expr.get("func")
                    if func_name:
                        input_map = {}
                        for i, arg in enumerate(compute_expr.get("args", [])):
                            if isinstance(arg, dict) and arg.get("type") == "ref":
                                ref_name = arg.get("name")
                                input_map[ref_name] = result.get(ref_name)
                            else:
                                input_map[f"arg{i}"] = arg
                        res = self.evaluate_decision(func_name, input_map)
                        if res.get("matched"):
                            result[field_name] = res.get("outputs")

    def validate(self, entity_name: str, record: Dict[str, Any]) -> ValidationResult:
        """Validates fields, requiredness, types, and enum values."""
        entity = self.entities.get(entity_name)
        if not entity:
            return ValidationResult(
                valid=False,
                errors=[ValidationErrorItem(message=f"Unknown entity '{entity_name}'", code="UNKNOWN_ENTITY")]
            )

        record = self._exact_record(entity_name, record) or {}
        errors: List[ValidationErrorItem] = []
        fields = entity.get("fields", {})
        clock = self._clock()

        for field_name, raw_def in fields.items():
            field_def = raw_def if isinstance(raw_def, dict) else {}
            val = record.get(field_name)

            if field_name not in record and field_def.get("default") is not None:
                try:
                    default_of(field_def["default"], clock, self._has_decision)
                except Unknown:
                    errors.append(ValidationErrorItem(
                        field=field_name,
                        message=(
                            f"Field '{field_name}' has a default this engine cannot evaluate yet; give the "
                            "field a value, or run it through the reference engine"
                        ),
                        code="DEFAULT_UNSUPPORTED",
                    ))
                    continue

            # Required check
            if field_def.get("required") and (val is None or val == ""):
                errors.append(ValidationErrorItem(
                    field=field_name,
                    message=f"Field '{field_name}' is required",
                    code="REQUIRED_FIELD"
                ))
                continue

            # Decimal wire validation check
            tname = _field_type_name(raw_def)
            if tname == "decimal" and val is not None:
                if not is_numeric(val):
                    errors.append(ValidationErrorItem(
                        field=field_name,
                        message=f"Field '{field_name}' must be a decimal number, such as \"12.50\"",
                        code="INVALID_DECIMAL",
                    ))
                    continue

            if val is not None:
                ftype = field_def.get("type")
                if ftype == "enum" and "values" in field_def:
                    if val not in field_def["values"]:
                        errors.append(ValidationErrorItem(
                            field=field_name,
                            message=f"Value '{val}' not in allowed enum values {field_def['values']}",
                            code="INVALID_ENUM"
                        ))

        for field_name, field_def in fields.items():
            errors += [
                ValidationErrorItem(field=path, code=code, message=message)
                for path, code, message in self.values.find(field_def, record.get(field_name), field_name)
            ]

        errors += self._broken_checks(entity_name, record, "rules", "check", "RULE")
        errors += self._broken_checks(entity_name, record, "invariants", "assert", "INVARIANT")
        return ValidationResult(valid=len(errors) == 0, errors=errors)

    def transition(
        self,
        entity_name: str,
        record: Dict[str, Any],
        transition_name: str,
        actor: Optional[Dict[str, Any]] = None
    ) -> ExecutionResult:
        """Executes a workflow state transition deterministically."""
        entity = self.entities.get(entity_name)
        if not entity:
            return ExecutionResult(ok=False, error="UNKNOWN_ENTITY")

        record = self._exact_record(entity_name, record) or {}

        workflow = entity.get("workflow")
        if not workflow:
            return ExecutionResult(ok=False, error="NO_WORKFLOW")

        transitions = workflow.get("transitions", {})
        transition_def = transitions.get(transition_name)
        if not transition_def:
            return ExecutionResult(ok=False, error="UNKNOWN_TRANSITION")

        # Roles check
        if not _holds_role(transition_def.get("roles"), (actor or {}).get("roles")):
            return ExecutionResult(
                ok=False,
                error="PERMISSION_DENIED",
                message="Actor does not possess required role for this transition"
            )

        # State check
        status_field = workflow.get("field", "status")
        current_state = record.get(status_field)
        allowed_from = transition_def.get("from")
        if not isinstance(allowed_from, list):
            allowed_from = [allowed_from]

        if current_state not in allowed_from:
            return ExecutionResult(
                ok=False,
                error="INVALID_STATE_TRANSITION",
                message=f"Cannot transition '{transition_name}' from state '{current_state}'"
            )

        # A guard this subset cannot evaluate refuses the transition. One it can evaluate
        # must be true; false is GUARD_FAILED, not a skipped check (ADR-0008). It reads the record
        # with its computed fields.
        when = transition_def.get("when")
        if when is not None:
            computed = self._exact_record(entity_name, self.compute(entity_name, record)) or {}
            allowed, code = guard_allows(self._known(when, entity_name, computed), computed, actor)
            if not allowed:
                message = f"Transition '{transition_name}' guard evaluated to false"
                if code == "GUARD_UNSUPPORTED":
                    message = (
                        f"Transition '{transition_name}' has a guard this engine cannot evaluate yet; "
                        "run it through the reference engine"
                    )
                return ExecutionResult(ok=False, error=code, message=message)

        # Apply state transition
        next_record = self.compute(entity_name, dict(record))
        target_state = transition_def.get("to")
        next_record[status_field] = target_state

        clock = self._clock()

        def cells(is_event: bool) -> Cells:
            return Cells(next_record, clock, lambda values: self._left_empty(entity_name, values), is_event)

        try:
            events = apply(transition_def.get("then"), next_record, cells)
            # The events that the transition names come after those of its statements.
            events += emitted(transition_def.get("emit"), cells(True))
        except Refused as refusal:
            return ExecutionResult(
                ok=False, error=refusal.code, message=f"Transition '{transition_name}' {refusal}"
            )

        final_record = self.compute(entity_name, next_record)
        broken = self._row_invariants(entity_name, final_record)
        broken += self._broken_checks(entity_name, final_record, "invariants", "assert", "INVARIANT")
        if broken:
            return ExecutionResult(ok=False, error=broken[0].code, message=broken[0].message)
        return ExecutionResult(ok=True, record=final_record, events=events)

    def _has_decision(self, name: str) -> bool:
        return name in (self.doc.get("decisions") or {})

    def _clock(self) -> Clock:
        meta = self.doc.get("meta")
        timezone = meta.get("timezone") if isinstance(meta, dict) else None
        return Clock(datetime.datetime.now(datetime.timezone.utc), timezone)

    def _known(self, condition: Any, entity_name: str, record: Dict[str, Any]) -> Any:
        """The condition, which nothing evaluates where it reads what this engine has no value for."""
        entity = self.entities.get(entity_name, {})
        tenant = self._tenant_field(entity_name)
        beside = {"id", entity.get("key") or "id", "tenantId", "tenant_id", tenant, _snake_case(tenant)}
        names = (set(entity.get("fields", {})) | beside | _STORE_OWNED) - self._left_empty(entity_name, record)
        return with_known_names(condition, names)

    def _left_empty(self, entity_name: str, record: Dict[str, Any]) -> Set[str]:
        """The computed fields that this engine has no value for. It computes a call of a decision
        table or of `sum`, and a compiled expression not."""
        empty = set()
        for name, field_def in self.entities.get(entity_name, {}).get("fields", {}).items():
            compute = field_def.get("compute") if isinstance(field_def, dict) else None
            is_call = (isinstance(compute, str) and "(" in compute and compute.endswith(")")) or (
                isinstance(compute, dict) and compute.get("type") == "call"
            )
            if compute and (not is_call or record.get(name) is None):
                empty.add(name)
        return empty

    def _broken_checks(
        self, entity_name: str, record: Dict[str, Any], kind: str, check: str, code: str
    ) -> List[ValidationErrorItem]:
        """The rules or the invariants that the record does not hold to, and those that this engine
        cannot evaluate, which are refused rather than skipped."""
        declared = self.entities.get(entity_name, {}).get(kind) or []
        exact_record = self._exact_record(entity_name, record) or {}
        return self._unheld(
            declared, exact_record, lambda node: self._known(node, entity_name, exact_record), check, code
        )

    def _broken_type_checks(self, of: Dict[str, Any], value: Dict[str, Any]) -> list:
        """What the rules and invariants of an object type say of a value of it."""

        def known(node: Any) -> Any:
            return with_known_names(node, set(of["fields"]))

        broken = self._unheld(of.get("rules") or [], value, known, "check", "RULE")
        broken += self._unheld(of.get("invariants") or [], value, known, "assert", "INVARIANT")
        return [(item.field, item.code, item.message) for item in broken]

    def _broken_row_checks(self, entity_name: str, row: Dict[str, Any]) -> list:
        """What the rules and invariants of an embedded entity say of a row of it."""
        broken = self._broken_checks(entity_name, row, "rules", "check", "RULE")
        broken += self._broken_checks(entity_name, row, "invariants", "assert", "INVARIANT")
        return [(item.field, item.code, item.message) for item in broken]

    def _row_invariants(self, entity_name: str, record: Dict[str, Any]) -> List[ValidationErrorItem]:
        """The invariants that the rows of the record break, or that this engine cannot evaluate."""
        broken = []
        for name, field_def in self.entities.get(entity_name, {}).get("fields", {}).items():
            held_def = field_def.get("element") if field_def.get("type") == "list" else field_def
            if not self.entities.get(named(held_def) or "", {}).get("embedded"):
                continue
            broken += [
                ValidationErrorItem(field=path, code=code, message=message)
                for path, code, message in self.values.find(field_def, record.get(name), name)
                if code.startswith("INVARIANT_")
            ]
        return broken

    def _unheld(
        self, declared: list, record: Dict[str, Any], known: Any, check: str, code: str
    ) -> List[ValidationErrorItem]:
        broken = []
        for entry in declared:
            entry = entry if isinstance(entry, dict) else {}
            name, node = entry.get("id"), entry.get(check)
            supported, holds = False, None
            # A record is checked the same for every actor, and one of several versions is not chosen.
            if isinstance(node, (dict, list)) and not entry.get("versions") and entry.get("when") is None:
                supported, holds = eval_node(known(node), record)
            if not supported:
                broken.append(ValidationErrorItem(
                    field=entry.get("field"),
                    message=(
                        f"{code.lower()} '{name}' needs something this engine cannot evaluate yet; "
                        "run it through the reference engine"
                    ),
                    code=f"{code}_UNSUPPORTED",
                ))
            elif not _truthy(holds):
                broken.append(ValidationErrorItem(
                    field=entry.get("field"),
                    message=entry.get("message") or f"{code.lower()} '{name}' does not hold",
                    code=f"{code}_FAILED",
                ))
        return broken

    def _tenant_field(self, entity_name: str) -> str:
        """The field that holds the tenant of a record (ADR-0031)."""
        multitenancy = self.doc.get("multitenancy")
        if "tenantId" not in self.entities.get(entity_name, {}).get("fields", {}) and isinstance(multitenancy, dict):
            return multitenancy.get("field") or "tenantId"
        return "tenantId"
