import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:cryptography/cryptography.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:companion/src/device/app_updater.dart';

class _FakePlatform implements AppUpdatePlatform {
  _FakePlatform({
    this.caps = const AppUpdateCapabilities(
      supported: true,
      canRequestInstalls: true,
      isDeviceOwner: false,
    ),
    this.installStatus = 'started',
  });

  AppUpdateCapabilities caps;
  String installStatus;
  final List<String> installedPaths = [];
  int openSettingsCalls = 0;

  @override
  Future<AppUpdateCapabilities> capabilities() async => caps;

  @override
  Future<bool> openInstallSettings() async {
    openSettingsCalls++;
    return true;
  }

  @override
  Future<AppInstallResult> installApk(String filePath) async {
    installedPaths.add(filePath);
    return AppInstallResult(status: installStatus, silent: caps.isDeviceOwner);
  }
}

Future<String> _sha256Hex(List<int> bytes) async {
  final h = await Sha256().hash(bytes);
  return h.bytes.map((b) => b.toRadixString(16).padLeft(2, '0')).join();
}

void main() {
  test('compareAppVersions orders semver tags and ignores build metadata', () {
    expect(compareAppVersions('0.1.2', '0.1.1'), 1);
    expect(compareAppVersions('v0.1.10', '0.1.2'), 1);
    expect(compareAppVersions('0.1.5+42', 'v0.1.5'), 0);
    expect(compareAppVersions('0.1.4', '0.2.0'), -1);
  });

  test('onServerApply verifies SHA-256 and installs downloaded APK', () async {
    final tmp = await Directory.systemTemp.createTemp('rp-apk-test-');
    addTearDown(() => tmp.delete(recursive: true));

    final apkBytes = Uint8List.fromList(utf8.encode('fake-apk-payload-v0.1.99'));
    final sha = await _sha256Hex(apkBytes);
    final platform = _FakePlatform();

    final updater = AppUpdater(
      platform: platform,
      tempDir: () async => tmp,
      downloadBytes: (uri, onProgress) async {
        if (uri.path.endsWith('.sha256')) {
          return Uint8List.fromList(utf8.encode('$sha  companion-0.1.99.apk\n'));
        }
        onProgress?.call(0.5);
        onProgress?.call(1.0);
        return apkBytes;
      },
    );
    updater.setCurrentVersion('0.1.40');

    await updater.onServerApply({
      'version': '0.1.99',
      'apkUrl': 'https://example.test/companion-0.1.99.apk',
      'apkSha256Url': 'https://example.test/companion-0.1.99.apk.sha256',
      'releaseUrl': 'https://example.test/release',
    });

    expect(updater.status.state, AppUpdateState.installing);
    expect(platform.installedPaths, hasLength(1));
    expect(File(platform.installedPaths.single).readAsBytesSync(), apkBytes);
  });

  test('onServerApply rejects mismatched SHA-256 without invoking installer', () async {
    final tmp = await Directory.systemTemp.createTemp('rp-apk-bad-test-');
    addTearDown(() => tmp.delete(recursive: true));

    final platform = _FakePlatform();
    final updater = AppUpdater(
      platform: platform,
      tempDir: () async => tmp,
      downloadBytes: (uri, _) async {
        if (uri.path.endsWith('.sha256')) {
          return Uint8List.fromList(utf8.encode('${'0' * 64}  companion-0.1.99.apk\n'));
        }
        return Uint8List.fromList(utf8.encode('tampered-apk'));
      },
    );
    updater.setCurrentVersion('0.1.40');

    await updater.onServerApply({
      'version': '0.1.99',
      'apkUrl': 'https://example.test/companion-0.1.99.apk',
      'apkSha256Url': 'https://example.test/companion-0.1.99.apk.sha256',
    });

    expect(updater.status.state, AppUpdateState.error);
    expect(updater.status.error, contains('SHA-256 mismatch'));
    expect(platform.installedPaths, isEmpty);
  });

  test('reports needsPermission when unknown app installs are not yet allowed', () async {
    final tmp = await Directory.systemTemp.createTemp('rp-apk-perm-test-');
    addTearDown(() => tmp.delete(recursive: true));

    final apkBytes = Uint8List.fromList(utf8.encode('fake-apk'));
    final sha = await _sha256Hex(apkBytes);
    final platform = _FakePlatform(installStatus: 'needs_permission');

    final updater = AppUpdater(
      platform: platform,
      tempDir: () async => tmp,
      downloadBytes: (uri, _) async {
        if (uri.path.endsWith('.sha256')) {
          return Uint8List.fromList(utf8.encode('$sha  companion-0.1.99.apk\n'));
        }
        return apkBytes;
      },
    );
    updater.setCurrentVersion('0.1.40');

    await updater.onServerApply({
      'version': '0.1.99',
      'apkUrl': 'https://example.test/companion-0.1.99.apk',
      'apkSha256Url': 'https://example.test/companion-0.1.99.apk.sha256',
    });

    expect(updater.status.state, AppUpdateState.needsPermission);
  });
}
