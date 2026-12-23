//! Exact decimal arithmetic (`spec/semantics/numbers.md`, ADR-0004, ADR-0057).
//!
//! A binary float stands for the decimal it prints as, so `0.1` is one tenth. Every decimal of up to
//! 15 digits is held exactly that way. A longer one, which a float would round, is a [`Decimal`]: an
//! integer of any size and a scale. The arithmetic is done on integers either way.

use num_bigint::{BigInt, Sign};
use std::cmp::Ordering;
use std::fmt;

/// The most significant digits a decimal has (`spec/semantics/numbers.md`, section 2.1).
const MAX_DIGITS: usize = 28;
/// The fraction digits of a quotient, or of an irrational result, that asks for no scale.
const QUOTIENT_SCALE: usize = 10;
/// Below this, an integer and every decimal with as many digits is exact as a float.
const SAFE_UNITS: f64 = 1e15;
/// The largest whole exponent that is raised by multiplying.
const MAX_WHOLE_EXPONENT: f64 = 1000.0;

/// A decimal with more digits than a float holds: `units / 10^scale`, without a trailing zero.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Decimal {
    units: BigInt,
    scale: usize,
}

/// A number of K1: a float when a float holds it exactly, else a [`Decimal`].
#[derive(Debug, Clone)]
pub(crate) enum Numeric {
    Float(f64),
    Exact(Decimal),
}

use Numeric::{Exact, Float};

impl PartialEq for Numeric {
    fn eq(&self, other: &Self) -> bool {
        self.compare(other) == Some(Ordering::Equal)
    }
}

fn power(exponent: usize) -> BigInt {
    BigInt::from(10u8).pow(exponent as u32)
}

fn digits_of(units: &BigInt) -> String {
    units.magnitude().to_string()
}

fn plain_text(units: &BigInt, scale: usize) -> String {
    let digits = format!("{:0>width$}", digits_of(units), width = scale + 1);
    let sign = if units.sign() == Sign::Minus { "-" } else { "" };
    let (whole, fraction) = digits.split_at(digits.len() - scale);
    if scale == 0 {
        format!("{sign}{whole}")
    } else {
        format!("{sign}{whole}.{fraction}")
    }
}

/// `units / divisor` as the nearest integer, and the even one of two that are as near.
fn divide_half_even(units: &BigInt, divisor: &BigInt) -> BigInt {
    let quotient = units / divisor;
    let twice: BigInt = (units % divisor) * 2;
    let half = twice.magnitude().cmp(divisor.magnitude());
    if half == Ordering::Less || (half == Ordering::Equal && !quotient.bit(0)) {
        return quotient;
    }
    if (units.sign() == Sign::Minus) == (divisor.sign() == Sign::Minus) {
        quotient + 1
    } else {
        quotient - 1
    }
}

/// The two operands as integers of one scale.
fn aligned(a: Decimal, b: Decimal) -> (BigInt, BigInt, usize) {
    let scale = a.scale.max(b.scale);
    (
        a.units * power(scale - a.scale),
        b.units * power(scale - b.scale),
        scale,
    )
}

/// The decimal `units / 10^scale`, held to 28 digits, in the form that holds it exactly.
fn numeric(mut units: BigInt, mut scale: usize) -> Numeric {
    let mut digits = digits_of(&units);
    if digits.len() > MAX_DIGITS {
        let excess = digits.len() - MAX_DIGITS;
        units = divide_half_even(&units, &power(excess)) * power(excess.saturating_sub(scale));
        scale = scale.saturating_sub(excess);
        digits = digits_of(&units);
    }
    if units.sign() == Sign::NoSign {
        return Float(0.0);
    }
    let trailing = digits
        .bytes()
        .rev()
        .take_while(|digit| *digit == b'0')
        .count();
    let zeros = trailing.min(scale);
    if zeros > 0 {
        units /= power(zeros);
        scale -= zeros;
    }
    let near: f64 = plain_text(&units, scale).parse().unwrap_or(f64::INFINITY);
    if digits.len() - zeros <= 15 && scale <= 290 {
        return Float(near);
    }
    let exact = Decimal { units, scale };
    if near.is_finite() {
        let (left, right, _) = aligned(parts_of(near), exact.clone());
        if left == right {
            return Float(near);
        }
    }
    Exact(exact)
}

/// The decimal a finite float prints as.
fn parts_of(value: f64) -> Decimal {
    let text = format!("{value:e}");
    let (mantissa, exponent) = text.split_once('e').unwrap_or((&text, "0"));
    let (whole, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let units: BigInt = format!("{whole}{fraction}").parse().unwrap_or_default();
    let scale = fraction.len() as i64 - exponent.parse::<i64>().unwrap_or(0);
    if scale < 0 {
        Decimal {
            units: units * power(scale.unsigned_abs() as usize),
            scale: 0,
        }
    } else {
        Decimal {
            units,
            scale: scale as usize,
        }
    }
}

/// A float as a small integer and the power of ten it is divided by, or `None` when it needs the
/// integers above. It is the common case, amounts and quantities, and keeps their arithmetic fast.
fn small_units(value: f64) -> Option<(f64, i32)> {
    if value.fract() == 0.0 {
        return (value.abs() < SAFE_UNITS).then_some((value, 0));
    }
    let mut factor = 1.0;
    for scale in 1..=6 {
        factor *= 10.0;
        let units = (value * factor).round();
        // The division is correctly rounded, so this holds only for the decimal the float prints as.
        if units.abs() < SAFE_UNITS && units / factor == value {
            return Some((units, scale));
        }
    }
    None
}

/// Zero without a sign: a decimal has one zero.
fn unsigned_zero(value: f64) -> f64 {
    if value == 0.0 {
        0.0
    } else {
        value
    }
}

fn small_sum(a: f64, b: f64) -> Option<f64> {
    let (x, x_scale) = small_units(a)?;
    let (y, y_scale) = small_units(b)?;
    let scale = x_scale.max(y_scale);
    let (x, y) = (
        x * 10f64.powi(scale - x_scale),
        y * 10f64.powi(scale - y_scale),
    );
    let fits = x.abs() < SAFE_UNITS && y.abs() < SAFE_UNITS && (x + y).abs() < SAFE_UNITS;
    fits.then(|| unsigned_zero((x + y) / 10f64.powi(scale)))
}

fn small_product(a: f64, b: f64) -> Option<f64> {
    let (x, x_scale) = small_units(a)?;
    let (y, y_scale) = small_units(b)?;
    let units = x * y;
    (units.abs() < SAFE_UNITS).then(|| unsigned_zero(units / 10f64.powi(x_scale + y_scale)))
}

impl Numeric {
    /// The nearest float, which is another value when there are more digits than it holds.
    pub(crate) fn as_f64(&self) -> f64 {
        match self {
            Float(value) => *value,
            Exact(decimal) => plain_text(&decimal.units, decimal.scale)
                .parse()
                .unwrap_or(f64::NAN),
        }
    }

    fn is_finite(&self) -> bool {
        match self {
            Float(value) => value.is_finite(),
            Exact(_) => true,
        }
    }

    pub(crate) fn is_zero(&self) -> bool {
        matches!(self, Float(value) if *value == 0.0)
    }

    fn parts(&self) -> Decimal {
        match self {
            Float(value) => parts_of(*value),
            Exact(decimal) => decimal.clone(),
        }
    }

    /// Both operands in full, or `None` when one is infinite or not a number, being no decimal.
    fn with(&self, other: &Self) -> Option<(Decimal, Decimal)> {
        (self.is_finite() && other.is_finite()).then(|| (self.parts(), other.parts()))
    }

    pub(crate) fn compare(&self, other: &Self) -> Option<Ordering> {
        if let (Float(a), Float(b)) = (self, other) {
            return a.partial_cmp(b);
        }
        match self.with(other) {
            Some((a, b)) => {
                let (left, right, _) = aligned(a, b);
                Some(left.cmp(&right))
            }
            None => self.as_f64().partial_cmp(&other.as_f64()),
        }
    }

    pub(crate) fn add(&self, other: &Self) -> Self {
        if let (Float(a), Float(b)) = (self, other) {
            if let Some(sum) = small_sum(*a, *b) {
                return Float(sum);
            }
        }
        match self.with(other) {
            Some((a, b)) => {
                let (left, right, scale) = aligned(a, b);
                numeric(left + right, scale)
            }
            None => Float(self.as_f64() + other.as_f64()),
        }
    }

    pub(crate) fn sub(&self, other: &Self) -> Self {
        self.add(&other.negate())
    }

    pub(crate) fn mul(&self, other: &Self) -> Self {
        if let (Float(a), Float(b)) = (self, other) {
            if let Some(product) = small_product(*a, *b) {
                return Float(product);
            }
        }
        match self.with(other) {
            Some((a, b)) => numeric(a.units * b.units, a.scale + b.scale),
            None => Float(self.as_f64() * other.as_f64()),
        }
    }

    /// The quotient to ten fraction digits, or to four more than either operand has if that is more.
    /// `None` for a division by zero.
    pub(crate) fn div(&self, other: &Self) -> Option<Self> {
        if other.is_zero() {
            return None;
        }
        Some(match self.with(other) {
            Some((a, b)) => {
                let scale = QUOTIENT_SCALE.max(a.scale + 4).max(b.scale + 4);
                let units = a.units * power(scale + b.scale - a.scale);
                numeric(divide_half_even(&units, &b.units), scale)
            }
            None => Float(self.as_f64() / other.as_f64()),
        })
    }

    /// The remainder, with the sign of the dividend. `None` for a division by zero.
    pub(crate) fn rem(&self, other: &Self) -> Option<Self> {
        if other.is_zero() {
            return None;
        }
        Some(match self.with(other) {
            Some((a, b)) => {
                let (left, right, scale) = aligned(a, b);
                numeric(left % right, scale)
            }
            None => Float(self.as_f64() % other.as_f64()),
        })
    }

    pub(crate) fn negate(&self) -> Self {
        match self {
            Float(value) => Float(-value),
            Exact(decimal) => Exact(Decimal {
                units: -&decimal.units,
                scale: decimal.scale,
            }),
        }
    }

    pub(crate) fn abs(&self) -> Self {
        match self {
            Float(value) => Float(value.abs()),
            Exact(decimal) if decimal.units.sign() == Sign::Minus => self.negate(),
            Exact(_) => self.clone(),
        }
    }

    pub(crate) fn floor(&self) -> Self {
        match self {
            Float(value) => Float(value.floor()),
            Exact(decimal) => {
                let unit = power(decimal.scale);
                let below =
                    decimal.units.sign() == Sign::Minus && &decimal.units % &unit != BigInt::ZERO;
                numeric(&decimal.units / &unit - u8::from(below), 0)
            }
        }
    }

    pub(crate) fn ceil(&self) -> Self {
        self.negate().floor().negate()
    }

    /// The nearest value with `places` fraction digits, half to even; a negative one rounds to tens.
    pub(crate) fn round(&self, places: f64) -> Self {
        if !self.is_finite() || places.is_nan() {
            return Float(self.as_f64());
        }
        let Decimal { units, scale } = self.parts();
        let places = places.trunc() as i64;
        let excess = (scale as i64).saturating_sub(places);
        if excess <= 0 {
            return self.clone();
        }
        // Rounding away more places than there are digits leaves nothing.
        if excess > digits_of(&units).len() as i64 + 1 {
            return Float(0.0);
        }
        let rounded = divide_half_even(&units, &power(excess as usize));
        match usize::try_from(places) {
            Ok(places) => numeric(rounded, places),
            Err(_) => numeric(rounded * power(places.unsigned_abs() as usize), 0),
        }
    }

    pub(crate) fn min(&self, other: &Self) -> Self {
        self.pick(other, Ordering::Less)
    }

    pub(crate) fn max(&self, other: &Self) -> Self {
        self.pick(other, Ordering::Greater)
    }

    fn pick(&self, other: &Self, wanted: Ordering) -> Self {
        match other.compare(self) {
            None => Float(f64::NAN),
            Some(order) if order == wanted => other.clone(),
            Some(_) => self.clone(),
        }
    }

    /// A whole power is exact, to 28 digits; any other has no exact decimal.
    pub(crate) fn pow(&self, exponent: &Self) -> Self {
        if let Float(whole) = exponent {
            if self.is_finite()
                && whole.fract() == 0.0
                && (0.0..=MAX_WHOLE_EXPONENT).contains(whole)
            {
                let Decimal { units, scale } = self.parts();
                return numeric(units.pow(*whole as u32), scale * *whole as usize);
            }
        }
        Self::approximate(self.as_f64().powf(exponent.as_f64()))
    }

    /// A result that has no exact decimal, such as a root or a logarithm, to ten fraction digits.
    pub(crate) fn approximate(value: f64) -> Self {
        Float(value).round(QUOTIENT_SCALE as f64)
    }

    /// The decimal a wire string names (`"150.00"`), or `None` when it is none: another form, or
    /// more than 28 digits.
    pub(crate) fn from_wire(wire: &str) -> Option<Self> {
        if !is_decimal_text(wire) {
            return None;
        }
        if wire.len() <= 15 {
            return wire.parse().ok().map(|value| Float(unsigned_zero(value)));
        }
        let (whole, fraction) = wire.split_once('.').unwrap_or((wire, ""));
        let fraction = fraction.trim_end_matches('0');
        let digits = format!("{}{fraction}", whole.trim_start_matches('-'));
        if digits.trim_start_matches('0').len() > MAX_DIGITS {
            return None;
        }
        Some(numeric(
            format!("{whole}{fraction}").parse().ok()?,
            fraction.len(),
        ))
    }

    /// The decimal in full, rounded half to even and padded to `scale` when one is given.
    pub(crate) fn to_wire(&self, scale: Option<usize>) -> String {
        if !self.is_finite() {
            return self.to_string();
        }
        let exact = match scale {
            Some(places) => self.round(places as f64).parts(),
            None => self.parts(),
        };
        let places = exact.scale.max(scale.unwrap_or(0));
        plain_text(&(exact.units * power(places - exact.scale)), places)
    }
}

/// The text of a number as K1 writes it: every digit of a decimal, and an exponent only for a float
/// below a millionth or of 22 digits and more.
impl fmt::Display for Numeric {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Exact(decimal) => out.write_str(&plain_text(&decimal.units, decimal.scale)),
            Float(value) if value.is_nan() => out.write_str("NaN"),
            Float(value) if value.is_infinite() => out.write_str(if *value > 0.0 {
                "Infinity"
            } else {
                "-Infinity"
            }),
            Float(value) if *value == 0.0 => out.write_str("0"),
            Float(value) if value.abs() < 1e-6 || value.abs() >= 1e21 => {
                let text = format!("{value:e}");
                let (mantissa, exponent) = text.split_once('e').unwrap_or((&text, "0"));
                let sign = if exponent.starts_with('-') { "" } else { "+" };
                write!(out, "{mantissa}e{sign}{exponent}")
            }
            Float(value) => write!(out, "{value}"),
        }
    }
}

/// Whether a text is a decimal on the wire: a sign, digits, and digits after a point.
pub(crate) fn is_decimal_text(text: &str) -> bool {
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit());
    let unsigned = text.strip_prefix('-').unwrap_or(text);
    match unsigned.split_once('.') {
        Some((whole, fraction)) => digits(whole) && digits(fraction),
        None => digits(unsigned),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn n(text: &str) -> Numeric {
        Numeric::from_wire(text).unwrap_or_else(|| panic!("'{text}' is a decimal"))
    }

    #[test]
    fn arithmetic_is_that_of_the_decimals_written() {
        assert_eq!(n("0.1").add(&n("0.2")).to_string(), "0.3");
        assert_eq!(n("0.3").sub(&n("0.3")).to_string(), "0");
        assert_eq!(
            n("123456789012345.67").mul(&n("3")).to_string(),
            "370370367037037.01"
        );
        assert_eq!(
            n("9007199254740993.01").sub(&n("0.01")).to_string(),
            "9007199254740993"
        );
        assert_eq!(n("1").div(&n("3")).unwrap().to_string(), "0.3333333333");
        assert_eq!(n("-7.5").rem(&n("2")).unwrap().to_string(), "-1.5");
        assert!(n("1").div(&n("0")).is_none());
        assert!(n("1").rem(&n("0.0")).is_none());
        assert_eq!(n("1.1").pow(&n("20")).to_string(), "6.72749994932560009201");
    }

    #[test]
    fn rounding_is_half_to_even_at_every_place() {
        for (value, places, expected) in [
            ("0.525", 2.0, "0.52"),
            ("0.535", 2.0, "0.54"),
            ("-2.5", 0.0, "-2"),
            ("1250", -2.0, "1200"),
            ("4", -3.0, "0"),
            ("90071992547409.935", 2.0, "90071992547409.94"),
        ] {
            assert_eq!(
                n(value).round(places).to_string(),
                expected,
                "{value} at {places}"
            );
        }
        assert_eq!(
            n("-90071992547409931.5").floor().to_string(),
            "-90071992547409932"
        );
        assert_eq!(
            n("-90071992547409931.5").ceil().to_string(),
            "-90071992547409931"
        );
    }

    #[test]
    fn the_wire_form_has_every_digit_and_the_declared_scale() {
        assert_eq!(n("300").to_wire(Some(2)), "300.00");
        assert_eq!(n("-0.005").to_wire(Some(2)), "0.00");
        assert_eq!(Float(1e-7).to_wire(None), "0.0000001");
        assert_eq!(Float(1e-7).to_string(), "1e-7");
        assert_eq!(Float(1.5e21).to_string(), "1.5e+21");
        assert_eq!(
            n("1234567890123456789012345678").to_string(),
            "1234567890123456789012345678"
        );
        assert!(Numeric::from_wire("12345678901234567890123456789").is_none());
        for text in ["", "-", "1.", ".5", "+1", "1e3", " 1", "1.2.3"] {
            assert!(Numeric::from_wire(text).is_none(), "'{text}'");
        }
    }
}
