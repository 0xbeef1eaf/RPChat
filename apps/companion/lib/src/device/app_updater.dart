/// In-app self-updater for the Android companion (`UpdateChannel.kt`).
///
/// Reacts to server-managed `updates:apply` / `updates:status` events and also supports manual
/// checks against GitHub Releases (`0xbeef1eaf/RPChat`). Downloads `companion-<version>.apk`,
/// verifies its SHA-256 against `companion-<version>.apk.sha256`, and hands it to Android's
/// `PackageInstaller` (silent install when Device Owner, system confirmation sheet otherwise).
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data' show BytesBuilder;

import 'package:cryptography/cryptography.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:path_provider/path_provider.dart';

const updateRepoOwner = '0xbeef1eaf';
const updateRepoName = 'RPChat';

enum AppUpdateState {
  unsupported,
  idle,
  checking,
  upToDate,
  available,
  downloading,
  verifying,
  installing,
  needsPermission,
  error,
}

class AppUpdateCapabilities {
  const AppUpdateCapabilities({
    required this.supported,
    required this.canRequestInstalls,
    required this.isDeviceOwner,
  });

  static const unsupported = AppUpdateCapabilities(
    supported: false,
    canRequestInstalls: false,
    isDeviceOwner: false,
  );

  final bool supported;
  final bool canRequestInstalls;
  final bool isDeviceOwner;
}

class AppInstallResult {
  const AppInstallResult({required this.status, this.silent = false});

  /// `started` or `needs_permission`.
  final String status;
  final bool silent;
}

class AppUpdateStatus {
  const AppUpdateStatus({
    required this.state,
    required this.currentVersion,
    this.latestVersion,
    this.apkUrl,
    this.apkSha256Url,
    this.releaseUrl,
    this.releaseNotes,
    this.progress,
    this.error,
    this.capabilities = AppUpdateCapabilities.unsupported,
  });

  final AppUpdateState state;
  final String currentVersion;
  final String? latestVersion;
  final String? apkUrl;
  final String? apkSha256Url;
  final String? releaseUrl;
  final String? releaseNotes;
  final double? progress;
  final String? error;
  final AppUpdateCapabilities capabilities;

  AppUpdateStatus copyWith({
    AppUpdateState? state,
    String? currentVersion,
    String? latestVersion,
    String? apkUrl,
    String? apkSha256Url,
    String? releaseUrl,
    String? releaseNotes,
    double? progress,
    bool clearProgress = false,
    String? error,
    bool clearError = false,
    AppUpdateCapabilities? capabilities,
  }) =>
      AppUpdateStatus(
        state: state ?? this.state,
        currentVersion: currentVersion ?? this.currentVersion,
        latestVersion: latestVersion ?? this.latestVersion,
        apkUrl: apkUrl ?? this.apkUrl,
        apkSha256Url: apkSha256Url ?? this.apkSha256Url,
        releaseUrl: releaseUrl ?? this.releaseUrl,
        releaseNotes: releaseNotes ?? this.releaseNotes,
        progress: clearProgress ? null : (progress ?? this.progress),
        error: clearError ? null : (error ?? this.error),
        capabilities: capabilities ?? this.capabilities,
      );
}

abstract interface class AppUpdatePlatform {
  Future<AppUpdateCapabilities> capabilities();
  Future<bool> openInstallSettings();
  Future<AppInstallResult> installApk(String filePath);
}

class NoAppUpdatePlatform implements AppUpdatePlatform {
  const NoAppUpdatePlatform();

  @override
  Future<AppUpdateCapabilities> capabilities() async => AppUpdateCapabilities.unsupported;

  @override
  Future<bool> openInstallSettings() async => false;

  @override
  Future<AppInstallResult> installApk(String filePath) async =>
      const AppInstallResult(status: 'unsupported');
}

class PlatformAppUpdatePlatform implements AppUpdatePlatform {
  const PlatformAppUpdatePlatform();

  static const _channel = MethodChannel('app.rpchat.companion/updater');

  @override
  Future<AppUpdateCapabilities> capabilities() async {
    if (!Platform.isAndroid) return AppUpdateCapabilities.unsupported;
    try {
      final map = await _channel.invokeMapMethod<String, Object?>('capabilities') ?? const {};
      return AppUpdateCapabilities(
        supported: map['supported'] == true,
        canRequestInstalls: map['canRequestInstalls'] == true,
        isDeviceOwner: map['isDeviceOwner'] == true,
      );
    } on PlatformException {
      return AppUpdateCapabilities.unsupported;
    } on MissingPluginException {
      return AppUpdateCapabilities.unsupported;
    }
  }

  @override
  Future<bool> openInstallSettings() async {
    if (!Platform.isAndroid) return false;
    try {
      return await _channel.invokeMethod<bool>('openInstallSettings') == true;
    } on PlatformException {
      return false;
    } on MissingPluginException {
      return false;
    }
  }

  @override
  Future<AppInstallResult> installApk(String filePath) async {
    if (!Platform.isAndroid) return const AppInstallResult(status: 'unsupported');
    final map = await _channel.invokeMapMethod<String, Object?>('installApk', {'path': filePath}) ?? const {};
    return AppInstallResult(
      status: (map['status'] as String?) ?? 'failed',
      silent: map['silent'] == true,
    );
  }
}

/// Compare semver-ish strings (`v0.1.24`, `0.1.25+42`). Returns -1, 0, or 1.
int compareAppVersions(String a, String b) {
  List<int> parse(String v) {
    final clean = v.trim().replaceFirst(RegExp(r'^v', caseSensitive: false), '').split(RegExp(r'[-+]')).first;
    return clean.split('.').map((p) => int.tryParse(p) ?? 0).toList();
  }

  final pa = parse(a);
  final pb = parse(b);
  final len = [pa.length, pb.length, 3].reduce((x, y) => x > y ? x : y);
  for (var i = 0; i < len; i++) {
    final da = i < pa.length ? pa[i] : 0;
    final db = i < pb.length ? pb[i] : 0;
    if (da < db) return -1;
    if (da > db) return 1;
  }
  return 0;
}

/// Extract a 64-hex SHA-256 digest from a `.sha256` file.
String? parseSha256File(String text) {
  final m = RegExp(r'\b([a-f0-9]{64})\b', caseSensitive: false).firstMatch(text.trim());
  return m?.group(1)?.toLowerCase();
}

String _hex(List<int> bytes) {
  final sb = StringBuffer();
  for (final b in bytes) {
    sb.write(b.toRadixString(16).padLeft(2, '0'));
  }
  return sb.toString();
}

typedef DownloadBytesFn = Future<Uint8List> Function(Uri uri, void Function(double progress)? onProgress);

class AppUpdater extends ChangeNotifier {
  AppUpdater({
    required this.platform,
    DownloadBytesFn? downloadBytes,
    Future<Directory> Function()? tempDir,
  })  : _downloadBytes = downloadBytes ?? _defaultDownloadBytes,
        _tempDir = tempDir ?? getTemporaryDirectory;

  final AppUpdatePlatform platform;
  final DownloadBytesFn _downloadBytes;
  final Future<Directory> Function() _tempDir;

  AppUpdateStatus _status = const AppUpdateStatus(
    state: AppUpdateState.idle,
    currentVersion: '0.0.0',
  );
  AppUpdateStatus get status => _status;

  bool _busy = false;
  String? _downloadedPath;
  String? _downloadedVersion;

  void setCurrentVersion(String version) {
    if (version.isEmpty || version == _status.currentVersion) return;
    _status = _status.copyWith(currentVersion: version);
    notifyListeners();
  }

  Future<void> refreshCapabilities() async {
    final caps = await platform.capabilities();
    _status = _status.copyWith(
      capabilities: caps,
      state: !caps.supported
          ? AppUpdateState.unsupported
          : (_status.state == AppUpdateState.needsPermission && (caps.canRequestInstalls || caps.isDeviceOwner))
              ? AppUpdateState.available
              : _status.state,
    );
    notifyListeners();
  }

  /// Called when the server pushes `updates:status` (informational; does not install yet).
  void onServerStatus(Map<String, Object?> payload) {
    final latest = payload['latestVersion'] as String?;
    final releaseUrl = payload['releaseUrl'] as String?;
    final releaseNotes = payload['releaseNotes'] as String?;
    final apk = payload['apkAsset'];
    final apkUrl = apk is Map ? apk['url'] as String? : null;
    final apkSha = apk is Map ? apk['sha256Url'] as String? : null;
    if (latest == null || latest.isEmpty) return;
    final newer = compareAppVersions(latest, _status.currentVersion) > 0;
    if (!newer) return;
    if (_status.state == AppUpdateState.downloading ||
        _status.state == AppUpdateState.verifying ||
        _status.state == AppUpdateState.installing) {
      return;
    }
    _status = _status.copyWith(
      state: _status.capabilities.supported ? AppUpdateState.available : AppUpdateState.unsupported,
      latestVersion: latest,
      apkUrl: apkUrl,
      apkSha256Url: apkSha,
      releaseUrl: releaseUrl,
      releaseNotes: releaseNotes,
      clearError: true,
    );
    notifyListeners();
  }

  /// Called when the server pushes `updates:apply`: downloads, verifies SHA-256, and installs.
  Future<void> onServerApply(Map<String, Object?> payload) async {
    final version = payload['version'] as String?;
    final apkUrl = payload['apkUrl'] as String?;
    final apkSha = payload['apkSha256Url'] as String?;
    final releaseUrl = payload['releaseUrl'] as String?;
    final releaseNotes = payload['releaseNotes'] as String?;
    if (version == null || version.isEmpty) return;

    await refreshCapabilities();
    if (!_status.capabilities.supported) return;
    if (compareAppVersions(version, _status.currentVersion) <= 0) {
      _status = _status.copyWith(
        state: AppUpdateState.upToDate,
        latestVersion: version,
        clearError: true,
        clearProgress: true,
      );
      notifyListeners();
      return;
    }

    _status = _status.copyWith(
      state: AppUpdateState.available,
      latestVersion: version,
      apkUrl: apkUrl,
      apkSha256Url: apkSha,
      releaseUrl: releaseUrl,
      releaseNotes: releaseNotes,
      clearError: true,
    );
    notifyListeners();

    if (apkUrl != null && apkUrl.isNotEmpty) {
      await downloadAndInstall();
    }
  }

  /// Manual check directly against GitHub Releases API (`0xbeef1eaf/RPChat`).
  Future<void> checkNow() async {
    if (_busy) return;
    await refreshCapabilities();
    if (!_status.capabilities.supported) return;

    _busy = true;
    _status = _status.copyWith(state: AppUpdateState.checking, clearError: true, clearProgress: true);
    notifyListeners();
    try {
      final bytes = await _downloadBytes(
        Uri.parse('https://api.github.com/repos/$updateRepoOwner/$updateRepoName/releases/latest'),
        null,
      );
      final json = jsonDecode(utf8.decode(bytes));
      if (json is! Map) throw const FormatException('Unexpected GitHub release response');
      final tag = (json['tag_name'] as String?)?.trim() ?? '';
      if (tag.isEmpty) throw const FormatException('Release missing tag_name');
      final version = tag.replaceFirst(RegExp(r'^v', caseSensitive: false), '');
      final assets = (json['assets'] as List?)?.whereType<Map>().toList() ?? const [];

      Map? apkAsset;
      for (final a in assets) {
        final name = (a['name'] as String?) ?? '';
        if (name.endsWith('.apk') && !name.endsWith('.sha256')) {
          apkAsset = a;
          if (name.startsWith('companion-')) break;
        }
      }
      final apkName = apkAsset?['name'] as String?;
      final apkUrl = apkAsset?['browser_download_url'] as String?;
      String? shaUrl;
      if (apkName != null) {
        for (final a in assets) {
          if (a['name'] == '$apkName.sha256') {
            shaUrl = a['browser_download_url'] as String?;
            break;
          }
        }
      }

      final newer = compareAppVersions(version, _status.currentVersion) > 0;
      _status = _status.copyWith(
        state: newer ? AppUpdateState.available : AppUpdateState.upToDate,
        latestVersion: version,
        apkUrl: apkUrl,
        apkSha256Url: shaUrl,
        releaseUrl: json['html_url'] as String?,
        releaseNotes: (json['body'] as String?)?.trim(),
        clearError: true,
        clearProgress: true,
      );
    } on Object catch (e) {
      _status = _status.copyWith(
        state: AppUpdateState.error,
        error: 'Update check failed: $e',
        clearProgress: true,
      );
    } finally {
      _busy = false;
      notifyListeners();
    }
  }

  /// Download the latest APK, verify its SHA-256 checksum, and invoke Android's `PackageInstaller`.
  Future<void> downloadAndInstall() async {
    if (_busy) return;
    await refreshCapabilities();
    if (!_status.capabilities.supported) return;

    final apkUrl = _status.apkUrl;
    final version = _status.latestVersion ?? 'latest';
    if (apkUrl == null || apkUrl.isEmpty) {
      _status = _status.copyWith(
        state: AppUpdateState.error,
        error: 'This release has no Android APK attached.',
      );
      notifyListeners();
      return;
    }

    _busy = true;
    try {
      // Reuse already-downloaded verified APK if user just returned from granting install permission.
      String? filePath = (_downloadedVersion == version && _downloadedPath != null && File(_downloadedPath!).existsSync())
          ? _downloadedPath
          : null;

      if (filePath == null) {
        _status = _status.copyWith(state: AppUpdateState.downloading, progress: 0, clearError: true);
        notifyListeners();

        final apkBytes = await _downloadBytes(Uri.parse(apkUrl), (p) {
          _status = _status.copyWith(progress: p);
          notifyListeners();
        });

        _status = _status.copyWith(state: AppUpdateState.verifying, progress: 1);
        notifyListeners();

        final shaUrl = _status.apkSha256Url;
        if (shaUrl != null && shaUrl.isNotEmpty) {
          final shaBytes = await _downloadBytes(Uri.parse(shaUrl), null);
          final expected = parseSha256File(utf8.decode(shaBytes));
          if (expected == null) {
            throw const FormatException('APK checksum file did not contain a SHA-256 digest');
          }
          final digest = await Sha256().hash(apkBytes);
          final actual = _hex(digest.bytes);
          if (actual != expected) {
            throw StateError('APK SHA-256 mismatch (expected $expected, got $actual)');
          }
        }

        final dir = await _tempDir();
        final safeVer = version.replaceAll(RegExp(r'[^0-9A-Za-z._-]'), '_');
        final outFile = File('${dir.path}${Platform.pathSeparator}rpchat-companion-$safeVer.apk');
        await outFile.writeAsBytes(apkBytes, flush: true);
        filePath = outFile.path;
        _downloadedPath = filePath;
        _downloadedVersion = version;
      }

      _status = _status.copyWith(state: AppUpdateState.installing, clearProgress: true, clearError: true);
      notifyListeners();

      final res = await platform.installApk(filePath);
      if (res.status == 'needs_permission') {
        _status = _status.copyWith(
          state: AppUpdateState.needsPermission,
          error: 'Allow "Install unknown apps" for Companion, then tap Install again.',
        );
      } else if (res.status != 'started') {
        _status = _status.copyWith(
          state: AppUpdateState.error,
          error: 'Could not start Android package installer (${res.status}).',
        );
      }
    } on Object catch (e) {
      _status = _status.copyWith(
        state: AppUpdateState.error,
        error: 'Update failed: $e',
        clearProgress: true,
      );
    } finally {
      _busy = false;
      notifyListeners();
    }
  }

  Future<void> openInstallSettings() async {
    await platform.openInstallSettings();
  }
}

Future<Uint8List> _defaultDownloadBytes(Uri uri, void Function(double progress)? onProgress) async {
  final client = HttpClient();
  client.connectionTimeout = const Duration(seconds: 20);
  try {
    final req = await client.getUrl(uri);
    req.headers.set(HttpHeaders.userAgentHeader, 'rpchat-companion');
    req.headers.set(HttpHeaders.acceptHeader, 'application/vnd.github+json, application/octet-stream, */*');
    final resp = await req.close();
    if (resp.statusCode < 200 || resp.statusCode >= 300) {
      throw HttpException('HTTP ${resp.statusCode} fetching $uri', uri: uri);
    }
    final total = resp.contentLength;
    final builder = BytesBuilder(copy: false);
    var received = 0;
    await for (final chunk in resp) {
      builder.add(chunk);
      received += chunk.length;
      if (total > 0 && onProgress != null) {
        onProgress((received / total).clamp(0.0, 1.0));
      }
    }
    return builder.takeBytes();
  } finally {
    client.close(force: true);
  }
}
