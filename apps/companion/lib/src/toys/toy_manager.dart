/// The toys paired with this phone over Bluetooth: scanning, pairing, remembering, connecting and
/// the raw "set this strength" / "stop" commands. Playback, caps and the desktop's rules live in
/// the `toys` ability (`lib/src/abilities/toys.dart`); this only talks to the toys.
///
/// Remembered toys are kept in the app's encrypted documents (`toys`). They connect while
/// [ToyManager.wanted] is true (the user lets the desktop use them) and reconnect after a loss,
/// backing off from 5 s to 60 s. Otherwise the phone leaves them free for other apps, and the
/// Toys screen connects one only to try it.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:math';

import 'package:flutter/foundation.dart';

import '../store/store.dart';
import 'ble.dart';
import 'toy_protocol.dart';

const _doc = 'toys';

/// Why a toy went away, as the `toy-disconnected` event says it.
abstract final class ToyLost {
  static const lost = 'lost';
  static const forgotten = 'forgotten';
  static const bluetoothOff = 'bluetooth-off';
  static const switchedOff = 'switched-off';
}

/// The bounds a toy's own caps are held to (the same as the phone's global ones, but down to 0%).
const toyCapMinMs = 1000;
const toyCapMaxMs = 3600000;

/// A toy the user paired in the app, with its own optional caps (Toys screen). Left out, the
/// phone's global caps apply; set, the stricter of the two does.
class RememberedToy {
  const RememberedToy({required this.id, required this.deviceId, required this.brand, required this.name, this.model, this.maxStrength, this.maxDurationMs});

  /// Ours, random, stable: the desktop shows it as `phone:<id>`.
  final String id;

  /// The platform's Bluetooth id.
  final String deviceId;
  final String brand;
  final String name;
  final String? model;

  /// This toy's strongest output, 0..1, or null for the phone's global cap.
  final double? maxStrength;

  /// This toy's longest run, ms, or null for the phone's global cap.
  final int? maxDurationMs;

  /// The same toy with other caps; a null argument with its `clear` flag set removes that cap.
  RememberedToy withCaps({double? maxStrength, int? maxDurationMs, bool clearStrength = false, bool clearDuration = false}) => RememberedToy(
        id: id,
        deviceId: deviceId,
        brand: brand,
        name: name,
        model: model,
        maxStrength: clearStrength ? null : (maxStrength?.clamp(0.0, 1.0) ?? this.maxStrength),
        maxDurationMs: clearDuration ? null : (maxDurationMs?.clamp(toyCapMinMs, toyCapMaxMs) ?? this.maxDurationMs),
      );

  Map<String, Object?> toJson() => {
        'id': id,
        'deviceId': deviceId,
        'brand': brand,
        'name': name,
        if (model != null) 'model': model,
        if (maxStrength != null) 'maxStrength': maxStrength,
        if (maxDurationMs != null) 'maxDurationMs': maxDurationMs,
      };

  static RememberedToy? fromJson(Object? j) {
    if (j is! Map) return null;
    final id = j['id'];
    final deviceId = j['deviceId'];
    final brand = j['brand'];
    final name = j['name'];
    if (id is! String || deviceId is! String || brand is! String || name is! String) return null;
    // Toys remembered before per-toy caps have none: the phone's global caps apply, as before.
    final s = j['maxStrength'];
    final d = j['maxDurationMs'];
    return RememberedToy(
      id: id,
      deviceId: deviceId,
      brand: brand,
      name: name,
      model: j['model'] as String?,
      maxStrength: s is num && s.isFinite ? s.toDouble().clamp(0.0, 1.0) : null,
      maxDurationMs: d is num && d.isFinite ? d.round().clamp(toyCapMinMs, toyCapMaxMs) : null,
    );
  }
}

class _Link {
  _Link(this.toy, this.protocol, this.channel);

  /// Replaced once pairing learnt the model.
  RememberedToy toy;
  final ToyProtocol protocol;
  final ToyChannel channel;
  int? battery;
  StreamSubscription<bool>? connection;
  StreamSubscription<Uint8List>? replies;
  String _buffer = '';
  final List<(bool Function(String), Completer<String>)> waiting = [];

  void onBytes(Uint8List bytes) {
    _buffer += latin1.decode(bytes, allowInvalid: true);
    while (true) {
      final i = _buffer.indexOf(';');
      if (i < 0) break;
      final reply = _buffer.substring(0, i + 1);
      _buffer = _buffer.substring(i + 1);
      for (final w in [...waiting]) {
        if (w.$1(reply) && !w.$2.isCompleted) {
          waiting.remove(w);
          w.$2.complete(reply);
          break;
        }
      }
    }
    if (_buffer.length > 256) _buffer = '';
  }
}

class ToyManager extends ChangeNotifier {
  ToyManager({required this.ble, required this.docs, Random? random, this.queryTimeout = const Duration(seconds: 2), this.reconnectMin = const Duration(seconds: 5), this.reconnectMax = const Duration(seconds: 60)})
      : _random = random ?? Random.secure();

  final BleTransport ble;
  final DocStore docs;
  final Random _random;
  final Duration queryTimeout;
  final Duration reconnectMin;
  final Duration reconnectMax;

  final List<RememberedToy> _toys = [];
  final Map<String, _Link> _links = {};
  final Map<String, Timer> _retry = {};
  final Map<String, Duration> _backoff = {};
  final Set<String> _connecting = {};
  bool _wanted = false;
  bool _disposed = false;

  /// A toy connected (pairing, reconnecting, or connecting on demand).
  void Function(RememberedToy toy)? onConnected;

  /// A connected toy went away (see [ToyLost]).
  void Function(RememberedToy toy, String reason)? onLost;

  List<RememberedToy> get toys => List.unmodifiable(_toys);
  List<RememberedToy> get connected => [for (final t in _toys) if (_links.containsKey(t.id)) t];
  bool isConnected(String id) => _links.containsKey(id);
  bool isConnecting(String id) => _connecting.contains(id);
  int? battery(String id) => _links[id]?.battery;
  RememberedToy? byId(String id) => _toys.where((t) => t.id == id).firstOrNull;
  List<String> features(RememberedToy t) => protocolFor(t.brand)?.features(t.model) ?? const [];

  Future<void> load() async {
    final j = await docs.read(_doc);
    _toys
      ..clear()
      ..addAll([if (j is List) for (final e in j) ?RememberedToy.fromJson(e)]);
    notifyListeners();
  }

  Future<void> _save() => docs.write(_doc, [for (final t in _toys) t.toJson()]);

  /// Keep the remembered toys connected (true), or let them go (false: stops and disconnects them).
  bool get wanted => _wanted;
  Future<void> setWanted(bool on) async {
    if (_wanted == on) return;
    _wanted = on;
    if (on) {
      await connectAll();
    } else {
      for (final t in [..._retry.keys]) {
        _retry.remove(t)?.cancel();
      }
      await stopAll();
      for (final id in [..._links.keys]) {
        await _drop(id, ToyLost.switchedOff, intentional: true);
      }
    }
    notifyListeners();
  }

  /// Connects every remembered toy that is not connected. Quiet when Bluetooth is not ready.
  Future<void> connectAll() async {
    if (_toys.isEmpty) return;
    if (await ble.state() != BleState.ready) return;
    await Future.wait([for (final t in _toys) if (!_links.containsKey(t.id)) connect(t.id).then((_) {}, onError: (Object _) => _scheduleRetry(t.id))]);
  }

  // ---- scanning and pairing ----

  /// Toys of a known brand around the phone, each once, until [stopScan].
  Stream<ToyAdvert> scan() {
    final seen = <String>{};
    final known = {for (final t in _toys) t.deviceId};
    return ble.scan().where((a) => !known.contains(a.deviceId) && toyProtocols.any((p) => p.matches(a)) && seen.add(a.deviceId));
  }

  Future<void> stopScan() => ble.stopScan();

  String _newId() {
    while (true) {
      final id = List.generate(6, (_) => _random.nextInt(16).toRadixString(16)).join();
      if (_toys.every((t) => t.id != id)) return id;
    }
  }

  /// Connects a scanned toy, asks what it is, and remembers it.
  Future<RememberedToy> pair(ToyAdvert advert) async {
    final protocol = toyProtocols.firstWhere((p) => p.matches(advert), orElse: () => throw StateError('not a toy this app knows'));
    await ble.stopScan();
    final services = await ble.connect(advert.deviceId);
    final channel = protocol.channel(services);
    if (channel == null) {
      await ble.disconnect(advert.deviceId);
      throw StateError("this ${protocol.brand} toy doesn't offer the expected Bluetooth service");
    }
    final draft = RememberedToy(id: _newId(), deviceId: advert.deviceId, brand: protocol.brand, name: protocol.modelName(null, advert.name));
    final link = _Link(draft, protocol, channel);
    await _listen(link);
    String? model;
    final q = protocol.identifyQuery;
    if (q != null) {
      final reply = await _ask(link, q, (r) => protocol.parseModel(r) != null);
      model = reply == null ? null : protocol.parseModel(reply);
    }
    final toy = RememberedToy(id: draft.id, deviceId: advert.deviceId, brand: protocol.brand, name: protocol.modelName(model, advert.name), model: model);
    link.toy = toy;
    _toys.add(toy);
    await _save();
    _links[toy.id] = link;
    _watch(link);
    await _readBattery(link);
    notifyListeners();
    onConnected?.call(toy);
    return toy;
  }

  /// Sets or clears a remembered toy's own caps and saves them. Returns the toy as it was before,
  /// or null if there is no such toy. Stopping what plays is the caller's business.
  Future<RememberedToy?> setCaps(String id, {double? maxStrength, int? maxDurationMs, bool clearStrength = false, bool clearDuration = false}) async {
    final i = _toys.indexWhere((t) => t.id == id);
    if (i < 0) return null;
    final before = _toys[i];
    final after = before.withCaps(maxStrength: maxStrength, maxDurationMs: maxDurationMs, clearStrength: clearStrength, clearDuration: clearDuration);
    _toys[i] = after;
    _links[id]?.toy = after;
    await _save();
    notifyListeners();
    return before;
  }

  /// Forgets a toy: stops it, disconnects it and removes it from the list.
  Future<void> forget(String id) async {
    _retry.remove(id)?.cancel();
    if (_links.containsKey(id)) {
      await _send(id, (p) => p.stop());
      await _drop(id, ToyLost.forgotten, intentional: true);
    }
    _toys.removeWhere((t) => t.id == id);
    await _save();
    notifyListeners();
  }

  /// Forgets every toy (unpairing the desktop does not; this is the user's "Forget all").
  Future<void> forgetAll() async {
    for (final t in [..._toys]) {
      await forget(t.id);
    }
  }

  // ---- connecting ----

  /// Connects one remembered toy (the Toys screen, or [connectAll]).
  Future<void> connect(String id) async {
    final toy = byId(id);
    if (toy == null || _links.containsKey(id) || !_connecting.add(id)) return;
    notifyListeners();
    try {
      final protocol = protocolFor(toy.brand);
      if (protocol == null) throw StateError('unknown brand ${toy.brand}');
      final services = await ble.connect(toy.deviceId);
      final channel = protocol.channel(services);
      if (channel == null) {
        await ble.disconnect(toy.deviceId);
        throw StateError('the toy no longer offers its Bluetooth service');
      }
      final link = _Link(toy, protocol, channel);
      await _listen(link);
      if (_disposed || byId(id) == null) {
        await ble.disconnect(toy.deviceId);
        return;
      }
      _links[id] = link;
      _backoff.remove(id);
      _watch(link);
      // A fresh connection starts still, whatever the toy did before.
      await _send(id, (p) => p.stop());
      await _readBattery(link);
      notifyListeners();
      onConnected?.call(toy);
    } finally {
      _connecting.remove(id);
      notifyListeners();
    }
  }

  Future<void> _listen(_Link link) async {
    try {
      final s = await ble.replies(link.toy.deviceId, link.channel);
      link.replies = s.listen(link.onBytes, onError: (Object _) {});
    } on Object {
      // No replies: commands still work, only battery and model are unknown.
    }
  }

  void _watch(_Link link) {
    link.connection = ble.connection(link.toy.deviceId).listen((up) {
      if (!up) unawaited(_drop(link.toy.id, ToyLost.lost, intentional: false));
    }, onError: (Object _) {});
  }

  Future<void> _drop(String id, String reason, {required bool intentional}) async {
    final link = _links.remove(id);
    if (link == null) return;
    await link.connection?.cancel();
    await link.replies?.cancel();
    for (final w in link.waiting) {
      if (!w.$2.isCompleted) w.$2.completeError(StateError('disconnected'));
    }
    if (intentional) await ble.disconnect(link.toy.deviceId);
    notifyListeners();
    onLost?.call(link.toy, reason);
    if (!intentional) _scheduleRetry(id);
  }

  void _scheduleRetry(String id) {
    if (!_wanted || _disposed || _retry.containsKey(id) || byId(id) == null) return;
    final delay = _backoff[id] ?? reconnectMin;
    final next = delay * 2;
    _backoff[id] = next > reconnectMax ? reconnectMax : next;
    _retry[id] = Timer(delay, () {
      _retry.remove(id);
      if (!_wanted || _links.containsKey(id)) return;
      unawaited(connect(id).catchError((Object _) => _scheduleRetry(id)));
    });
  }

  // ---- commands ----

  Future<String?> _ask(_Link link, Uint8List query, bool Function(String) accept) async {
    final c = Completer<String>();
    final entry = (accept, c);
    link.waiting.add(entry);
    try {
      await ble.write(link.toy.deviceId, link.channel, query);
      return await c.future.timeout(queryTimeout);
    } on Object {
      return null;
    } finally {
      link.waiting.remove(entry);
    }
  }

  Future<void> _readBattery(_Link link) async {
    final q = link.protocol.batteryQuery;
    if (q == null) return;
    final reply = await _ask(link, q, (r) => link.protocol.parseBattery(r) != null);
    if (reply != null) link.battery = link.protocol.parseBattery(reply);
  }

  /// Asks every connected toy for its battery again (the Toys screen).
  Future<void> refreshBattery() async {
    for (final l in [..._links.values]) {
      await _readBattery(l);
    }
    notifyListeners();
  }

  Future<bool> _send(String id, List<Uint8List> Function(ToyProtocol p) commands) async {
    final link = _links[id];
    if (link == null) return false;
    try {
      for (final c in commands(link.protocol)) {
        await ble.write(link.toy.deviceId, link.channel, c);
      }
      return true;
    } on Object {
      return false;
    }
  }

  /// Sets every vibrator of a toy to [strength] (0..1, already capped by the caller). False if the
  /// toy is not connected or the write failed.
  Future<bool> setStrength(String id, double strength) => _send(id, (p) => strength <= 0 ? p.stop() : p.vibrate(strength));

  Future<bool> stop(String id) => _send(id, (p) => p.stop());

  /// Stops every connected toy. Never throws.
  Future<void> stopAll() async {
    await Future.wait([for (final id in [..._links.keys]) stop(id)]);
  }

  @override
  void dispose() {
    _disposed = true;
    for (final t in _retry.values) {
      t.cancel();
    }
    for (final l in _links.values) {
      unawaited(l.connection?.cancel());
      unawaited(l.replies?.cancel());
    }
    super.dispose();
  }
}
