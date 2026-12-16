import 'dart:io';

import 'package:material_ui/material_ui.dart';
import 'package:path_provider/path_provider.dart';

import 'src/calendar/phone_calendar.dart';
import 'src/chat/blob_cache.dart';
import 'src/core/companion.dart';
import 'src/device/device_bridge.dart';
import 'src/device/home_widget.dart';
import 'src/device/media_remote.dart';
import 'src/device/phone_extras.dart';
import 'src/location/geofence_platform.dart';
import 'src/location/location_platform.dart';
import 'src/location/location_service.dart';
import 'src/health/health_source.dart';
import 'src/audio/call_audio.dart';
import 'src/media/plugin_recorder.dart';
import 'src/notify/local_notifier.dart';
import 'src/sensors/phone_sensors.dart';
import 'src/sensors/sensor_bridge.dart';
import 'src/sensors/speed_source.dart';
import 'src/store/secure_secret_store.dart';
import 'src/device/device_owner.dart';
import 'src/core/permission_gaps.dart';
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
    // Activity recognition, the audio mode and Health Connect are Android channels; iOS has none yet.
    sensors: Platform.isIOS ? null : PhoneSensors(bridge: PlatformSensorBridge(), speed: const GeolocatorSpeedSource()),
    health: Platform.isIOS ? null : HealthConnectSource(),
    // The music player's media session and the home-screen widget are Android channels.
    mediaRemote: Platform.isIOS ? null : const PlatformMediaRemote(),
    homeWidget: Platform.isIOS ? null : PlatformHomeWidget(Directory('${support.path}/widget')),
    extras: Platform.isIOS ? null : PlatformPhoneExtras(),
    // The phone's own calendar is written through an Android channel (CalendarChannel.kt).
    phoneCalendar: Platform.isIOS ? const NoPhoneCalendar() : PlatformPhoneCalendar(),
    mediaDir: Directory('${support.path}/media'),
    voiceRecorder: PluginVoiceRecorder(),
    // Voice calls: the microphone streamed to the server, the character's lines played here.
    callMic: PluginCallMic(),
    callPlayer: JustAudioCallPlayer(getTemporaryDirectory),
    // Android's device-owner powers for the policy's `deviceOwner` switches (GuardChannel.kt).
    deviceOwner: Platform.isIOS ? const NoDeviceOwner() : const PlatformDeviceOwner(),
    // The camera, the microphone and exact alarms, for the policy's permission gaps (permission_gaps.dart).
    runtimePermissions: const PlatformRuntimePermissions(),
  );
  runApp(CompanionApp(core: core));
  await core.init();
  await core.deliverQueuedTaps(await drainQueuedTaps());
}
