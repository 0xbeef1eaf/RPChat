import 'package:flutter/foundation.dart';

import '../store/store.dart';

/// The app's own settings. Stored with the other documents.
class Settings extends ChangeNotifier {
  Settings(this._store);
  final DocStore _store;

  /// Keep the connection open in the background with a foreground service.
  bool serviceEnabled = true;

  /// Ask for a fingerprint, face or the phone's PIN when the app opens.
  bool appLock = false;

  /// Let the desktop show notifications on this phone (the `notifications` ability).
  bool desktopNotifications = true;

  /// Remind about to-do items when they are due (a notification with the item's shown title).
  bool todoReminders = true;
  /// Let characters use this phone's location and geofences (the `location` ability). Off until
  /// the user turns it on and grants the permission.
  bool location = false;
  /// Tell the desktop when you are driving (activity recognition, or speed). Off by default.
  bool drivingDetection = false;

  /// Let characters read steps and workouts from Health Connect (the `health` ability). Off by default.
  bool health = false;
  /// Let the desktop show characters' calendars here (the `calendar` ability).
  bool calendar = true;

  Future<void> load() async {
    final j = await _store.read('settings');
    if (j is Map) {
      serviceEnabled = j['serviceEnabled'] as bool? ?? true;
      appLock = j['appLock'] as bool? ?? false;
      desktopNotifications = j['desktopNotifications'] as bool? ?? true;
      todoReminders = j['todoReminders'] as bool? ?? true;
      location = j['location'] as bool? ?? false;
      drivingDetection = j['drivingDetection'] as bool? ?? false;
      health = j['health'] as bool? ?? false;
      calendar = j['calendar'] as bool? ?? true;
    }
    notifyListeners();
  }

  Future<void> update({
    bool? serviceEnabled,
    bool? appLock,
    bool? desktopNotifications,
    bool? todoReminders,
    bool? location,
    bool? drivingDetection,
    bool? health,
    bool? calendar,
  }) async {
    this.serviceEnabled = serviceEnabled ?? this.serviceEnabled;
    this.appLock = appLock ?? this.appLock;
    this.desktopNotifications = desktopNotifications ?? this.desktopNotifications;
    this.todoReminders = todoReminders ?? this.todoReminders;
    this.location = location ?? this.location;
    this.drivingDetection = drivingDetection ?? this.drivingDetection;
    this.health = health ?? this.health;
    this.calendar = calendar ?? this.calendar;
    await _store.write('settings', {
      'serviceEnabled': this.serviceEnabled,
      'appLock': this.appLock,
      'desktopNotifications': this.desktopNotifications,
      'todoReminders': this.todoReminders,
      'location': this.location,
      'drivingDetection': this.drivingDetection,
      'health': this.health,
      'calendar': this.calendar,
    });
    notifyListeners();
  }
}
