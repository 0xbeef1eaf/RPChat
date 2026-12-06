import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

/// The package root (packages/companion-protocol), wherever `dart test` runs from.
final Directory pkgRoot = () {
  var d = Directory.current;
  for (var i = 0; i < 4; i++) {
    if (File('${d.path}/schema/frames.json').existsSync()) return d;
    d = d.parent;
  }
  throw StateError('cannot find packages/companion-protocol from ${Directory.current.path}');
}();

dynamic readJson(String rel) => jsonDecode(File('${pkgRoot.path}/$rel').readAsStringSync());

Uint8List unhex(String s) =>
    Uint8List.fromList([for (var i = 0; i < s.length; i += 2) int.parse(s.substring(i, i + 2), radix: 16)]);

String hex(List<int> b) => b.map((x) => x.toRadixString(16).padLeft(2, '0')).join();
