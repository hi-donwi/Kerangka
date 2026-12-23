//! Dates, moments and durations (`spec/semantics/temporal.md`).
//!
//! A moment is a count of milliseconds since 1970 in UTC. A text without a time is a day, and stays
//! one through the arithmetic.

use crate::error::EvalError;
use std::time::{SystemTime, UNIX_EPOCH};

const DAY: i64 = 86_400_000;

/// Days since 1970-01-01 of a day in the proleptic Gregorian calendar.
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let shifted = if month <= 2 { year - 1 } else { year };
    let era = shifted.div_euclid(400);
    let year_of_era = shifted.rem_euclid(400);
    let day_of_year = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    era * 146_097 + year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year - 719_468
}

fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let shifted = days + 719_468;
    let era = shifted.div_euclid(146_097);
    let day_of_era = shifted.rem_euclid(146_097);
    let year_of_era =
        (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let shifted_month = (5 * day_of_year + 2) / 153;
    let month = if shifted_month < 10 {
        shifted_month + 3
    } else {
        shifted_month - 9
    };
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    (year, month, day_of_year - (153 * shifted_month + 2) / 5 + 1)
}

fn days_in_month(year: i64, month: i64) -> i64 {
    match month {
        2 if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

/// The digits of a fixed place in a text, such as the month of a date.
fn digits(text: &str, from: usize, length: usize) -> Option<i64> {
    let part = text.get(from..from + length)?;
    part.bytes()
        .all(|byte| byte.is_ascii_digit())
        .then(|| part.parse().ok())?
}

/// The day that starts `text`, as `YYYY-MM-DD`. `2026-02-30` is none.
fn leading_day(text: &str) -> Option<i64> {
    let (year, month, day) = (
        digits(text, 0, 4)?,
        digits(text, 5, 2)?,
        digits(text, 8, 2)?,
    );
    let dashes = text.as_bytes()[4] == b'-' && text.as_bytes()[7] == b'-';
    let exists = (1..=12).contains(&month) && (1..=days_in_month(year, month)).contains(&day);
    (dashes && exists).then(|| days_from_civil(year, month, day))
}

/// Whether a text starts as a date is written, whatever follows.
pub(crate) fn starts_as_date(text: &str) -> bool {
    let shape = |(at, byte): (usize, u8)| {
        if at == 4 || at == 7 {
            byte == b'-'
        } else {
            byte.is_ascii_digit()
        }
    };
    text.len() >= 10 && text.bytes().take(10).enumerate().all(shape)
}

/// Whether a text is a day as a `date` field holds it.
pub(crate) fn is_date(text: &str) -> bool {
    text.len() == 10 && leading_day(text).is_some()
}

/// Whether a text is a moment as a `datetime` field holds it: `YYYY-MM-DDTHH:MM:SS`, a fraction, `Z`.
pub(crate) fn is_moment(text: &str) -> bool {
    let fraction = |rest: &str| {
        rest.is_empty()
            || rest.strip_prefix('.').is_some_and(|digits| {
                (1..=9).contains(&digits.len()) && digits.bytes().all(|byte| byte.is_ascii_digit())
            })
    };
    let seconds = text.strip_suffix('Z').and_then(|body| body.get(19..));
    seconds.is_some_and(fraction) && parse(text).is_some()
}

/// The moment of an ISO 8601 text: a day, or a day and a time with `Z`, an offset, or neither (UTC).
fn parse(text: &str) -> Option<i64> {
    let day = leading_day(text)?;
    let rest = &text[10..];
    if rest.is_empty() {
        return Some(day * DAY);
    }
    let time = rest.strip_prefix('T')?;
    let (hour, minute) = (digits(time, 0, 2)?, digits(time, 3, 2)?);
    if hour > 23 || minute > 59 || time.as_bytes()[2] != b':' {
        return None;
    }
    let mut rest = &time[5..];
    let mut milliseconds = (hour * 60 + minute) * 60_000;
    if let Some(seconds) = rest.strip_prefix(':') {
        let second = digits(seconds, 0, 2).filter(|second| *second < 60)?;
        milliseconds += second * 1000;
        rest = &seconds[2..];
        if let Some(fraction) = rest.strip_prefix('.') {
            let length = fraction.bytes().take_while(u8::is_ascii_digit).count();
            let padded = format!("{:0<3}", &fraction[..length]);
            milliseconds += digits(&padded, 0, 3).filter(|_| length > 0)?;
            rest = &fraction[length..];
        }
    }
    Some(day * DAY + milliseconds - offset(rest)?)
}

/// The milliseconds a zone is ahead of UTC.
fn offset(zone: &str) -> Option<i64> {
    if zone.is_empty() || zone == "Z" {
        return Some(0);
    }
    let sign = match zone.as_bytes()[0] {
        b'+' => 1,
        b'-' => -1,
        _ => return None,
    };
    let (hours, minutes) = (digits(zone, 1, 2)?, digits(zone, 4, 2)?);
    let written = zone.len() == 6 && zone.as_bytes()[3] == b':' && hours < 24 && minutes < 60;
    written.then_some(sign * (hours * 60 + minutes) * 60_000)
}

fn day_text(moment: i64) -> Option<String> {
    let (year, month, day) = civil_from_days(moment.div_euclid(DAY));
    (0..=9999)
        .contains(&year)
        .then(|| format!("{year:04}-{month:02}-{day:02}"))
}

fn moment_text(moment: i64) -> Option<String> {
    let time = moment.rem_euclid(DAY);
    let (hour, minute, second) = (time / 3_600_000, time / 60_000 % 60, time / 1000 % 60);
    Some(format!(
        "{}T{hour:02}:{minute:02}:{second:02}.{:03}Z",
        day_text(moment)?,
        time % 1000
    ))
}

fn invalid_date(text: &str) -> EvalError {
    EvalError::new("INVALID_DATE", format!("'{text}' is not a date"))
}

fn moment(text: &str) -> Result<i64, EvalError> {
    parse(text.trim()).ok_or_else(|| invalid_date(text))
}

/// A moment in the form `text` has: a day for a day.
fn written_as(text: &str, moment: f64) -> Result<String, EvalError> {
    let within = moment.abs() < 1e15;
    let write = if text.trim().len() == 10 {
        day_text
    } else {
        moment_text
    };
    within
        .then(|| write(moment as i64))
        .flatten()
        .ok_or_else(|| {
            EvalError::new(
                "INVALID_DATE",
                format!("the date counted from '{text}' is outside the years 0 to 9999"),
            )
        })
}

/// The present moment, as an engine that is given none reads it from the clock.
pub(crate) fn clock() -> String {
    let since = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    moment_text(since.as_millis() as i64).unwrap_or_default()
}

/// A moment given from outside, in the one form the engine passes on.
pub(crate) fn normalize(text: &str) -> Result<String, EvalError> {
    let at = moment(text)?;
    moment_text(at).ok_or_else(|| invalid_date(text))
}

/// The day of a moment in a time zone. A zone that is not known is read as UTC.
pub(crate) fn today(zone: &str, now: &str) -> Result<String, EvalError> {
    let at = moment(now)?;
    let ahead = jiff::tz::TimeZone::get(zone)
        .ok()
        .zip(jiff::Timestamp::from_millisecond(at).ok());
    let ahead = ahead.map_or(0, |(zone, at)| {
        i64::from(zone.to_offset(at).seconds()) * 1000
    });
    day_text(at + ahead).ok_or_else(|| invalid_date(now))
}

pub(crate) fn add_days(text: &str, days: f64) -> Result<String, EvalError> {
    written_as(text, (moment(text)? as f64 + days * DAY as f64).trunc())
}

/// The calendar days from one date to another.
pub(crate) fn diff_days(from: &str, to: &str) -> Result<f64, EvalError> {
    Ok((moment(to)?.div_euclid(DAY) - moment(from)?.div_euclid(DAY)) as f64)
}

/// The day a text starts with, which is what a period is compared by, or `None` when it names none.
pub(crate) fn day_of(text: &str) -> Option<i64> {
    leading_day(text.trim())
}

/// A day in words, for the message of a period that does not cover it.
pub(crate) fn day_name(day: i64) -> String {
    day_text(day * DAY).unwrap_or_default()
}

/// An amount of time (`P1M`, `PT4H`, or `3d` for short): months, then the rest in milliseconds.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct Duration {
    months: f64,
    milliseconds: f64,
}

impl Duration {
    pub(crate) fn parse(text: &str) -> Option<Self> {
        let written = text.trim();
        let (sign, body) = match written.as_bytes().first()? {
            b'-' => (-1.0, &written[1..]),
            b'+' => (1.0, &written[1..]),
            _ => (1.0, written),
        };
        let (months, milliseconds) = match body.strip_prefix('P') {
            Some(units) => Self::iso(units)?,
            None => (0.0, Self::short(body)?),
        };
        Some(Duration {
            months: sign * months,
            milliseconds: sign * milliseconds,
        })
    }

    /// `30s`, `15m`, `4h` or `3d`.
    fn short(body: &str) -> Option<f64> {
        let unit = body.chars().last()?.to_ascii_lowercase();
        let amount = body.get(..body.len() - 1)?;
        if amount.is_empty() || !amount.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        let milliseconds = match unit {
            's' => 1000.0,
            'm' => 60_000.0,
            'h' => 3_600_000.0,
            'd' => DAY as f64,
            _ => return None,
        };
        Some(amount.parse::<f64>().ok()? * milliseconds)
    }

    /// What follows the `P`: each unit once and in order, the ones of a day after a `T`.
    fn iso(units: &str) -> Option<(f64, f64)> {
        let (date, time) = units.split_once('T').unwrap_or((units, ""));
        let [years, months, weeks, days] = Self::amounts(date, ['Y', 'M', 'W', 'D'])?;
        let [hours, minutes, seconds, _] = Self::amounts(time, ['H', 'M', 'S', '\0'])?;
        if date.is_empty() && time.is_empty() {
            return None;
        }
        let of_days = (weeks * 7.0 + days) * DAY as f64;
        let of_time = hours * 3_600_000.0 + minutes * 60_000.0 + (seconds * 1000.0).round();
        Some((years * 12.0 + months, of_days + of_time))
    }

    fn amounts(mut text: &str, units: [char; 4]) -> Option<[f64; 4]> {
        let mut amounts = [0.0; 4];
        for (amount, unit) in amounts.iter_mut().zip(units) {
            let length = text
                .bytes()
                .take_while(|byte| byte.is_ascii_digit() || *byte == b'.')
                .count();
            if let Some(rest) = text[length..].strip_prefix(unit) {
                *amount = crate::decimal::Numeric::from_wire(&text[..length])?.as_f64();
                text = rest;
            }
        }
        text.is_empty().then_some(amounts)
    }

    pub(crate) fn negated(self) -> Self {
        Duration {
            months: -self.months,
            milliseconds: -self.milliseconds,
        }
    }

    /// The moment this much after `text`. A month later is the same day, or the last of the month.
    pub(crate) fn after(self, text: &str) -> Result<String, EvalError> {
        let mut at = moment(text)?;
        if self.months != 0.0 {
            let (year, month, day) = civil_from_days(at.div_euclid(DAY));
            let total = ((year * 12 + month - 1) as f64 + self.months).floor();
            if total.abs() > 1e6 {
                return written_as(text, f64::INFINITY);
            }
            let (year, month) = (
                (total as i64).div_euclid(12),
                (total as i64).rem_euclid(12) + 1,
            );
            let day = day.min(days_in_month(year, month));
            at = days_from_civil(year, month, day) * DAY + at.rem_euclid(DAY);
        }
        written_as(text, (at as f64 + self.milliseconds).trunc())
    }
}

/// The moment `duration` after `text`, both as they are written.
pub(crate) fn add_duration(text: &str, duration: &str) -> Result<String, EvalError> {
    duration_of(duration)?.after(text)
}

pub(crate) fn duration_of(text: &str) -> Result<Duration, EvalError> {
    Duration::parse(text)
        .ok_or_else(|| EvalError::new("INVALID_DURATION", format!("'{text}' is not a duration")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_day_of_eight_centuries_comes_back() {
        let first = days_from_civil(1600, 1, 1);
        let mut expected = (1600, 1, 1);
        for days in first..first + 292_194 {
            assert_eq!(civil_from_days(days), expected);
            let (year, month, day) = expected;
            assert_eq!(days_from_civil(year, month, day), days);
            expected = if day < days_in_month(year, month) {
                (year, month, day + 1)
            } else if month < 12 {
                (year, month + 1, 1)
            } else {
                (year + 1, 1, 1)
            };
        }
        assert_eq!(expected, (2400, 1, 1));
        assert_eq!(days_from_civil(1970, 1, 1), 0);
    }

    #[test]
    fn a_month_later_is_never_past_the_end_of_the_month() {
        for (from, duration, expected) in [
            ("2026-01-31", "P1M", "2026-02-28"),
            ("2024-01-31", "P1M", "2024-02-29"),
            ("2024-02-29", "P1Y", "2025-02-28"),
            ("2026-03-31", "-P1M", "2026-02-28"),
            ("2026-01-31", "P1M2D", "2026-03-02"),
            ("2026-12-30", "3d", "2027-01-02"),
            (
                "2026-01-31T10:00:00Z",
                "PT36H30M1.5S",
                "2026-02-01T22:30:01.500Z",
            ),
            (
                "2026-01-31T10:00:00+07:00",
                "15m",
                "2026-01-31T03:15:00.000Z",
            ),
        ] {
            assert_eq!(
                add_duration(from, duration).as_deref(),
                Ok(expected),
                "{from} + {duration}"
            );
        }
    }

    #[test]
    fn what_is_no_duration_or_date_is_an_error() {
        for text in [
            "", "P", "PT", "soon", "1w", "P1H", "P1D1M", "P1", "PT1.S", "P-1D", "é", "1é",
        ] {
            assert_eq!(Duration::parse(text), None, "{text}");
        }
        for text in [
            "2026-02-30",
            "2026-13-01",
            "2026-1-1",
            "2026-01-01T",
            "2026-01-01T25:00Z",
            "2026-01-01T10:00:00+7",
            "éééééé",
        ] {
            assert!(add_days(text, 1.0).is_err(), "{text}");
        }
        assert!(add_days("9999-12-31", 1.0).is_err());
        assert!(add_duration("2026-01-01", "P99999999999Y").is_err());
    }

    #[test]
    fn a_day_is_that_of_the_zone() {
        let now = "2026-03-01T20:00:00Z";
        assert_eq!(today("UTC", now).unwrap(), "2026-03-01");
        assert_eq!(today("Asia/Jakarta", now).unwrap(), "2026-03-02");
        assert_eq!(today("Nowhere/None", now).unwrap(), "2026-03-01");
        assert_eq!(
            diff_days("2026-01-01T23:00:00Z", "2026-01-05").unwrap(),
            4.0
        );
        assert_eq!(clock().len(), 24);
    }

    #[test]
    fn a_field_holds_a_date_in_one_form() {
        assert!(
            is_date("2024-02-29") && !is_date("2026-02-29") && !is_date("2026-02-28T00:00:00Z")
        );
        for text in ["2026-02-28T10:00:00Z", "2026-02-28T10:00:00.123456789Z"] {
            assert!(is_moment(text), "{text}");
        }
        for text in [
            "2026-02-28T10:00:00",
            "2026-02-28",
            "2026-02-28T10:00Z",
            "2026-02-28T10:00:00+07:00",
            "2026-02-28T10:00:00.Z",
        ] {
            assert!(!is_moment(text), "{text}");
        }
    }
}
