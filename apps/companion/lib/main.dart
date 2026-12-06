import 'dart:io';

import 'package:material_ui/material_ui.dart';
import 'package:path_provider/path_provider.dart';

import 'src/chat/blob_cache.dart';
import 'src/core/companion.dart';
import 'src/device/device_bridge.dart';
import 'src/location/geofence_platform.dart';
import 'src/location/location_platform.dart';
import 'src/location/location_service.dart';
import 'src/notify/local_notifier.dart';
import 'src/store/secure_secret_store.dart';
import 'src/store/store.dart';
import 'src/ui/app.dart';

/// Runs in the engine `MainApplication` starts with the process, so the connection outlives the
/// activity: the foreground service keeps the process, and this isolate, alive.
Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  final support = await getApplicationSupportDirectory();
  final secrets = SecureSecretStore();
  final docs = await SealedFileDocStore.open(Directory('${support.path}/docs'), secrets);
  final core = Companion(
    secrets: secrets,
    docs: docs,
    blobs: BlobCache(Directory('${support.path}/blobs')),
    notifier: LocalNotifier(),
    device: PlatformDeviceBridge(),
    location: LocationService(
      docs: docs,
      platform: const DeviceLocationPlatform(),
      // OS geofences are Android only for now (GeofenceChannel.kt); iOS region monitoring is not built.
      geofences: Platform.isIOS ? const NoGeofencePlatform() : AndroidGeofencePlatform(),
    ),
  );
  runApp(CompanionApp(core: core));
  await core.init();
  await core.deliverQueuedTaps(await drainQueuedTaps());
}
