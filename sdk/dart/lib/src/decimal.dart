/// Exact decimals (spec/semantics/numbers.md, ADR-0004, ADR-0057).
///
/// A [num] stands for the decimal it prints as, so `0.1` is one tenth. A decimal that a [num]
/// holds exactly is a [num] in this package; a longer one, which a [num] would round, is a
/// [Decimal].

/// The most significant digits a decimal has (spec/semantics/numbers.md section 2.1).
const maxDecimalDigits = 28;

/// The whole numbers a double holds one by one, and the only ones a [num] stands for on the web.
final _wholeLimit = BigInt.two.pow(53);

final _numberText = RegExp(r'^(-?)(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$');

/// `units / 10^scale`, exactly.
class Decimal implements Comparable<Decimal> {
  final BigInt units;
  final int scale;

  const Decimal._(this.units, this.scale);

  factory Decimal(BigInt units, int scale) {
    if (scale < 0) return Decimal._(units * _power(-scale), 0);
    final ten = BigInt.from(10);
    while (scale > 0 && units.remainder(ten) == BigInt.zero) {
      units ~/= ten;
      scale -= 1;
    }
    return Decimal._(units, scale);
  }

  static BigInt _power(int exponent) => BigInt.from(10).pow(exponent);

  static Decimal? _parse(String text) {
    final match = _numberText.firstMatch(text);
    if (match == null) return null;
    final fraction = match.group(3) ?? '';
    final units = BigInt.parse('${match.group(1)}${match.group(2)}$fraction');
    return Decimal(units, fraction.length - int.parse(match.group(4) ?? '0'));
  }

  /// The exact value of a finite number, or null for anything else.
  static Decimal? of(Object? value) {
    if (value is Decimal) return value;
    return value is num && value.isFinite ? _parse(value.toString()) : null;
  }

  /// The decimal a wire string names, or null when it has more than 28 digits.
  static Object? read(String wire) {
    final value = _parse(wire);
    return value == null || value._digits > maxDecimalDigits ? null : value.held;
  }

  int get _digits => units == BigInt.zero ? 0 : units.abs().toString().length;

  /// This value held to 28 digits: a [num] when that is exact, and a [Decimal] when it is not.
  Object get held {
    final excess = _digits - maxDecimalDigits;
    if (excess > 0 && excess <= scale) return round(scale - excess).held;
    if (scale == 0) return units.abs() <= _wholeLimit ? units.toInt() : this;
    final near = double.parse(toString());
    final same = _parse(near.toString());
    return same != null && same.compareTo(this) == 0 ? near : this;
  }

  /// The nearest value with that many fraction digits, and the even one of two that are as near.
  Decimal round(int places) {
    if (places >= scale) return this;
    final dropped = scale - places;
    if (dropped > _digits) return Decimal(BigInt.zero, 0);
    final unit = _power(dropped);
    var quotient = units ~/ unit;
    final side = (units.remainder(unit).abs() * BigInt.two).compareTo(unit);
    if (side > 0 || (side == 0 && quotient.isOdd)) {
      quotient += BigInt.from(units.sign);
    }
    return Decimal(quotient, places);
  }

  Decimal _wholeToward(int side) {
    final unit = _power(scale);
    final quotient = units ~/ unit;
    return Decimal(units.remainder(unit).sign == side ? quotient + BigInt.from(side) : quotient, 0);
  }

  Decimal ceil() => _wholeToward(1);

  Decimal floor() => _wholeToward(-1);

  Decimal abs() => Decimal._(units.abs(), scale);

  Decimal operator *(Decimal other) => Decimal(units * other.units, scale + other.scale);

  Decimal operator +(Decimal other) {
    final wide = scale > other.scale ? scale : other.scale;
    return Decimal(units * _power(wide - scale) + other.units * _power(wide - other.scale), wide);
  }

  @override
  int compareTo(Decimal other) =>
      (units * _power(other.scale)).compareTo(other.units * _power(scale));

  @override
  bool operator ==(Object other) =>
      other is Decimal && units == other.units && scale == other.scale;

  @override
  int get hashCode => Object.hash(units, scale);

  /// Every digit, as the decimal travels on the wire.
  @override
  String toString() {
    final digits = units.abs().toString().padLeft(scale + 1, '0');
    final sign = units.isNegative ? '-' : '';
    if (scale == 0) return '$sign$digits';
    final whole = digits.length - scale;
    return '$sign${digits.substring(0, whole)}.${digits.substring(whole)}';
  }

  /// For `jsonEncode`: a decimal travels as its wire string.
  String toJson() => toString();
}

/// Orders two numbers exactly, or returns null when either is none.
int? compareNumeric(Object? a, Object? b) {
  final left = Decimal.of(a);
  final right = Decimal.of(b);
  return left == null || right == null ? null : left.compareTo(right);
}

/// Equality of two scalars, a number by its value.
bool sameValue(Object? a, Object? b) {
  final order = compareNumeric(a, b);
  return order == null ? a == b : order == 0;
}

/// [value] as JSON data, with each [Decimal] in it as its wire string.
dynamic plain(dynamic value) {
  if (value is Decimal) return value.toString();
  if (value is Map<String, dynamic>) {
    return value.map((key, entry) => MapEntry(key, plain(entry)));
  }
  if (value is List) return value.map(plain).toList();
  return value;
}
