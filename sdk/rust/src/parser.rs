//! The infix syntax of K1 (`spec/k1.ebnf`): one pass over the text, no recursion without a limit.

use crate::error::ParseError;
use crate::expr::{is_name_part, is_name_start, Expr};
use crate::value::Value;

const MAX_DEPTH: usize = 64;
const MAX_NODES: usize = 100;

/// Binary operators by how tightly they bind, loosest first. All of them group to the left.
const LEVELS: [&[&str]; 6] = [
    &["||"],
    &["&&"],
    &["==", "!="],
    &["<=", ">=", "<", ">"],
    &["+", "-"],
    &["*", "/", "%"],
];

#[derive(Debug, Clone, PartialEq)]
enum Token {
    Number(String),
    Text(String),
    Name(String),
    Symbol(&'static str),
    End,
}

impl Token {
    fn shown(&self) -> &str {
        match self {
            Token::Number(text) | Token::Text(text) | Token::Name(text) => text,
            Token::Symbol(symbol) => symbol,
            Token::End => "",
        }
    }
}

/// Longest first, so that `<=` is not read as `<`.
const SYMBOLS: [&str; 21] = [
    "||", "&&", "==", "!=", "<=", ">=", "+", "-", "*", "/", "%", "!", "<", ">", "=", "(", ")", "[",
    "]", ",", ".",
];

fn tokenize(source: &str) -> Result<Vec<(Token, usize)>, ParseError> {
    let mut tokens = Vec::new();
    let mut at = 0;
    while let Some(first) = source[at..].chars().next() {
        let rest = &source[at..];
        let (token, length) = if matches!(first, ' ' | '\t' | '\r' | '\n') {
            at += 1;
            continue;
        } else if first.is_ascii_digit() {
            let length = number_length(rest);
            (Token::Number(rest[..length].into()), length)
        } else if first == '"' || first == '\'' {
            let (text, length) = read_text(source, at, first)?;
            (Token::Text(text), length)
        } else if is_name_start(first) {
            let length = rest.find(|c| !is_name_part(c)).unwrap_or(rest.len());
            (Token::Name(rest[..length].into()), length)
        } else if let Some(symbol) = SYMBOLS.iter().find(|symbol| rest.starts_with(**symbol)) {
            (Token::Symbol(symbol), symbol.len())
        } else {
            let message = format!("Unexpected character '{first}' in expression");
            return Err(ParseError::at(source, at, "UNEXPECTED_CHARACTER", message));
        };
        tokens.push((token, at));
        at += length;
    }
    tokens.push((Token::End, source.len()));
    Ok(tokens)
}

fn number_length(text: &str) -> usize {
    let digits = |from: usize| text[from..].bytes().take_while(u8::is_ascii_digit).count();
    let whole = digits(0);
    match text[whole..].starts_with('.').then(|| digits(whole + 1)) {
        Some(fraction) if fraction > 0 => whole + 1 + fraction,
        _ => whole,
    }
}

/// The text between two quotes, and the length of what stands for it in the source.
fn read_text(source: &str, start: usize, quote: char) -> Result<(String, usize), ParseError> {
    let unterminated = || {
        let message = "Unterminated string literal in expression".into();
        ParseError::at(source, start, "UNTERMINATED_STRING", message)
    };
    let mut text = String::new();
    let mut chars = source[start + 1..]
        .char_indices()
        .map(|(offset, c)| (start + 1 + offset, c));
    while let Some((at, c)) = chars.next() {
        match c {
            _ if c == quote => return Ok((text, at + 1 - start)),
            '\n' | '\r' => return Err(unterminated()),
            '\\' => match chars.next().map(|(_, escaped)| escaped) {
                None => {
                    let message = "Unterminated escape sequence".into();
                    return Err(ParseError::at(
                        source,
                        source.len(),
                        "UNTERMINATED_ESCAPE",
                        message,
                    ));
                }
                Some('b') => text.push('\u{8}'),
                Some('t') => text.push('\t'),
                Some('n') => text.push('\n'),
                Some('f') => text.push('\u{c}'),
                Some('r') => text.push('\r'),
                Some('u') => {
                    let invalid = || {
                        let message = "Invalid unicode escape sequence in string".into();
                        ParseError::at(source, at, "INVALID_UNICODE_ESCAPE", message)
                    };
                    let (escaped, length) = unicode_escape(&source[at..]).ok_or_else(invalid)?;
                    text.push(escaped);
                    // `\u` is behind us; the digits, and the second half of a pair, are not.
                    chars.by_ref().take(length - 2).for_each(drop);
                }
                Some(other) => text.push(other),
            },
            _ => text.push(c),
        }
    }
    Err(unterminated())
}

/// The character of `\uXXXX`, or of the two that stand for one outside the basic plane.
fn unicode_escape(text: &str) -> Option<(char, usize)> {
    let unit = |from: usize| {
        let digits = text.get(from..from + 6)?.strip_prefix("\\u")?;
        digits
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit())
            .then(|| u16::from_str_radix(digits, 16).ok())?
    };
    let first = unit(0)?;
    if let Some(c) = char::from_u32(first.into()) {
        return Some((c, 6));
    }
    let pair = char::decode_utf16([first, unit(6)?]).next()?.ok()?;
    Some((pair, 12))
}

pub(crate) fn parse(source: &str) -> Result<Expr, ParseError> {
    let mut parser = Parser {
        source,
        tokens: tokenize(source)?,
        at: 0,
        depth: 0,
        nodes: 0,
    };
    let expr = parser.binary(0)?;
    match parser.peek() {
        Token::End => Ok(expr),
        token => {
            let message = format!("Unexpected token '{}' after expression", token.shown());
            Err(parser.error("UNEXPECTED_TRAILING_TOKEN", message))
        }
    }
}

struct Parser<'a> {
    source: &'a str,
    tokens: Vec<(Token, usize)>,
    at: usize,
    depth: usize,
    nodes: usize,
}

impl Parser<'_> {
    fn peek(&self) -> &Token {
        &self.tokens[self.at].0
    }

    /// The token at hand. The last one is the end, which stays at hand.
    fn next(&mut self) -> Token {
        let token = self.peek().clone();
        self.at = (self.at + 1).min(self.tokens.len() - 1);
        token
    }

    fn error(&self, code: &'static str, message: String) -> ParseError {
        ParseError::at(self.source, self.tokens[self.at].1, code, message)
    }

    fn node(&mut self, expr: Expr) -> Result<Expr, ParseError> {
        self.nodes += 1;
        if self.nodes > MAX_NODES {
            let message =
                format!("Expression exceeds maximum complexity limit of {MAX_NODES} AST nodes");
            return Err(self.error("EXPRESSION_TOO_COMPLEX", message));
        }
        Ok(expr)
    }

    fn take(&mut self, symbols: &[&'static str]) -> Option<&'static str> {
        match self.peek() {
            Token::Symbol(symbol) if symbols.contains(symbol) => {
                let symbol = *symbol;
                self.at += 1;
                Some(symbol)
            }
            _ => None,
        }
    }

    fn expect(&mut self, symbol: &'static str, message: &str) -> Result<(), ParseError> {
        match self.take(&[symbol]) {
            Some(_) => Ok(()),
            None => Err(self.error("EXPECTED_PUNCTUATION", message.into())),
        }
    }

    /// Runs one level of the grammar, each of which counts towards the depth.
    fn level(
        &mut self,
        parse: impl FnOnce(&mut Self) -> Result<Expr, ParseError>,
    ) -> Result<Expr, ParseError> {
        self.depth += 1;
        if self.depth > MAX_DEPTH {
            let message = format!("Expression exceeds maximum tree depth of {MAX_DEPTH}");
            return Err(self.error("EXPRESSION_TOO_DEEP", message));
        }
        let expr = parse(self)?;
        self.depth -= 1;
        Ok(expr)
    }

    fn binary(&mut self, level: usize) -> Result<Expr, ParseError> {
        let Some(operators) = LEVELS.get(level) else {
            return self.unary();
        };
        self.level(|parser| {
            let mut left = parser.binary(level + 1)?;
            while let Some(operator) = parser.take(operators) {
                let right = parser.binary(level + 1)?;
                left = parser.node(Expr::call(operator, vec![left, right]))?;
            }
            Ok(left)
        })
    }

    fn unary(&mut self) -> Result<Expr, ParseError> {
        self.level(|parser| match parser.take(&["!", "-"]) {
            Some(operator) => {
                let operand = parser.unary()?;
                parser.node(Expr::call(operator, vec![operand]))
            }
            None => parser.primary(),
        })
    }

    fn primary(&mut self) -> Result<Expr, ParseError> {
        if self.take(&["("]).is_some() {
            let expr = self.binary(0)?;
            self.expect(")", "Expected ')' after grouped expression")?;
            return Ok(expr);
        }
        let expr = match self.peek().clone() {
            Token::Number(digits) => Expr::number(digits.parse().unwrap_or(f64::INFINITY)),
            Token::Text(text) => Expr::Literal(Value::String(text)),
            Token::Name(name) => match name.as_str() {
                "null" => Expr::Literal(Value::Null),
                "true" => Expr::Literal(Value::Bool(true)),
                "false" => Expr::Literal(Value::Bool(false)),
                _ => return self.named(name),
            },
            token => {
                let message = format!("Unexpected token '{}' in expression", token.shown());
                return Err(self.error("UNEXPECTED_TOKEN", message));
            }
        };
        self.next();
        self.node(expr)
    }

    /// A function call or a path: both start with a name.
    fn named(&mut self, name: String) -> Result<Expr, ParseError> {
        self.next();
        if self.take(&["("]).is_some() {
            let mut args = Vec::new();
            if self.peek() != &Token::Symbol(")") {
                args.push(self.binary(0)?);
                while self.take(&[","]).is_some() {
                    args.push(self.binary(0)?);
                }
            }
            self.expect(")", "Expected ')' after function arguments")?;
            return self.node(Expr::call(name, args));
        }

        let mut path = name;
        while let Some(symbol) = self.take(&[".", "["]) {
            let token = self.peek().clone();
            match (symbol, &token) {
                (".", Token::Name(name)) => path.push_str(&format!(".{name}")),
                (".", _) => {
                    let message = "Expected identifier after '.' in path".into();
                    return Err(self.error("UNEXPECTED_TOKEN", message));
                }
                (_, Token::Number(index)) if !index.contains('.') => {
                    path.push_str(&format!("[{index}]"))
                }
                (_, Token::Text(name)) => path.push_str(&format!("['{name}']")),
                _ => {
                    let shown = token.shown();
                    let message = format!(
                        "Expected integer or string literal index inside '[...]', got '{shown}'"
                    );
                    return Err(self.error("INVALID_PATH_INDEX", message));
                }
            }
            self.next();
            if symbol == "[" {
                self.expect("]", "Expected ']' after index in path")?;
            }
        }
        self.node(Expr::bind(path))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn code(source: &str) -> &'static str {
        parse(source).expect_err(source).code
    }

    #[test]
    fn what_is_no_expression_is_refused_with_its_code() {
        for (source, expected) in [
            ("", "UNEXPECTED_TOKEN"),
            ("1 +", "UNEXPECTED_TOKEN"),
            ("a b", "UNEXPECTED_TRAILING_TOKEN"),
            ("a = b", "UNEXPECTED_TRAILING_TOKEN"),
            ("(a", "EXPECTED_PUNCTUATION"),
            ("f(a", "EXPECTED_PUNCTUATION"),
            ("a.1", "UNEXPECTED_TOKEN"),
            ("a.'b'", "UNEXPECTED_TOKEN"),
            ("a[b]", "INVALID_PATH_INDEX"),
            ("a[1.5]", "INVALID_PATH_INDEX"),
            ("'abc", "UNTERMINATED_STRING"),
            ("'a\nb'", "UNTERMINATED_STRING"),
            ("'a\\", "UNTERMINATED_ESCAPE"),
            ("'\\u12'", "INVALID_UNICODE_ESCAPE"),
            ("'\\ud840'", "INVALID_UNICODE_ESCAPE"),
            ("a # b", "UNEXPECTED_CHARACTER"),
            ("é", "UNEXPECTED_CHARACTER"),
        ] {
            assert_eq!(code(source), expected, "{source}");
        }
    }

    #[test]
    fn an_expression_has_a_depth_and_a_size() {
        assert_eq!(
            code(&format!("{}1{}", "(".repeat(40), ")".repeat(40))),
            "EXPRESSION_TOO_DEEP"
        );
        assert_eq!(code(&"!".repeat(100_000)), "EXPRESSION_TOO_DEEP");
        assert_eq!(code(&vec!["1"; 60].join("+")), "EXPRESSION_TOO_COMPLEX");
        assert!(parse(&vec!["1"; 50].join("+")).is_ok());
    }

    #[test]
    fn escapes_name_the_character_they_stand_for() {
        let text = |source: &str| match parse(source) {
            Ok(Expr::Literal(Value::String(text))) => text,
            other => panic!("{source}: {other:?}"),
        };
        assert_eq!(text(r"'it\'s'"), "it's");
        assert_eq!(text(r"'\u0041\u5c71x'"), "A\u{5c71}x");
        assert_eq!(text(r"'\ud840\udc00!'"), "\u{20000}!");
        assert_eq!(text(r#""a\tb\\""#), "a\tb\\");
    }

    #[test]
    fn an_error_says_where_it_is() {
        let error = parse("a +\n  é").expect_err("no expression");
        assert_eq!((error.line, error.column), (2, 3));
        assert_eq!(
            error.to_string(),
            "Unexpected character 'é' in expression at line 2, column 3"
        );
    }
}
