"""Exact decimals (spec/semantics/numbers.md, ADR-0004, ADR-0057).

A float stands for the decimal it prints as, so 0.1 is one tenth. A decimal that a float holds
exactly is a float in this package; a longer one, which a float would round, is a Decimal.
"""

import math
from decimal import ROUND_HALF_EVEN, Context, Decimal
from typing import Any, Optional

MAX_DIGITS = 28

_HELD = Context(prec=MAX_DIGITS, rounding=ROUND_HALF_EVEN)
# Wide enough that no intermediate step rounds before the result is held to 28 digits.
_WIDE = Context(prec=400, rounding=ROUND_HALF_EVEN)


def is_numeric(value: Any) -> bool:
    return isinstance(value, (int, float, Decimal)) and not isinstance(value, bool)


def exact(value: Any) -> Optional[Decimal]:
    """The exact value of a finite number, or None for anything else."""
    if not is_numeric(value) or (isinstance(value, float) and not math.isfinite(value)):
        return None
    return Decimal(repr(value)) if isinstance(value, float) else Decimal(value)


def held(value: Decimal) -> Any:
    """A decimal, held to 28 digits, as a float when that is exact and as a Decimal when not."""
    value = _HELD.plus(value)
    near = float(value)
    return near + 0.0 if Decimal(repr(near)) == value else value


def read_decimal(wire: str) -> Any:
    """The decimal a wire string names, or None when it has more than 28 digits."""
    value = _WIDE.create_decimal(wire)
    return held(value) if _HELD.plus(value) == value else None


def round_half_even(value: Decimal, places: int) -> Decimal:
    """The nearest value with that many fraction digits, the even one of two that are as near."""
    if places >= -value.as_tuple().exponent:
        return value
    if value.is_zero() or -places > value.adjusted() + 1:
        return Decimal(0)
    return _WIDE.quantize(value, Decimal(1).scaleb(-places))


def multiply(left: Decimal, right: Decimal) -> Decimal:
    return _WIDE.multiply(left, right)


def add(left: Decimal, right: Decimal) -> Decimal:
    return _WIDE.add(left, right)


def text(value: Decimal) -> str:
    """Every digit, without an exponent and without trailing zeros in the fraction."""
    written = format(value, "f")
    return written.rstrip("0").rstrip(".") if "." in written else written


def written(value: Any) -> str:
    """A scalar as the text that K1 makes of it: `true`, not `True`, and `2`, not `2.0`."""
    if isinstance(value, bool):
        return "true" if value else "false"
    number = exact(value)
    return str(value) if number is None else text(number)


def plain(value: Any) -> Any:
    """`value` as JSON data, with each Decimal in it as its wire string."""
    if isinstance(value, Decimal):
        return text(value)
    if isinstance(value, dict):
        return {key: plain(entry) for key, entry in value.items()}
    if isinstance(value, list):
        return [plain(entry) for entry in value]
    return value
