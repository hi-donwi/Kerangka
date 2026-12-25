import 'decimal.dart';
import 'eval.dart';

/// The values of the object types of a model (ADR-0066).
///
/// A value of one is an object with no key besides the fields of its type, each held to what its
/// field says, and the whole to the rules of the type. It is found wherever a field holds it:
/// itself, as an entry of a list, or in a row of an embedded entity. A row is held to the rules of
/// its entity on the way.

const _maxDepth = 16;
const _largestWhole = 9007199254740991;
const _texts = {'string', 'text', 'email', 'url'};

final _email = RegExp(r'^[^\s@]+@[^\s@]+\.[^\s@]+$');
final _uuid = RegExp(r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', caseSensitive: false);
final _date = RegExp(r'^(\d{4})-(\d{2})-(\d{2})$');
final _moment = RegExp(r'^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d{1,9})?Z$');

/// A refusal: the path of the field, the code, the message.
typedef Refused = ({String field, String code, String message});

bool _blank(Object? value) => value == null || value == '';

class ValueTypes {
  final Map<String, dynamic> document;
  final Map<String, dynamic> entities;

  const ValueTypes(this.document, this.entities);

  /// The object type of a name. An entity of the same name comes first.
  Map? of(Object? name) {
    if (name is! String || entities.containsKey(name)) return null;
    final types = document['types'];
    final declared = types is Map ? types[name] : null;
    return declared is Map && declared['fields'] is Map ? declared : null;
  }

  /// The type or entity a compiled field holds.
  String? named(Object? field) {
    if (field is! Map) return null;
    final name = field['type'] == 'ref' ? field['target'] : field['type'];
    return name is String ? name : null;
  }

  Map? _embedded(String? name) {
    final entity = entities[name];
    return entity is Map && entity['embedded'] == true ? entity : null;
  }

  /// What is wrong with the values of object types that a field of a record holds.
  List<Refused> find(Object? field, Object? value, String path, [int depth = 0]) {
    if (depth > _maxDepth || _blank(value) || field is! Map) return const [];
    if (field['type'] == 'list') {
      if (value is! List) return const [];
      return [
        for (var i = 0; i < value.length; i++) ...find(field['element'], value[i], '$path.$i', depth + 1),
      ];
    }
    final name = named(field);
    final type = of(name);
    if (type != null) return _typed(name!, type, value, path, depth);
    final entity = _embedded(name);
    if (entity == null || value is! Map) return const [];
    final broken = [
      for (final inner in ((entity['fields'] as Map?) ?? const {}).entries)
        ...find(inner.value, value[inner.key], '$path.${inner.key}', depth + 1),
    ];
    // As for a value of a type: a rule is only asked about a row whose fields hold.
    return broken.isNotEmpty ? broken : _heldRow(entity, value, path);
  }

  /// What the rules and invariants of an embedded entity say of a row of it. One that reads a
  /// computed field that this engine has no value for cannot be evaluated.
  List<Refused> _heldRow(Map entity, Map value, String path) {
    final record = Map<String, dynamic>.from(value);
    final fields = (entity['fields'] as Map?) ?? const {};
    final empty = <String>{
      for (final field in fields.entries)
        if (field.value is Map && (field.value as Map)['compute'] != null && record[field.key] == null)
          field.key as String,
    };
    return [
      ..._unheld(entity['rules'], 'check', 'RULE', record, path, empty),
      ..._unheld(entity['invariants'], 'assert', 'INVARIANT', record, path, empty),
    ];
  }

  static bool _reads(Object? node, Set<String> names) {
    if (node is List) return node.any((inner) => _reads(inner, names));
    if (node is! Map) return false;
    final path = node[r'$bind'];
    if (path is String) {
      return names.contains((path.startsWith('record.') ? path.substring(7) : path).split('.').first);
    }
    return _reads(node['args'], names);
  }

  List<Refused> _typed(String name, Map type, Object? value, String path, int depth) {
    if (value is! Map) {
      return [(field: path, code: 'TYPE_MISMATCH', message: "Field '$path' must be an object")];
    }
    final fields = type['fields'] as Map;
    if (fields.values.any((field) => field is! Map)) {
      return [(field: path, code: 'TYPE_UNSUPPORTED', message: 'The type $name is not compiled; compile the model again')];
    }
    final keys = [for (final key in value.keys) key as String]..sort();
    final found = <Refused>[
      for (final key in keys)
        if (!fields.containsKey(key))
          (field: '$path.$key', code: 'UNKNOWN_FIELD', message: "Field '$path.$key' is not a field of $name"),
      for (final field in fields.entries)
        ..._field(field.value as Map, value[field.key], '$path.${field.key}', depth + 1),
    ];
    // A rule is only asked about a value whose fields hold, so that it cannot fail for them.
    if (found.isNotEmpty) return found;
    final record = Map<String, dynamic>.from(value);
    return [
      ..._unheld(type['rules'], 'check', 'RULE', record, path),
      ..._unheld(type['invariants'], 'assert', 'INVARIANT', record, path),
    ];
  }

  /// The rules of a type that a value does not hold to, and those that cannot be evaluated here,
  /// which are refused rather than skipped.
  List<Refused> _unheld(
    Object? declared,
    String check,
    String code,
    Map<String, dynamic> record,
    String path, [
    Set<String> empty = const {},
  ]) {
    final broken = <Refused>[];
    for (final entry in declared is List ? declared : const []) {
      final rule = entry is Map ? entry : const {};
      final node = rule[check];
      final field = rule['field'] == null ? path : '$path.${rule['field']}';
      final versioned = rule['versions'] != null || rule['when'] != null;
      final unknown = versioned || node is! Map && node is! List || _reads(node, empty);
      final outcome = unknown ? null : evalNode(node, record, null);
      if (outcome == null || !outcome.supported) {
        broken.add((
          field: field,
          code: '${code}_UNSUPPORTED',
          message: "${code.toLowerCase()} '${rule['id']}' needs something this engine cannot evaluate yet; "
              'run it through the reference engine',
        ));
      } else if (!truthy(outcome.value)) {
        broken.add((
          field: field,
          code: '${code}_FAILED',
          message: (rule['message'] as String?) ?? "${code.toLowerCase()} '${rule['id']}' does not hold",
        ));
      }
    }
    return broken;
  }

  List<Refused> _field(Map field, Object? value, String path, int depth) {
    if (_blank(value)) {
      return field['required'] == true
          ? [(field: path, code: 'REQUIRED_FIELD', message: "Field '$path' is required")]
          : const [];
    }
    final kind = field['type'];
    final problem = _mismatch(field, value!);
    if (problem != null) {
      return [(field: path, code: problem.$1, message: "Field '$path' must be ${problem.$2}")];
    }

    final found = <Refused>[];
    final int? size = value is String && _texts.contains(kind)
        ? value.runes.length
        : (value is List && kind == 'list' ? value.length : null);
    for (final (key, sign, word, code) in const [
      ('min', '>=', 'least', 'MIN_CONSTRAINT'),
      ('max', '<=', 'most', 'MAX_CONSTRAINT'),
    ]) {
      final bound = field[key];
      final limit = bound is String ? Decimal.of(num.tryParse(bound)) : Decimal.of(bound);
      final measured = Decimal.of(size ?? value);
      if (limit == null || measured == null) continue;
      final order = measured.compareTo(limit);
      if (key == 'min' ? order >= 0 : order <= 0) continue;
      final unit = kind == 'list' ? 'item' : 'character';
      found.add((
        field: path,
        code: code,
        message: size == null
            ? "Field '$path' must be $sign $bound"
            : "Field '$path' must have at $word $bound $unit${bound == 1 ? '' : 's'}",
      ));
    }
    final values = field['values'];
    if (kind == 'enum' && values is List && values.isNotEmpty && !values.contains(value)) {
      found.add((
        field: path,
        code: 'INVALID_ENUM_VALUE',
        message: "Field '$path' must be one of: ${values.join(', ')}",
      ));
    }

    if (value is List && kind == 'list') {
      final element = field['element'];
      if (element is Map) {
        for (var i = 0; i < value.length; i++) {
          if (!_blank(value[i])) found.addAll(_field(element, value[i], '$path.$i', depth + 1));
        }
      }
    } else if (depth <= _maxDepth && value is Map) {
      final name = named(field);
      final type = of(name);
      final entity = _embedded(name);
      if (type != null) {
        found.addAll(_typed(name!, type, value, path, depth));
      } else if (entity != null) {
        final before = found.length;
        for (final inner in ((entity['fields'] as Map?) ?? const {}).entries) {
          found.addAll(_field(inner.value as Map, value[inner.key], '$path.${inner.key}', depth + 1));
        }
        if (found.length == before) found.addAll(_heldRow(entity, value, path));
      }
    }
    return found;
  }

  (String, String)? _mismatch(Map field, Object value) {
    (String, String)? typed(bool holds, String expected) => holds ? null : ('TYPE_MISMATCH', expected);
    (String, String)? formatted(bool Function(String) holds, String expected) {
      if (value is! String) return ('TYPE_MISMATCH', 'text');
      return holds(value) ? null : ('INVALID_FORMAT', expected);
    }

    final number = value is num && value.isFinite;
    switch (field['type']) {
      case 'string' || 'text':
        return typed(value is String, 'text');
      case 'email':
        return formatted(_email.hasMatch, 'an email address, such as "name@example.com"');
      case 'url':
        return formatted(_isWebUrl, 'a web address starting with http:// or https://, such as "https://example.com"');
      case 'uuid':
        return formatted(_uuid.hasMatch, 'a UUID, such as "123e4567-e89b-12d3-a456-426614174000"');
      case 'decimal':
        return Decimal.of(value) != null ? null : ('INVALID_DECIMAL', 'a decimal number, such as "12.50"');
      case 'int' || 'integer':
        return typed(
          value is num && value.isFinite && value == value.truncate() && value.abs() <= _largestWhole,
          'a whole number between -9007199254740991 and 9007199254740991',
        );
      case 'float' || 'number' || 'double':
        return typed(number, 'a number');
      case 'bool' || 'boolean':
        return typed(value is bool, 'true or false');
      case 'date':
        return typed(_isDay(_date, value), 'a date written YYYY-MM-DD, such as "2026-12-06"');
      case 'datetime' || 'instant':
        return typed(
          _isDay(_moment, value),
          'a UTC datetime written YYYY-MM-DDTHH:MM:SSZ, such as "2026-12-06T04:50:10.000Z"',
        );
      case 'list':
        return typed(value is List, 'a list');
      case 'ref':
        final name = named(field);
        if (_embedded(name) != null) return typed(value is Map, 'an object');
        return typed(value is String || number, 'the key of a ${name ?? 'referenced'} record');
    }
    final name = named(field);
    if (_embedded(name) != null || of(name) != null) return typed(value is Map, 'an object');
    return null;
  }

  static bool _isDay(RegExp shape, Object value) {
    final match = value is String ? shape.firstMatch(value) : null;
    if (match == null) return false;
    final year = int.parse(match[1]!), month = int.parse(match[2]!), day = int.parse(match[3]!);
    final held = DateTime.utc(year, month, day);
    return held.month == month && held.day == day;
  }

  static bool _isWebUrl(String text) {
    if (text.contains(RegExp(r'\s'))) return false;
    final url = Uri.tryParse(text);
    return url != null && (url.scheme == 'http' || url.scheme == 'https') && url.host.isNotEmpty;
  }
}
