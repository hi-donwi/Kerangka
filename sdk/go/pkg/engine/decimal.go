package engine

import (
	"math"
	"math/big"
	"reflect"
	"strconv"
	"strings"
)

// maxDecimalDigits is the most significant digits a decimal has (spec/semantics/numbers.md section 2.1).
const maxDecimalDigits = 28

// Decimal is a decimal with more digits than a float64 holds, as its wire text without trailing
// zeros (ADR-0057). A decimal that a float64 does hold is a float64 everywhere in this package: a
// float64 stands for the decimal it prints as, so 0.1 is one tenth.
type Decimal string

// exactDecimal reads a decimal wire string. It reports false for more than 28 digits.
func exactDecimal(text string) (any, bool) {
	r, ok := new(big.Rat).SetString(text)
	if !ok {
		return nil, false
	}
	places, _ := r.FloatPrec()
	if significantDigits(r.FloatString(places)) > maxDecimalDigits {
		return nil, false
	}
	return fromRat(r), true
}

func significantDigits(text string) int {
	return len(strings.TrimLeft(strings.Replace(strings.TrimPrefix(text, "-"), ".", "", 1), "0"))
}

// toRat is the exact value of a number, and false for anything else.
func toRat(v any) (*big.Rat, bool) {
	switch n := v.(type) {
	case Decimal:
		return new(big.Rat).SetString(string(n))
	case float64:
		if math.IsNaN(n) || math.IsInf(n, 0) {
			return nil, false
		}
		return new(big.Rat).SetString(strconv.FormatFloat(n, 'f', -1, 64))
	case int:
		return new(big.Rat).SetInt64(int64(n)), true
	case int64:
		return new(big.Rat).SetInt64(n), true
	}
	// A store may hand back the other widths, such as the int32 of a SQL driver.
	switch n := reflect.ValueOf(v); {
	case n.CanInt():
		return new(big.Rat).SetInt64(n.Int()), true
	case n.CanUint():
		return new(big.Rat).SetUint64(n.Uint()), true
	case n.Kind() == reflect.Float32:
		near, _ := strconv.ParseFloat(strconv.FormatFloat(n.Float(), 'g', -1, 32), 64)
		return toRat(near)
	}
	return nil, false
}

// fromRat is a finite decimal, held to 28 digits, in the form that holds it exactly.
func fromRat(r *big.Rat) any {
	places, _ := r.FloatPrec()
	text := r.FloatString(places)
	if excess := significantDigits(text) - maxDecimalDigits; excess > 0 && excess <= places {
		r = roundHalfEven(r, places-excess)
		places, _ = r.FloatPrec()
		text = r.FloatString(places)
	}
	near, err := strconv.ParseFloat(text, 64)
	if err == nil && strconv.FormatFloat(near, 'f', -1, 64) == text {
		return near
	}
	return Decimal(text)
}

// roundHalfEven is the nearest value with that many fraction digits, and the even one of two that
// are as near (spec/semantics/numbers.md section 2.2). A negative count rounds to tens.
func roundHalfEven(r *big.Rat, places int) *big.Rat {
	if held, _ := r.FloatPrec(); places >= held {
		return r
	}
	// Rounding to more places than there are digits leaves nothing.
	if places < -len(r.FloatString(0)) {
		return new(big.Rat)
	}
	unit := new(big.Rat).SetInt(new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(max(places, -places))), nil))
	if places < 0 {
		unit.Inv(unit)
	}
	scaled := new(big.Rat).Mul(r, unit)
	quotient, rest := new(big.Int).QuoRem(scaled.Num(), scaled.Denom(), new(big.Int))
	twice := rest.Abs(rest).Lsh(rest, 1)
	if side := twice.Cmp(scaled.Denom()); side > 0 || (side == 0 && quotient.Bit(0) == 1) {
		quotient.Add(quotient, big.NewInt(int64(r.Sign())))
	}
	return new(big.Rat).Quo(new(big.Rat).SetInt(quotient), unit)
}

// wholeToward is the nearest whole number at or above r for a positive side, at or below it otherwise.
func wholeToward(r *big.Rat, side int) *big.Rat {
	quotient, rest := new(big.Int).QuoRem(r.Num(), r.Denom(), new(big.Int))
	if rest.Sign() == side {
		quotient.Add(quotient, big.NewInt(int64(side)))
	}
	return new(big.Rat).SetInt(quotient)
}

// compareNumeric orders two numbers exactly, and reports false when either is none.
func compareNumeric(a, b any) (int, bool) {
	left, ok := toRat(a)
	if !ok {
		return 0, false
	}
	right, ok := toRat(b)
	if !ok {
		return 0, false
	}
	return left.Cmp(right), true
}

// sameValue is equality of two scalars, a number by its value.
func sameValue(a, b any) bool {
	if order, ok := compareNumeric(a, b); ok {
		return order == 0
	}
	return isScalar(a) && isScalar(b) && a == b
}

// isScalar is false for a list or an object, which == cannot compare.
func isScalar(v any) bool {
	return v == nil || reflect.TypeOf(v).Comparable()
}

// formatDecimal writes a decimal in full, rounded and padded to the scale unless it is negative.
func formatDecimal(r *big.Rat, scale int) string {
	if scale < 0 {
		places, _ := r.FloatPrec()
		return r.FloatString(places)
	}
	return roundHalfEven(r, scale).FloatString(scale)
}
