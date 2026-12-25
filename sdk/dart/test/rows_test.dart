import 'package:kerangka/kerangka.dart';
import 'package:test/test.dart';

Map<String, dynamic> _sum(String name) => <String, dynamic>{
      'type': 'call',
      'func': 'sum',
      'args': [
        <String, dynamic>{'type': 'ref', 'name': name},
      ],
    };

Map<String, dynamic> _compare(String op, String name, num than) => <String, dynamic>{
      r'$expr': op,
      'args': [
        <String, dynamic>{r'$bind': name},
        <String, dynamic>{'literal': than},
      ],
    };

Map<String, dynamic> _listOf(String target) => <String, dynamic>{
      'type': 'list',
      'element': <String, dynamic>{'type': 'ref', 'target': target},
    };

final _model = <String, dynamic>{
  'kir': '0.1',
  'app': 'rows',
  'entities': <String, dynamic>{
    'Part': <String, dynamic>{
      'embedded': true,
      'fields': <String, dynamic>{
        'qty': <String, dynamic>{'type': 'int'},
        'unitPrice': <String, dynamic>{'type': 'int'},
      },
    },
    'Line': <String, dynamic>{
      'embedded': true,
      'fields': <String, dynamic>{
        'qty': <String, dynamic>{'type': 'int'},
        'parts': _listOf('Part'),
        'unitPrice': <String, dynamic>{'type': 'int', 'compute': _sum('parts')},
      },
      'rules': [
        <String, dynamic>{'id': 'qty', 'message': 'a quantity', 'field': 'qty', 'check': _compare('>', 'qty', 0)},
      ],
      'invariants': [
        <String, dynamic>{'id': 'few', 'message': 'at most 10', 'assert': _compare('<=', 'qty', 10)},
      ],
    },
    'Order': <String, dynamic>{
      'fields': <String, dynamic>{
        'status': <String, dynamic>{'type': 'string'},
        'lines': _listOf('Line'),
        'total': <String, dynamic>{'type': 'int', 'compute': _sum('lines')},
      },
      'workflow': <String, dynamic>{
        'field': 'status',
        'initial': 'draft',
        'transitions': <String, dynamic>{
          'place': <String, dynamic>{'from': 'draft', 'to': 'placed'},
        },
      },
    },
  },
};

Map<String, dynamic> _order(List<Map<String, dynamic>> lines) => <String, dynamic>{'status': 'draft', 'lines': lines};

void main() {
  final engine = ReferenceEngine(_model);

  test('a row is held to the rules and invariants of its entity', () {
    List<String> found(int qty) => [
          for (final error in engine.validate('Order', _order([<String, dynamic>{'qty': qty}])).errors)
            '${error.code} ${error.field}',
        ];
    expect(found(1), isEmpty);
    expect(found(0), ['RULE_FAILED lines.0.qty']);
    expect(found(11), ['INVARIANT_FAILED lines.0']);
  });

  test('rows are computed before the record reads them', () {
    final line = <String, dynamic>{
      'qty': 2,
      'unitPrice': 99,
      'parts': [
        <String, dynamic>{'qty': 3, 'unitPrice': 4},
      ],
    };
    final computed = engine.compute('Order', _order([line]));
    expect('${(computed['lines'] as List).first['unitPrice']}', '12');
    expect('${computed['total']}', '24');
    expect(line['unitPrice'], 99);
  });

  test('a row invariant holds after a transition', () {
    final done = engine.transition('Order', _order([<String, dynamic>{'qty': 11}]), 'place');
    expect(done.ok, isFalse);
    expect(done.error, 'INVARIANT_FAILED');
  });
}
