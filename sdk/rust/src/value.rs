//! The values K1 computes with: JSON, with a decimal that keeps every digit.

use crate::decimal::Numeric;
use indexmap::IndexMap;
use serde::de::{Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};
use std::cmp::Ordering;
use std::fmt;

/// An object, in the order its keys were written: fields are computed in that order.
pub(crate) type Map = IndexMap<String, Value>;

#[derive(Debug, Clone, Default)]
pub(crate) enum Value {
    #[default]
    Null,
    Bool(bool),
    Number(Numeric),
    String(String),
    List(Vec<Value>),
    Map(Map),
}

pub(crate) static NULL: Value = Value::Null;

impl Value {
    pub(crate) fn float(value: f64) -> Self {
        Value::Number(Numeric::Float(value))
    }

    pub(crate) fn is_null(&self) -> bool {
        matches!(self, Value::Null)
    }

    /// Nothing, or the blank a form sends for a field it left empty.
    pub(crate) fn is_blank(&self) -> bool {
        self.is_null() || self.as_str() == Some("")
    }

    pub(crate) fn as_str(&self) -> Option<&str> {
        match self {
            Value::String(text) => Some(text),
            _ => None,
        }
    }

    pub(crate) fn as_number(&self) -> Option<&Numeric> {
        match self {
            Value::Number(number) => Some(number),
            _ => None,
        }
    }

    pub(crate) fn as_list(&self) -> Option<&[Value]> {
        match self {
            Value::List(items) => Some(items),
            _ => None,
        }
    }

    pub(crate) fn as_map(&self) -> Option<&Map> {
        match self {
            Value::Map(map) => Some(map),
            _ => None,
        }
    }

    /// What an object has under a key, which is null for a key it does not have.
    pub(crate) fn get(&self, key: &str) -> &Value {
        self.as_map().and_then(|map| map.get(key)).unwrap_or(&NULL)
    }

    pub(crate) fn set(&mut self, key: &str, value: Value) {
        if let Value::Map(map) = self {
            map.insert(key.into(), value);
        }
    }

    /// Whether a condition with this value holds: not for null, false, zero and an empty text.
    pub(crate) fn is_truthy(&self) -> bool {
        match self {
            Value::Null => false,
            Value::Bool(value) => *value,
            Value::Number(Numeric::Float(value)) => *value != 0.0 && !value.is_nan(),
            Value::String(text) => !text.is_empty(),
            Value::Number(_) | Value::List(_) | Value::Map(_) => true,
        }
    }

    /// The value as `concat`, `upper` and a text cell of a decision table read it.
    pub(crate) fn text(&self) -> String {
        match self {
            Value::Null => "null".into(),
            Value::Bool(value) => value.to_string(),
            Value::Number(number) => number.to_string(),
            Value::String(text) => text.clone(),
            Value::List(items) => {
                let texts = items.iter().map(|item| {
                    if item.is_null() {
                        String::new()
                    } else {
                        item.text()
                    }
                });
                texts.collect::<Vec<_>>().join(",")
            }
            Value::Map(_) => self.to_json().to_string(),
        }
    }

    /// The order of two numbers, two texts (by code point) or two booleans; none for anything else.
    pub(crate) fn order(&self, other: &Self) -> Option<Ordering> {
        match (self, other) {
            (Value::Number(a), Value::Number(b)) => a.compare(b),
            (Value::String(a), Value::String(b)) => Some(a.cmp(b)),
            (Value::Bool(a), Value::Bool(b)) => Some(a.cmp(b)),
            _ => None,
        }
    }

    pub(crate) fn to_json(&self) -> serde_json::Value {
        match self {
            Value::Null => serde_json::Value::Null,
            Value::Bool(value) => (*value).into(),
            Value::Number(Numeric::Float(value)) => {
                // Whole numbers are written without a fraction, as every other engine writes them.
                if value.fract() == 0.0 && value.abs() <= 9_007_199_254_740_992.0 {
                    (*value as i64).into()
                } else {
                    (*value).into()
                }
            }
            Value::Number(exact) => exact.to_string().into(),
            Value::String(text) => text.clone().into(),
            Value::List(items) => items.iter().map(Value::to_json).collect(),
            Value::Map(map) => map_to_json(map).into(),
        }
    }

    pub(crate) fn from_json(json: &serde_json::Value) -> Self {
        match json {
            serde_json::Value::Null => Value::Null,
            serde_json::Value::Bool(value) => Value::Bool(*value),
            serde_json::Value::Number(number) => Value::float(number.as_f64().unwrap_or(f64::NAN)),
            serde_json::Value::String(text) => Value::String(text.clone()),
            serde_json::Value::Array(items) => {
                Value::List(items.iter().map(Value::from_json).collect())
            }
            serde_json::Value::Object(map) => Value::Map(map_from_json(map)),
        }
    }
}

pub(crate) fn map_from_json(json: &serde_json::Map<String, serde_json::Value>) -> Map {
    json.iter()
        .map(|(key, value)| (key.clone(), Value::from_json(value)))
        .collect()
}

pub(crate) fn map_to_json(map: &Map) -> serde_json::Map<String, serde_json::Value> {
    map.iter()
        .map(|(key, value)| (key.clone(), value.to_json()))
        .collect()
}

/// Equality of two JSON values, with an absent key equal to a null one and key order of no account.
impl PartialEq for Value {
    fn eq(&self, other: &Self) -> bool {
        match (self, other) {
            (Value::Null, Value::Null) => true,
            (Value::Bool(a), Value::Bool(b)) => a == b,
            (Value::Number(a), Value::Number(b)) => a == b,
            (Value::String(a), Value::String(b)) => a == b,
            (Value::List(a), Value::List(b)) => a == b,
            (Value::Map(a), Value::Map(b)) => {
                let same =
                    |key: &String| a.get(key).unwrap_or(&NULL) == b.get(key).unwrap_or(&NULL);
                a.keys().all(same) && b.keys().all(same)
            }
            _ => false,
        }
    }
}

impl From<&str> for Value {
    fn from(text: &str) -> Self {
        Value::String(text.into())
    }
}

/// Read straight from the text, so that the order of the keys is that of the document.
impl<'de> Deserialize<'de> for Value {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct AnyJson;

        impl<'de> Visitor<'de> for AnyJson {
            type Value = Value;

            fn expecting(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
                out.write_str("a JSON value")
            }

            fn visit_unit<E>(self) -> Result<Value, E> {
                Ok(Value::Null)
            }

            fn visit_bool<E>(self, value: bool) -> Result<Value, E> {
                Ok(Value::Bool(value))
            }

            fn visit_i64<E>(self, value: i64) -> Result<Value, E> {
                Ok(Value::float(value as f64))
            }

            fn visit_u64<E>(self, value: u64) -> Result<Value, E> {
                Ok(Value::float(value as f64))
            }

            fn visit_f64<E>(self, value: f64) -> Result<Value, E> {
                Ok(Value::float(value))
            }

            fn visit_str<E>(self, value: &str) -> Result<Value, E> {
                Ok(value.into())
            }

            fn visit_string<E>(self, value: String) -> Result<Value, E> {
                Ok(Value::String(value))
            }

            fn visit_seq<A: SeqAccess<'de>>(self, mut items: A) -> Result<Value, A::Error> {
                let mut list = Vec::new();
                while let Some(item) = items.next_element()? {
                    list.push(item);
                }
                Ok(Value::List(list))
            }

            fn visit_map<A: MapAccess<'de>>(self, mut entries: A) -> Result<Value, A::Error> {
                let mut map = Map::new();
                while let Some((key, value)) = entries.next_entry()? {
                    map.insert(key, value);
                }
                Ok(Value::Map(map))
            }
        }

        deserializer.deserialize_any(AnyJson)
    }
}
