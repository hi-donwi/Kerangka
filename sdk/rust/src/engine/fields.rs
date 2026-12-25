//! The values of fields: what they are read from, written as, computed to, and refused for
//! (`spec/semantics/types.md`, `numbers.md`, `computed.md`, `rules.md`).

use super::model::{Default, Entity, Field, Fields, Kind};
use super::{Actor, Engine, Record, Refusal, Violation};
use crate::decimal::{is_decimal_text, Numeric};
use crate::error::EvalError;
use crate::eval::{evaluate, holds};
use crate::expr::Expr;
use crate::temporal;
use crate::value::{map_from_json, map_to_json, Map, Value};
use std::cmp::Ordering;

/// How deep embedded entities may nest. One may hold itself.
const MAX_DEPTH: usize = 16;
const LARGEST_WHOLE: f64 = 9_007_199_254_740_991.0;

impl Engine {
    // -----------------------------------------------------------------------
    // Reading and writing
    // -----------------------------------------------------------------------

    /// A record with its numbers as numbers. On the wire a decimal is a text, `"150.00"`, and one with
    /// more digits than a float holds stays one here too.
    ///
    /// # Errors
    ///
    /// `UNKNOWN_ENTITY` for an entity the model does not have.
    pub fn decode_record(&self, entity: &str, record: &Record) -> Result<Record, Refusal> {
        Ok(super::to_record(
            &self.decoded(self.entity(entity)?, record),
        ))
    }

    /// A record as it goes over the wire: each decimal a text with the digits its field declares.
    ///
    /// # Errors
    ///
    /// `UNKNOWN_ENTITY` for an entity the model does not have.
    pub fn encode_record(&self, entity: &str, record: &Record) -> Result<Record, Refusal> {
        let mut map = map_from_json(record);
        self.encode(&self.entity(entity)?.fields, &mut map, 0);
        Ok(map_to_json(&map))
    }

    pub(crate) fn decoded(&self, entity: &Entity, record: &Record) -> Value {
        let mut map = map_from_json(record);
        self.decode(&entity.fields, &mut map, 0);
        Value::Map(map)
    }

    pub(crate) fn decode(&self, fields: &Fields, map: &mut Map, depth: usize) {
        self.fill_types(fields, map, depth);
        self.each_value(fields, map, depth, &decode_value);
    }

    /// Gives every value of a value type the literal defaults of that type, so that what is stored
    /// has them.
    fn fill_types(&self, fields: &Fields, map: &mut Map, depth: usize) {
        for (name, field) in fields {
            if let Some(value) = map.get_mut(name) {
                self.fill_value(field, value, depth + 1);
            }
        }
    }

    fn fill_value(&self, field: &Field, value: &mut Value, depth: usize) {
        if depth > MAX_DEPTH {
            return;
        }
        match (value, &field.kind, &field.element) {
            (Value::List(items), Kind::List, Some(element)) => {
                for item in items {
                    self.fill_value(element, item, depth + 1);
                }
            }
            (value, Kind::Named(target), _) if value.as_str() == Some("") => {
                // A form sends "" for a value it left empty.
                if self.value_type(target).is_some() {
                    *value = Value::Null;
                }
            }
            (Value::Map(map), Kind::Ref(target) | Kind::Named(target), _) => {
                if let Some(of) = self.value_type(target) {
                    for (name, inner) in &of.fields {
                        if let Some(Default::Literal(default)) = &inner.default {
                            if !map.contains_key(name) {
                                map.insert(name.clone(), default.clone());
                            }
                        }
                    }
                    self.fill_types(&of.fields, map, depth);
                } else if let Some(entity) = self.model.entities.get(target) {
                    if entity.embedded {
                        self.fill_types(&entity.fields, map, depth);
                    }
                }
            }
            _ => {}
        }
    }

    /// The value type of a name. An entity of the same name comes first.
    fn value_type(&self, name: &str) -> Option<&Entity> {
        if self.model.entities.contains_key(name) {
            return None;
        }
        self.model.types.get(name)
    }

    fn encode(&self, fields: &Fields, map: &mut Map, depth: usize) {
        self.each_value(fields, map, depth, &encode_value);
    }

    /// Changes every value that a field of the entity, or of what is embedded in it, holds.
    fn each_value(
        &self,
        fields: &Fields,
        map: &mut Map,
        depth: usize,
        change: &dyn Fn(&Field, &mut Value),
    ) {
        if depth > MAX_DEPTH {
            return;
        }
        for (name, field) in fields {
            if let Some(value) = map.get_mut(name).filter(|value| !value.is_null()) {
                self.change_value(field, value, depth + 1, change);
            }
        }
    }

    fn change_value(
        &self,
        field: &Field,
        value: &mut Value,
        depth: usize,
        change: &dyn Fn(&Field, &mut Value),
    ) {
        change(field, value);
        match (value, &field.kind, &field.element) {
            (Value::List(items), Kind::List, Some(element)) => {
                items
                    .iter_mut()
                    .for_each(|item| self.change_value(element, item, depth + 1, change));
            }
            (Value::Map(map), Kind::Ref(target) | Kind::Named(target), _) => {
                let fields = match self.model.entities.get(target) {
                    Some(entity) => entity.embedded.then_some(&entity.fields),
                    None => self.model.types.get(target).map(|of| &of.fields),
                };
                if let Some(fields) = fields {
                    self.each_value(fields, map, depth, change);
                }
            }
            _ => {}
        }
    }

    // -----------------------------------------------------------------------
    // Defaults and computed fields
    // -----------------------------------------------------------------------

    /// A new record with the declared default of every field it does not have.
    ///
    /// # Errors
    ///
    /// `UNKNOWN_ENTITY` for an entity the model does not have.
    pub fn apply_defaults(
        &self,
        entity: &str,
        record: &Record,
        actor: Option<&Actor>,
        now: Option<&str>,
    ) -> Result<Record, Refusal> {
        let entity = self.entity(entity)?;
        let actor = actor.map_or(Value::Null, Actor::to_value);
        let now = Value::String(now.map_or_else(|| Ok(temporal::clock()), temporal::normalize)?);
        let record = self.with_defaults(entity, self.decoded(entity, record), &actor, &now);
        Ok(super::to_record(&record))
    }

    pub(crate) fn with_defaults(
        &self,
        entity: &Entity,
        mut record: Value,
        actor: &Value,
        now: &Value,
    ) -> Value {
        for (name, field) in &entity.fields {
            let Some(default) = field.default.as_ref().filter(|_| !record.has(name)) else {
                continue;
            };
            let value = match default {
                Default::Literal(value) => value.clone(),
                Default::Computed(expr, written) => {
                    let names = [("actor", actor), ("now", now)];
                    let value = self.value_of(expr, &record, &names, None);
                    value.map_or_else(|_| written.clone(), |value| field.held(value))
                }
            };
            record.set(name, value);
        }
        record
    }

    /// A record with its computed fields. One whose formula fails, such as a division by zero, is null:
    /// the value it came with may be the caller's, and never stands in for the one that is missing.
    ///
    /// # Errors
    ///
    /// The code of a decision table that a formula asks and that does not decide, such as
    /// `DECISION_NO_MATCH`, or `UNKNOWN_ENTITY`.
    pub fn compute(&self, entity: &str, record: &Record) -> Result<Record, Refusal> {
        let entity = self.entity(entity)?;
        Ok(super::to_record(&self.computed(
            entity,
            Value::Map(map_from_json(record)),
            None,
        )?))
    }

    pub(crate) fn computed(
        &self,
        entity: &Entity,
        mut record: Value,
        now: Option<&str>,
    ) -> Result<Value, Refusal> {
        if let Value::Map(map) = &mut record {
            self.decode(&entity.fields, map, 0);
        }
        self.compute_fields(&entity.fields, &mut record, now, 0)?;
        Ok(record)
    }

    /// The rows a record holds are computed first, so that its own fields read what they hold now.
    fn compute_fields(
        &self,
        fields: &Fields,
        record: &mut Value,
        now: Option<&str>,
        depth: usize,
    ) -> Result<(), Refusal> {
        if let (Value::Map(map), true) = (&mut *record, depth <= MAX_DEPTH) {
            for (name, field) in fields {
                if let Some(value) = map.get_mut(name) {
                    self.compute_rows(field, value, now, depth + 1)?;
                }
            }
        }
        for (name, field) in fields {
            if let Some(formula) = &field.compute {
                let value = match self.value_of(formula, record, &[], now) {
                    Err(error) if error.undecided => return Err(error.into()),
                    value => value.map_or(Value::Null, |value| field.held(value)),
                };
                record.set(name, value);
            }
        }
        Ok(())
    }

    /// Computes the rows of embedded entities that a value holds, at every depth.
    pub(crate) fn compute_rows(
        &self,
        field: &Field,
        value: &mut Value,
        now: Option<&str>,
        depth: usize,
    ) -> Result<(), Refusal> {
        match (&field.kind, &field.element) {
            (Kind::List, Some(element)) => {
                if let Value::List(items) = value {
                    for item in items {
                        self.compute_rows(element, item, now, depth + 1)?;
                    }
                }
            }
            (Kind::Ref(target) | Kind::Named(target), _) if value.as_map().is_some() => {
                let held = match self.model.entities.get(target) {
                    Some(entity) => entity.embedded.then_some(&entity.fields),
                    None => self.model.types.get(target).map(|of| &of.fields),
                };
                if let Some(fields) = held {
                    self.compute_fields(fields, value, now, depth)?;
                }
            }
            _ => {}
        }
        Ok(())
    }

    fn value_of(
        &self,
        expr: &Expr,
        record: &Value,
        names: &[(&str, &Value)],
        now: Option<&str>,
    ) -> Result<Value, EvalError> {
        evaluate(expr, &self.tables(now).scope(record, names)).map(std::borrow::Cow::into_owned)
    }

    // -----------------------------------------------------------------------
    // Validation
    // -----------------------------------------------------------------------

    /// Everything about a record that the model does not allow: its fields, its rules, its invariants.
    /// An empty list is a valid record.
    ///
    /// `now` chooses between the periods of a rule that names no field for its effective date.
    pub fn validate(&self, entity: &str, record: &Record, now: Option<&str>) -> Vec<Violation> {
        match self.entity(entity) {
            Ok(entity) => self.violations(entity, &self.decoded(entity, record), now),
            Err(refusal) => vec![Violation::new(refusal.code, None, refusal.message)],
        }
    }

    pub(crate) fn violations(
        &self,
        entity: &Entity,
        record: &Value,
        now: Option<&str>,
    ) -> Vec<Violation> {
        let mut found = Vec::new();
        self.check_fields(&entity.fields, record, "", &mut found, 0, now);
        self.check_rules(entity, record, now, &mut found);
        self.check_invariants(entity, record, now, &mut found);
        found
    }

    fn check_rules(
        &self,
        entity: &Entity,
        record: &Value,
        now: Option<&str>,
        found: &mut Vec<Violation>,
    ) {
        for rule in &entity.rules {
            let mut add = |code: std::borrow::Cow<'static, str>, message: &str| {
                let violation = Violation::new(code, rule.field.as_deref(), message);
                found.push(Violation {
                    id: rule.id.clone(),
                    ..violation
                });
            };
            let check = match rule.check.applicable(record, now) {
                Ok(check) => check,
                Err(refusal) => {
                    add(refusal.code, &refusal.message);
                    continue;
                }
            };
            let message = check.message.as_ref().unwrap_or(&rule.message);
            match holds(&check.expr, &self.tables(now).scope(record, &[])) {
                Ok(true) => {}
                Ok(false) => add("RULE_FAILED".into(), message),
                Err(_) => add("RULE_EVALUATION_ERROR".into(), message),
            }
        }
    }

    pub(crate) fn check_invariants(
        &self,
        entity: &Entity,
        record: &Value,
        now: Option<&str>,
        found: &mut Vec<Violation>,
    ) {
        for invariant in &entity.invariants {
            let code = match holds(&invariant.assert, &self.tables(now).scope(record, &[])) {
                Ok(true) => continue,
                Ok(false) => "INVARIANT_FAILED",
                // One that cannot be evaluated has not been shown to hold.
                Err(_) => "INVARIANT_EVALUATION_ERROR",
            };
            let violation = Violation::new(code, None, invariant.message.as_str());
            found.push(Violation {
                id: invariant.id.clone(),
                ..violation
            });
        }
    }

    /// The fields of a record, or of one row of an embedded entity, whose errors name the field by its
    /// path (`lines.0.qty`).
    fn check_fields(
        &self,
        fields: &Fields,
        record: &Value,
        prefix: &str,
        found: &mut Vec<Violation>,
        depth: usize,
        now: Option<&str>,
    ) {
        for (name, field) in fields {
            self.check_field(
                field,
                record.get(name),
                &format!("{prefix}{name}"),
                found,
                depth,
                now,
            );
        }
    }

    pub(crate) fn check_field(
        &self,
        field: &Field,
        value: &Value,
        path: &str,
        found: &mut Vec<Violation>,
        depth: usize,
        now: Option<&str>,
    ) {
        let mut add = |code: &'static str, problem: String| {
            found.push(Violation::new(
                code,
                Some(path),
                format!("Field '{path}' {problem}"),
            ));
        };
        // A blank is how a form says "no value", so it has neither a type nor a bound.
        if value.is_blank() {
            if field.required {
                add("REQUIRED_FIELD", "is required".into());
            }
            return;
        }
        if let Some((code, expected)) = self.mismatch(field, value) {
            return add(code, format!("must be {expected}"));
        }
        let size = size_of(field, value);
        let measured = size.as_ref().map(|(count, _)| count).or(value.as_number());
        for (bound, beyond, code, word, sign) in [
            (&field.min, Ordering::Less, "MIN_CONSTRAINT", "least", ">="),
            (
                &field.max,
                Ordering::Greater,
                "MAX_CONSTRAINT",
                "most",
                "<=",
            ),
        ] {
            if let (Some(measured), Some(bound)) = (measured, bound) {
                if measured.compare(bound) == Some(beyond) {
                    add(
                        code,
                        match &size {
                            Some((_, unit)) => {
                                let plural = if bound == &Numeric::Float(1.0) {
                                    ""
                                } else {
                                    "s"
                                };
                                format!("must have at {word} {bound} {unit}{plural}")
                            }
                            None => format!("must be {sign} {bound}"),
                        },
                    );
                }
            }
        }
        if field.kind == Kind::Enum
            && !field.values.is_empty()
            && !field.values.contains(&value.text())
        {
            add(
                "INVALID_ENUM_VALUE",
                format!("must be one of: {}", field.values.join(", ")),
            );
        }
        self.check_embedded(field, value, path, found, depth, now);
    }

    /// What a field holds in itself: the entries of a list, or the row of an embedded entity.
    fn check_embedded(
        &self,
        field: &Field,
        value: &Value,
        path: &str,
        found: &mut Vec<Violation>,
        depth: usize,
        now: Option<&str>,
    ) {
        if depth > MAX_DEPTH {
            return;
        }
        match (&field.kind, &field.element, value) {
            (Kind::List, Some(element), Value::List(items)) => {
                for (index, item) in items
                    .iter()
                    .enumerate()
                    .filter(|(_, item)| !item.is_blank())
                {
                    let at = format!("{path}.{index}");
                    self.check_field(element, item, &at, found, depth + 1, now);
                }
            }
            (Kind::Ref(target) | Kind::Named(target), _, Value::Map(map)) => {
                if let Some(of) = self.value_type(target) {
                    self.check_typed(target, of, value, map, path, found, depth, now);
                } else if let Some(entity) = self
                    .model
                    .entities
                    .get(target)
                    .filter(|entity| entity.embedded)
                {
                    // As for a value type: a rule is only asked about a row whose fields hold.
                    let before = found.len();
                    let prefix = format!("{path}.");
                    self.check_fields(&entity.fields, value, &prefix, found, depth + 1, now);
                    if found.len() == before {
                        self.check_held(entity, value, path, now, found);
                    }
                }
            }
            _ => {}
        }
    }

    /// A value of a value type: its keys, its fields and then the rules of the type (ADR-0066).
    #[allow(clippy::too_many_arguments)]
    fn check_typed(
        &self,
        name: &str,
        of: &Entity,
        value: &Value,
        map: &Map,
        path: &str,
        found: &mut Vec<Violation>,
        depth: usize,
        now: Option<&str>,
    ) {
        if of.fields.values().any(|field| field.uncompiled) {
            let message = format!("The type {name} is not compiled; compile the model again");
            found.push(Violation::new("TYPE_UNSUPPORTED", Some(path), message));
            return;
        }
        let before = found.len();
        let mut unknown: Vec<&String> = map
            .iter()
            .map(|(key, _)| key)
            .filter(|key| !of.fields.contains_key(*key))
            .collect();
        unknown.sort();
        for key in unknown {
            let at = format!("{path}.{key}");
            let message = format!("Field '{at}' is not a field of {name}");
            found.push(Violation::new("UNKNOWN_FIELD", Some(&at), message));
        }
        self.check_fields(
            &of.fields,
            value,
            &format!("{path}."),
            found,
            depth + 1,
            now,
        );
        // A rule is only asked about a value whose fields hold, so that it cannot fail for them.
        if found.len() > before {
            return;
        }
        // No period can be chosen by the moment of the call: a type has no versioned rules.
        self.check_held(of, value, path, None, found);
    }

    /// The rules and invariants of what a record holds, a row or a value, under its path.
    fn check_held(
        &self,
        of: &Entity,
        value: &Value,
        path: &str,
        now: Option<&str>,
        found: &mut Vec<Violation>,
    ) {
        let before = found.len();
        self.check_rules(of, value, now, found);
        self.check_invariants(of, value, now, found);
        for violation in &mut found[before..] {
            violation.field = Some(match &violation.field {
                Some(field) => format!("{path}.{field}"),
                None => path.to_string(),
            });
        }
    }

    /// The invariants that the rows of the record break, whatever else is wrong with them.
    pub(crate) fn check_row_invariants(
        &self,
        entity: &Entity,
        record: &Value,
        now: &str,
        found: &mut Vec<Violation>,
    ) {
        let mut broken = Vec::new();
        for (name, field) in &entity.fields {
            let held = field.element.as_deref().unwrap_or(field);
            if let Kind::Ref(target) | Kind::Named(target) = &held.kind {
                if self.is_embedded(target) {
                    self.check_field(field, record.get(name), name, &mut broken, 0, Some(now));
                }
            }
        }
        broken.retain(|violation| violation.code.starts_with("INVARIANT_"));
        found.append(&mut broken);
    }

    /// The first input of an action that is no value of the type it declares. An input that was not
    /// sent is not asked for here.
    pub(crate) fn check_input(
        &self,
        fields: &Fields,
        input: &Value,
        now: &str,
    ) -> Result<(), Refusal> {
        let mut found = Vec::new();
        for (name, field) in fields {
            let value = input.get(name);
            if *value != Value::Null {
                // The rows of an input are checked as they will stand in a record.
                let mut value = value.clone();
                self.compute_rows(field, &mut value, Some(now), 0)?;
                self.check_field(field, &value, name, &mut found, 0, Some(now));
            }
        }
        match found.into_iter().next() {
            Some(violation) => Err(Refusal::new(violation.code, violation.message)),
            None => Ok(()),
        }
    }

    /// What a value should have been, if it is none of the field's type.
    fn mismatch(&self, field: &Field, value: &Value) -> Option<(&'static str, String)> {
        let text = value.as_str();
        let whole = |value: &f64| value.fract() == 0.0 && value.abs() <= LARGEST_WHOLE;
        let formatted = |is_valid: fn(&str) -> bool, expected: &str| match text {
            None => Some(("TYPE_MISMATCH", "text".to_string())),
            Some(text) if is_valid(text) => None,
            Some(_) => Some(("INVALID_FORMAT", expected.into())),
        };
        let typed = |is_valid: bool, expected: &str| {
            (!is_valid).then(|| ("TYPE_MISMATCH", expected.to_string()))
        };
        match &field.kind {
            Kind::Text => typed(text.is_some(), "text"),
            Kind::Email => formatted(is_email, "an email address, such as \"name@example.com\""),
            Kind::Url => formatted(
                is_web_url,
                "a web address starting with http:// or https://, such as \"https://example.com\"",
            ),
            Kind::Uuid => formatted(
                is_uuid,
                "a UUID, such as \"123e4567-e89b-12d3-a456-426614174000\"",
            ),
            Kind::Decimal => (value.as_number().is_none()).then(|| {
                (
                    "INVALID_DECIMAL",
                    "a decimal number, such as \"12.50\"".to_string(),
                )
            }),
            Kind::Int => typed(
                matches!(value, Value::Number(Numeric::Float(value)) if whole(value)),
                "a whole number between -9007199254740991 and 9007199254740991",
            ),
            Kind::Float => typed(
                matches!(value, Value::Number(Numeric::Float(value)) if value.is_finite()),
                "a number",
            ),
            Kind::Bool => typed(matches!(value, Value::Bool(_)), "true or false"),
            Kind::Date => typed(
                text.is_some_and(temporal::is_date),
                "a date written YYYY-MM-DD, such as \"2026-12-06\"",
            ),
            Kind::Moment => typed(
                text.is_some_and(temporal::is_moment),
                "a UTC datetime written YYYY-MM-DDTHH:MM:SSZ, such as \"2026-12-06T04:50:10.000Z\"",
            ),
            Kind::List => typed(value.as_list().is_some(), "a list"),
            Kind::Ref(target) if self.is_embedded(target) => {
                typed(value.as_map().is_some(), "an object")
            }
            Kind::Ref(target) => {
                let target = if target.is_empty() {
                    "referenced"
                } else {
                    target
                };
                let is_key = text.is_some() || matches!(value, Value::Number(Numeric::Float(_)));
                typed(is_key, &format!("the key of a {target} record"))
            }
            Kind::Named(name) => {
                let is_object = self.is_embedded(name) || self.model.types.contains_key(name);
                typed(!is_object || value.as_map().is_some(), "an object")
            }
            Kind::Time | Kind::Enum => None,
        }
    }

    fn is_embedded(&self, entity: &str) -> bool {
        self.model
            .entities
            .get(entity)
            .is_some_and(|entity| entity.embedded)
    }
}

impl Field {
    /// A computed value as the field holds it: a float field holds a float, however many digits it had.
    fn held(&self, value: Value) -> Value {
        match value {
            Value::Number(exact @ Numeric::Exact(_)) if self.kind == Kind::Float => {
                Value::float(exact.as_f64())
            }
            value => value,
        }
    }
}

impl Value {
    fn has(&self, key: &str) -> bool {
        self.as_map().is_some_and(|map| map.contains_key(key))
    }
}

/// Reads a number that travels as a text. One that is none is left for validation to refuse.
fn decode_value(field: &Field, value: &mut Value) {
    if let Value::Number(Numeric::Exact(_)) = value {
        *value = field.held(std::mem::take(value));
        return;
    }
    let Some(text) = value.as_str() else {
        return;
    };
    let number = match field.kind {
        _ if text.is_empty() && field.kind.blank_is_absent() => {
            *value = Value::Null;
            return;
        }
        Kind::Decimal => Numeric::from_wire(text.trim()),
        Kind::Int if !text.contains('.') => Numeric::from_wire(text.trim()).filter(
            |number| matches!(number, Numeric::Float(whole) if whole.abs() <= LARGEST_WHOLE),
        ),
        Kind::Float if is_decimal_text(text.trim()) => text.trim().parse().ok().map(Numeric::Float),
        _ => None,
    };
    if let Some(number) = number {
        *value = Value::Number(number);
    }
}

fn encode_value(field: &Field, value: &mut Value) {
    if field.kind != Kind::Decimal {
        return;
    }
    let written = match value {
        Value::Number(number) => Some(number.to_wire(field.scale)),
        // A text that fits the scale, or that is no decimal, stays as it is.
        Value::String(text) => {
            let fraction = text
                .split_once('.')
                .map_or(0, |(_, fraction)| fraction.len());
            let exact = field
                .scale
                .filter(|scale| fraction > *scale)
                .and_then(|_| Numeric::from_wire(text));
            exact.map(|number| number.to_wire(field.scale))
        }
        _ => None,
    };
    if let Some(written) = written {
        *value = Value::String(written);
    }
}

/// What a bound on a text or a list counts: characters, or items.
fn size_of(field: &Field, value: &Value) -> Option<(Numeric, &'static str)> {
    let (count, unit) = match (&field.kind, value) {
        (Kind::Text | Kind::Email | Kind::Url, Value::String(text)) => {
            (text.chars().count(), "character")
        }
        (Kind::List, Value::List(items)) => (items.len(), "item"),
        _ => return None,
    };
    Some((Numeric::Float(count as f64), unit))
}

fn is_email(text: &str) -> bool {
    let Some((name, domain)) = text.split_once('@') else {
        return false;
    };
    let has_inner_dot = domain
        .char_indices()
        .any(|(at, c)| c == '.' && at > 0 && at + 1 < domain.len());
    !name.is_empty()
        && has_inner_dot
        && !domain.contains('@')
        && !text.contains(char::is_whitespace)
}

fn is_uuid(text: &str) -> bool {
    let is_right = |(at, byte): (usize, u8)| match at {
        8 | 13 | 18 | 23 => byte == b'-',
        _ => byte.is_ascii_hexdigit(),
    };
    text.len() == 36 && text.bytes().enumerate().all(is_right)
}

/// Whether a text is an absolute `http` or `https` address with a host and, if any, a possible port.
fn is_web_url(text: &str) -> bool {
    let Some((scheme, rest)) = text.split_once("://") else {
        return false;
    };
    let is_web = scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https");
    let authority = rest.split(['/', '?', '#', '\\']).next().unwrap_or_default();
    let place = authority
        .rsplit_once('@')
        .map_or(authority, |(_, place)| place);
    let (host, port) = match place.rsplit_once(':') {
        Some((host, port)) if !port.contains(']') => (host, port),
        _ => (place, ""),
    };
    let is_host = match host.strip_prefix('[') {
        Some(address) => address
            .strip_suffix(']')
            .is_some_and(|address| address.parse::<std::net::Ipv6Addr>().is_ok()),
        None => {
            !host.is_empty()
                && !host.contains(|c: char| "<>^|%:[]\"`{}".contains(c) || c.is_control())
        }
    };
    let is_port = port.is_empty()
        || (port.bytes().all(|byte| byte.is_ascii_digit()) && port.parse::<u16>().is_ok());
    is_web && is_host && is_port && !text.contains(char::is_whitespace)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_web_address_has_a_scheme_and_a_host() {
        for text in [
            "https://example.com",
            "HTTP://example.com:8080/a?b=1#c",
            "https://user@example.com",
            "https://[::1]:80/",
            "https://contoh.id/a:b",
        ] {
            assert!(is_web_url(text), "{text}");
        }
        for text in [
            "example.com",
            "javascript:alert(1)",
            "https://",
            "https:///a",
            "ftp://a.b",
            "https://a b",
            "https://a:99999",
            "https://[::1",
            "https://a|b",
        ] {
            assert!(!is_web_url(text), "{text}");
        }
    }

    #[test]
    fn an_email_address_and_a_uuid_have_a_shape() {
        assert!(is_email("a@b.co") && is_email("a.b+c@d.e.f"));
        for text in ["a", "@b.co", "a@b", "a@.co", "a@b.", "a@b@c.d", "a b@c.d"] {
            assert!(!is_email(text), "{text}");
        }
        assert!(is_uuid("123e4567-E89B-12d3-a456-426614174000"));
        assert!(!is_uuid("123e4567-e89b-12d3-a456-42661417400g") && !is_uuid("123e4567"));
    }
}
