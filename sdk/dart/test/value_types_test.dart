import 'package:kerangka/kerangka.dart';
import 'package:test/test.dart';

const _lengthOfThree = {
  r'$expr': '==',
  'args': [
    {
      r'$expr': 'len',
      'args': [
        {r'$bind': 'currency'},
      ],
    },
    {'literal': 3},
  ],
};

final _model = <String, dynamic>{
  'kir': '0.1',
  'app': 'types',
  'types': <String, dynamic>{
    'Money': <String, dynamic>{
      'fields': <String, dynamic>{
        'amount': <String, dynamic>{'type': 'decimal', 'required': true},
        'currency': <String, dynamic>{'type': 'string', 'required': true, 'default': 'USD'},
      },
      'rules': [
        {'id': 'Money_rule_1', 'message': 'three letters', 'check': _lengthOfThree},
      ],
    },
  },
  'entities': <String, dynamic>{
    'Line': <String, dynamic>{
      'embedded': true,
      'fields': <String, dynamic>{
        'price': <String, dynamic>{'type': 'Money'},
      },
    },
    'Doc': <String, dynamic>{
      'fields': <String, dynamic>{
        'total': <String, dynamic>{'type': 'Money'},
        'parts': <String, dynamic>{
          'type': 'list',
          'element': <String, dynamic>{'type': 'Money'},
        },
        'lines': <String, dynamic>{
          'type': 'list',
          'element': <String, dynamic>{'type': 'ref', 'target': 'Line'},
        },
      },
    },
  },
};

List<String> _found(Map<String, dynamic> record) => [
      for (final error in ReferenceEngine(_model).validate('Doc', record).errors) '${error.code} ${error.field}',
    ];

void main() {
  test('a value of an object type holds what its type says', () {
    final cases = <Map<String, dynamic>, List<String>>{
      {
        'total': <String, dynamic>{'amount': '1.00'},
      }: [],
      {'total': ''}: [],
      {'total': '1.00'}: ['TYPE_MISMATCH total'],
      {
        'total': <String, dynamic>{'amount': '1.00', 'currency': 'TOOLONG'},
      }: ['RULE_FAILED total'],
      {
        'total': <String, dynamic>{'amount': '1.00', 'extra': 1},
      }: ['UNKNOWN_FIELD total.extra'],
      {
        'parts': [
          <String, dynamic>{'currency': 'USD'},
        ],
      }: ['REQUIRED_FIELD parts.0.amount'],
      {
        'lines': [
          <String, dynamic>{
            'price': <String, dynamic>{'amount': 'x'},
          },
        ],
      }: ['INVALID_DECIMAL lines.0.price.amount'],
    };
    for (final MapEntry(key: record, value: expected) in cases.entries) {
      expect(_found(record), expected, reason: '$record');
    }
  });
}
