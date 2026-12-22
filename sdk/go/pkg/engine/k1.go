package engine

import (
	"errors"
	"strconv"
	"strings"
	"unicode/utf16"
)

// parseK1 reads the source text of a K1 expression into the nodes a compiled model has: `literal`,
// `$bind` and `$expr` (spec/semantics/expressions.md). It follows packages/k1/src/parser.ts, because
// whether a cell is an expression or text is decided by whether it parses (spec/semantics/cells.md).
func parseK1(source string) (map[string]any, error) {
	tokens, err := tokenizeK1(source)
	if err != nil {
		return nil, err
	}
	p := &k1Parser{tokens: tokens}
	node, err := p.binary(0)
	if err != nil {
		return nil, err
	}
	if p.peek().kind != k1End {
		return nil, errK1Syntax
	}
	return node, nil
}

var errK1Syntax = errors.New("not a K1 expression")

const (
	maxK1Depth = 64
	maxK1Nodes = 100
)

type k1Kind int

const (
	k1End k1Kind = iota
	k1Name
	k1Text
	k1Number
	k1Symbol
)

type k1Token struct {
	kind k1Kind
	text string
}

func isK1Digit(c byte) bool { return c >= '0' && c <= '9' }

func isK1Letter(c byte) bool {
	return c == '_' || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
}

func tokenizeK1(source string) ([]k1Token, error) {
	var tokens []k1Token
	for i := 0; i < len(source); {
		start := i
		switch c := source[i]; {
		case strings.IndexByte(" \t\r\n", c) >= 0:
			i++
			continue
		case isK1Digit(c):
			for i < len(source) && isK1Digit(source[i]) {
				i++
			}
			if i+1 < len(source) && source[i] == '.' && isK1Digit(source[i+1]) {
				for i++; i < len(source) && isK1Digit(source[i]); i++ {
				}
			}
			tokens = append(tokens, k1Token{k1Number, source[start:i]})
		case isK1Letter(c):
			for i < len(source) && (isK1Letter(source[i]) || isK1Digit(source[i])) {
				i++
			}
			tokens = append(tokens, k1Token{k1Name, source[start:i]})
		case c == '"' || c == '\'':
			text, length, err := unquoteK1(source[i:])
			if err != nil {
				return nil, err
			}
			i += length
			tokens = append(tokens, k1Token{k1Text, text})
		default:
			length := 1
			if i+1 < len(source) {
				switch source[i : i+2] {
				case "||", "&&", "==", "!=", "<=", ">=":
					length = 2
				}
			}
			if length == 1 && strings.IndexByte("+-*/%!<>()[],.", c) < 0 {
				return nil, errK1Syntax
			}
			i += length
			tokens = append(tokens, k1Token{k1Symbol, source[start:i]})
		}
	}
	return append(tokens, k1Token{}), nil
}

var k1Escapes = map[byte]string{'b': "\b", 't': "\t", 'n': "\n", 'f': "\f", 'r': "\r"}

// unquoteK1 reads the text literal that source begins with, and how long it is with its quotes.
func unquoteK1(source string) (string, int, error) {
	var text strings.Builder
	for i := 1; i < len(source); i++ {
		switch c := source[i]; c {
		case source[0]:
			return text.String(), i + 1, nil
		case '\n', '\r':
			return "", 0, errK1Syntax
		case '\\':
			i++
			if i == len(source) {
				return "", 0, errK1Syntax
			}
			if escaped, ok := k1Escapes[source[i]]; ok {
				text.WriteString(escaped)
			} else if source[i] != 'u' {
				text.WriteByte(source[i])
			} else {
				code, ok := hexRune(source, i+1)
				if !ok {
					return "", 0, errK1Syntax
				}
				i += 4
				// A character outside the basic plane is written as two escapes.
				if utf16.IsSurrogate(code) && strings.HasPrefix(source[i+1:], `\u`) {
					if low, ok := hexRune(source, i+3); ok && utf16.IsSurrogate(low) {
						code = utf16.DecodeRune(code, low)
						i += 6
					}
				}
				text.WriteRune(code)
			}
		default:
			text.WriteByte(c)
		}
	}
	return "", 0, errK1Syntax
}

func hexRune(source string, at int) (rune, bool) {
	if at+4 > len(source) {
		return 0, false
	}
	code, err := strconv.ParseUint(source[at:at+4], 16, 16)
	return rune(code), err == nil
}

// k1Operators are the binary operators, from the one that binds the least to the one that binds
// the most.
var k1Operators = [][]string{{"||"}, {"&&"}, {"==", "!="}, {"<", "<=", ">", ">="}, {"+", "-"}, {"*", "/", "%"}}

type k1Parser struct {
	tokens       []k1Token
	pos          int
	depth, nodes int
}

func (p *k1Parser) peek() k1Token { return p.tokens[p.pos] }

// take moves past the next token when it is one of the symbols, and returns which one it was.
func (p *k1Parser) take(symbols ...string) string {
	if next := p.peek(); next.kind == k1Symbol {
		for _, symbol := range symbols {
			if next.text == symbol {
				p.pos++
				return symbol
			}
		}
	}
	return ""
}

func (p *k1Parser) node(name string, value any, args ...any) (map[string]any, error) {
	if p.nodes++; p.nodes > maxK1Nodes {
		return nil, errK1Syntax
	}
	if name == "$expr" {
		return map[string]any{name: value, "args": args}, nil
	}
	return map[string]any{name: value}, nil
}

func (p *k1Parser) binary(level int) (map[string]any, error) {
	if p.depth++; p.depth > maxK1Depth {
		return nil, errK1Syntax
	}
	defer func() { p.depth-- }()

	if level == len(k1Operators) {
		return p.unary()
	}
	left, err := p.binary(level + 1)
	for err == nil {
		operator := p.take(k1Operators[level]...)
		if operator == "" {
			break
		}
		var right map[string]any
		if right, err = p.binary(level + 1); err == nil {
			left, err = p.node("$expr", operator, left, right)
		}
	}
	return left, err
}

func (p *k1Parser) unary() (map[string]any, error) {
	operator := p.take("!", "-")
	if operator == "" {
		return p.primary()
	}
	operand, err := p.binary(len(k1Operators))
	if err != nil {
		return nil, err
	}
	return p.node("$expr", operator, operand)
}

func (p *k1Parser) primary() (map[string]any, error) {
	if p.take("(") != "" {
		inner, err := p.binary(0)
		if err == nil && p.take(")") == "" {
			err = errK1Syntax
		}
		return inner, err
	}
	token := p.peek()
	if token.kind == k1End || token.kind == k1Symbol {
		return nil, errK1Syntax
	}
	p.pos++
	switch token.kind {
	case k1Text:
		return p.node("literal", token.text)
	case k1Number:
		number, err := strconv.ParseFloat(token.text, 64)
		if err != nil {
			return nil, errK1Syntax
		}
		return p.node("literal", number)
	}
	switch token.text {
	case "null":
		return p.node("literal", nil)
	case "true", "false":
		return p.node("literal", token.text == "true")
	}
	if p.take("(") != "" {
		return p.call(token.text)
	}
	return p.path(token.text)
}

func (p *k1Parser) call(name string) (map[string]any, error) {
	args := []any{}
	if p.take(")") != "" {
		return p.node("$expr", name, args...)
	}
	for {
		arg, err := p.binary(0)
		if err != nil {
			return nil, err
		}
		args = append(args, arg)
		if p.take(")") != "" {
			return p.node("$expr", name, args...)
		}
		if p.take(",") == "" {
			return nil, errK1Syntax
		}
	}
}

func (p *k1Parser) path(root string) (map[string]any, error) {
	path := root
	for {
		symbol := p.take(".", "[")
		if symbol == "" {
			return p.node("$bind", path)
		}
		token := p.peek()
		p.pos = min(p.pos+1, len(p.tokens)-1)
		switch {
		case symbol == "." && token.kind == k1Name && token.text != "null" && token.text != "true" && token.text != "false":
			path += "." + token.text
		case symbol == "[" && token.kind == k1Number && !strings.Contains(token.text, ".") && p.take("]") != "":
			path += "[" + token.text + "]"
		case symbol == "[" && token.kind == k1Text && p.take("]") != "":
			path += "['" + token.text + "']"
		default:
			return nil, errK1Syntax
		}
	}
}
