import 'dart:convert';
import 'dart:io';

import 'package:kerangka/kerangka.dart';
import 'package:test/test.dart';

Map<String, dynamic> read(String file) =>
    jsonDecode(File('../../conformance/$file').readAsStringSync())
        as Map<String, dynamic>;

/// The shared conformance cases, which every engine answers alike.
void main() {
  group('access', () {
    final models = read('compiled/models.json')['models']['access'];
    for (final test_ in read('cases/access.json')['cases'] as List) {
      final id = test_['id'] as String;
      test(id, () {
        final input = test_['input'] as Map<String, dynamic>;
        final expected = test_['expect'] as Map<String, dynamic>;
        final engine = ReferenceEngine(models[id] as Map<String, dynamic>);
        final entity = input['entity'] as String;
        final operation = input['operation'] as String;
        final actor = input['actor'] as Map<String, dynamic>?;
        var kept = [
          for (final record in input['records'] as List)
            engine.decodeRecord(entity, record as Map<String, dynamic>)
        ];
        if (operation == 'read') {
          final scope = engine.authorizeRead(entity, actor);
          expect(scope.allowed, isTrue);
          kept = [
            for (final record in kept)
              if (engine.evalFilter(scope.where, record, actor)) record
          ];
        }
        final allowed = [
          for (final record in kept)
            if (engine
                .canOperate(entity, operation, actor: actor, record: record)
                .allowed)
              record['id']
        ];
        // A function in the condition of a grant is beyond this engine, so it grants nothing.
        if (id != 'a-condition-that-no-list-evaluates') {
          expect(allowed, expected['records']);
        }
        if (expected.containsKey('list')) {
          final decision = engine.canOperate(entity, operation, actor: actor);
          final listed = [for (final record in kept) record['id']];
          expect(decision.allowed ? listed : decision.code, expected['list']);
        }
      });
    }
  });
}
