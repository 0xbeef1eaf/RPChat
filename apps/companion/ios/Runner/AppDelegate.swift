import AVFoundation
import BackgroundTasks
import Flutter
import UIKit
import UserNotifications
#if canImport(RpTsnet)
import RpTsnet
#endif

/// The app owns its Flutter engine and starts it at launch, like Android's `MainApplication`.
/// A push or a background refresh can launch the app with no window; Dart must still run then to
/// connect and sync. The scene (`SceneDelegate`) shows this same engine when the app is opened.
@main
@objc class AppDelegate: FlutterAppDelegate {
  lazy var engine = FlutterEngine(name: "companion")

  override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    engine.run()
    GeneratedPluginRegistrant.register(with: engine)
    let device = DeviceChannel.make(engine.registrar(forPlugin: "CompanionDeviceChannel")!)
    SpeechChannel.shared.attach(messenger: engine.registrar(forPlugin: "CompanionSpeechChannel")!.messenger())
    TailnetChannel.shared.attach(messenger: engine.registrar(forPlugin: "CompanionTailnetChannel")!.messenger())
    BackgroundRefresh.register(device: device)
    // Notification callbacks go through FlutterAppDelegate to every plugin: this channel takes the
    // desktop's pushes, flutter_local_notifications takes its own notifications.
    UNUserNotificationCenter.current().delegate = self
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }
}

/// iOS may run the app now and then in the background (`fetch` mode). Each run connects and syncs.
enum BackgroundRefresh {
  static let identifier = "app.rpchat.companion.refresh"

  static func register(device: DeviceChannel) {
    BGTaskScheduler.shared.register(forTaskWithIdentifier: identifier, using: nil) { task in
      schedule()
      var finished = false
      task.expirationHandler = {
        if !finished { finished = true; task.setTaskCompleted(success: false) }
      }
      device.wake(reason: "refresh") { ok in
        if !finished { finished = true; task.setTaskCompleted(success: ok) }
      }
    }
    NotificationCenter.default.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { _ in
      schedule()
    }
  }

  static func schedule() {
    let request = BGAppRefreshTaskRequest(identifier: identifier)
    request.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60)
    try? BGTaskScheduler.shared.submit(request)
  }
}

/// The Dart `PlatformDeviceBridge` on iOS: the same channel names and methods as Android's
/// `DeviceChannel.kt`, plus the APNs token and push wakes. Android-only methods (the foreground
/// service, its status text, Stop presses from the tile) are accepted and do nothing.
final class DeviceChannel: NSObject, FlutterPlugin, FlutterStreamHandler {
  private var sink: FlutterEventSink?
  /// Events that happened before Dart listened (a push that launched the app), oldest first.
  private var queued: [[String: Any]] = []
  private var tokenWaiters: [FlutterResult] = []
  private var token: String?
  /// Completion handlers of pushes and refreshes that Dart is still working on.
  private var wakes: [(Bool) -> Void] = []
  private var wakeTimer: Timer?

  static func register(with registrar: FlutterPluginRegistrar) {
    make(registrar)
  }

  /// Sets up the channels and receives the app's APNs callbacks (as a plugin application delegate).
  @discardableResult
  static func make(_ registrar: FlutterPluginRegistrar) -> DeviceChannel {
    let instance = DeviceChannel()
    instance.attach(messenger: registrar.messenger())
    registrar.addApplicationDelegate(instance)
    return instance
  }

  private func attach(messenger: FlutterBinaryMessenger) {
    let methods = FlutterMethodChannel(name: "app.rpchat.companion/device", binaryMessenger: messenger)
    methods.setMethodCallHandler { [weak self] call, result in self?.handle(call, result) }
    FlutterEventChannel(name: "app.rpchat.companion/device-events", binaryMessenger: messenger).setStreamHandler(self)
    UIDevice.current.isBatteryMonitoringEnabled = true
    NotificationCenter.default.addObserver(forName: UIDevice.batteryLevelDidChangeNotification, object: nil, queue: .main) { [weak self] _ in
      self?.batteryChanged()
    }
    NotificationCenter.default.addObserver(forName: UIDevice.batteryStateDidChangeNotification, object: nil, queue: .main) { [weak self] _ in
      self?.batteryChanged()
    }
  }

  private func handle(_ call: FlutterMethodCall, _ result: @escaping FlutterResult) {
    let args = call.arguments as? [String: Any] ?? [:]
    switch call.method {
    case "info":
      result(["model": UIDevice.current.name, "appVersion": Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.0.0", "platform": "ios"])
    case "state":
      var state: [String: Any] = ["screenOn": UIApplication.shared.isProtectedDataAvailable]
      if let b = battery() { state["battery"] = b }
      result(state)
    case "takeQueuedStops":
      result([])
    case "setServiceRunning", "setServiceStatus":
      result(nil)
    case "pushToken":
      requestToken(result)
    case "pushDone":
      finishWakes(ok: args["synced"] as? Bool ?? true, shown: args["shown"] as? Bool ?? false)
      result(nil)
    default:
      result(FlutterMethodNotImplemented)
    }
  }

  // ---- events ----

  func onListen(withArguments arguments: Any?, eventSink events: @escaping FlutterEventSink) -> FlutterError? {
    sink = events
    for e in queued { events(e) }
    queued.removeAll()
    return nil
  }

  func onCancel(withArguments arguments: Any?) -> FlutterError? {
    sink = nil
    return nil
  }

  private func emit(_ event: [String: Any]) {
    if let sink = sink { sink(event) } else { queued.append(event) }
  }

  private func battery() -> [String: Any]? {
    let level = UIDevice.current.batteryLevel
    if level < 0 { return nil }
    let state = UIDevice.current.batteryState
    return ["level": Double(level), "charging": state == .charging || state == .full]
  }

  private func batteryChanged() {
    if var b = battery() {
      b["type"] = "battery"
      emit(b)
    }
  }

  // ---- application delegate callbacks (forwarded by FlutterAppDelegate) ----

  func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
    tokenArrived(deviceToken)
  }

  func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
    tokenFailed(error)
  }

  /// The desktop's push (`content-available: 1`). iOS gives about 30 seconds: Dart connects, syncs,
  /// shows the real notifications, then calls `pushDone`.
  func application(
    _ application: UIApplication,
    didReceiveRemoteNotification userInfo: [AnyHashable: Any],
    fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void
  ) -> Bool {
    wake(reason: "push") { completionHandler($0 ? .newData : .noData) }
    return true
  }

  /// While the app is open it is connected and shows its own notifications, so the desktop's
  /// fixed "New message" alert is not shown on top. Other notifications are left to their plugin.
  func userNotificationCenter(
    _ center: UNUserNotificationCenter,
    willPresent notification: UNNotification,
    withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
  ) {
    guard notification.request.trigger is UNPushNotificationTrigger else { return }
    wake(reason: "push") { _ in }
    completionHandler([])
  }

  // ---- APNs token ----

  /// Registers for remote notifications and answers with `{ token, sandbox }`, or nil when iOS
  /// gives none (notifications not allowed, no network, or no `aps-environment` entitlement).
  private func requestToken(_ result: @escaping FlutterResult) {
    if let token = token {
      result(["token": token, "sandbox": Self.sandbox])
      return
    }
    tokenWaiters.append(result)
    DispatchQueue.main.async { UIApplication.shared.registerForRemoteNotifications() }
    DispatchQueue.main.asyncAfter(deadline: .now() + 10) { [weak self] in self?.answerTokenWaiters() }
  }

  private func tokenArrived(_ data: Data) {
    let hex = data.map { String(format: "%02x", $0) }.joined()
    let changed = token != nil && token != hex
    token = hex
    answerTokenWaiters()
    if changed { emit(["type": "pushToken", "token": hex, "sandbox": Self.sandbox]) }
  }

  private func tokenFailed(_ error: Error) {
    NSLog("[companion] APNs registration failed: \(error.localizedDescription)")
    answerTokenWaiters()
  }

  private func answerTokenWaiters() {
    let waiters = tokenWaiters
    tokenWaiters.removeAll()
    let value: Any? = token.map { ["token": $0, "sandbox": Self.sandbox] }
    for w in waiters { w(value) }
  }

  /// Whether this build's tokens belong to the APNs sandbox. Builds signed with a development
  /// profile (run from Xcode) carry `aps-environment: development` in their embedded profile;
  /// TestFlight and App Store builds have no embedded profile and use production.
  static let sandbox: Bool = {
    guard let url = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision"),
          let data = try? Data(contentsOf: url),
          let text = String(data: data, encoding: .isoLatin1),
          let start = text.range(of: "<plist"),
          let end = text.range(of: "</plist>")
    else { return false }
    let xml = String(text[start.lowerBound..<end.upperBound])
    guard let plist = try? PropertyListSerialization.propertyList(from: Data(xml.utf8), format: nil) as? [String: Any],
          let entitlements = plist["Entitlements"] as? [String: Any]
    else { return false }
    return entitlements["aps-environment"] as? String == "development"
  }()

  // ---- push wakes ----

  /// A push or a background refresh: tell Dart to connect and sync. `done` runs when Dart calls
  /// `pushDone`, or after 25 seconds (iOS allows about 30).
  func wake(reason: String, done: @escaping (Bool) -> Void) {
    guard Thread.isMainThread else {
      DispatchQueue.main.async { self.wake(reason: reason, done: done) }
      return
    }
    wakes.append(done)
    emit(["type": "push", "reason": reason])
    if wakeTimer == nil {
      wakeTimer = Timer.scheduledTimer(withTimeInterval: 25, repeats: false) { [weak self] _ in
        self?.finishWakes(ok: false, shown: false)
      }
    }
  }

  private func finishWakes(ok: Bool, shown: Bool) {
    wakeTimer?.invalidate()
    wakeTimer = nil
    if shown { removeDeliveredPushAlerts() }
    let pending = wakes
    wakes.removeAll()
    for done in pending { done(ok) }
  }

  /// Once the real notifications are shown, the desktop's "New message" placeholders go.
  private func removeDeliveredPushAlerts() {
    let center = UNUserNotificationCenter.current()
    center.getDeliveredNotifications { list in
      let ids = list.filter { $0.request.trigger is UNPushNotificationTrigger }.map { $0.request.identifier }
      if !ids.isEmpty { center.removeDeliveredNotifications(withIdentifiers: ids) }
    }
  }
}

/// The Dart `PlatformSpeech` on iOS: numbers read aloud for the lock's "clear memory" step.
/// `speak` answers once the text has been read (true), or false when it was cut off.
final class SpeechChannel: NSObject, AVSpeechSynthesizerDelegate {
  static let shared = SpeechChannel()
  private let synth = AVSpeechSynthesizer()
  private var pending: [ObjectIdentifier: FlutterResult] = [:]

  func attach(messenger: FlutterBinaryMessenger) {
    synth.delegate = self
    FlutterMethodChannel(name: "app.rpchat.companion/speech", binaryMessenger: messenger).setMethodCallHandler { [weak self] call, result in
      guard let self = self else { return result(false) }
      switch call.method {
      case "speak":
        let text = (call.arguments as? [String: Any])?["text"] as? String ?? ""
        if text.isEmpty { return result(false) }
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .spokenAudio, options: [.duckOthers])
        try? AVAudioSession.sharedInstance().setActive(true)
        let u = AVSpeechUtterance(string: text)
        self.pending[ObjectIdentifier(u)] = result
        self.synth.speak(u)
      case "stop":
        self.synth.stopSpeaking(at: .immediate)
        result(nil)
      default:
        result(FlutterMethodNotImplemented)
      }
    }
  }

  func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
    pending.removeValue(forKey: ObjectIdentifier(utterance))?(true)
  }

  func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
    pending.removeValue(forKey: ObjectIdentifier(utterance))?(false)
  }
}

/// Bridges Flutter's `MobileTailnet` to the embedded userspace Tailnet (`RpTsnet.xcframework`,
/// built from `native/rp-tsnet-mobile` via `gomobile bind`). Uses `#if canImport(RpTsnet)` so
/// Xcode builds cleanly both with and without the XCFramework linked. No NetworkExtension or
/// VPN permission is needed: the `tsnet` node runs entirely inside this app's process.
final class TailnetChannel: NSObject, FlutterStreamHandler {
  static let shared = TailnetChannel()
  private var sink: FlutterEventSink?
  #if canImport(RpTsnet)
  private var activeDialer: RptsnetDialer?
  #endif

  func attach(messenger: FlutterBinaryMessenger) {
    FlutterMethodChannel(name: "app.rpchat.companion/tailnet", binaryMessenger: messenger).setMethodCallHandler { [weak self] call, result in
      self?.handle(call, result: result)
    }
    FlutterEventChannel(name: "app.rpchat.companion/tailnet-events", binaryMessenger: messenger).setStreamHandler(self)
  }

  func onListen(withArguments arguments: Any?, eventSink events: @escaping FlutterEventSink) -> FlutterError? {
    sink = events
    return nil
  }

  func onCancel(withArguments arguments: Any?) -> FlutterError? {
    sink = nil
    return nil
  }

  fileprivate func emit(_ event: [String: Any]) {
    DispatchQueue.main.async { [weak self] in
      self?.sink?(event)
    }
  }

  private func handle(_ call: FlutterMethodCall, result: @escaping FlutterResult) {
    switch call.method {
    case "available":
      #if canImport(RpTsnet)
      result(true)
      #else
      result(false)
      #endif
    case "start":
      startDialer(call, result: result)
    case "stop":
      stopActive()
      result(nil)
    case "openUrl":
      guard let args = call.arguments as? [String: Any],
            let raw = args["url"] as? String,
            let url = URL(string: raw) else {
        result(false)
        return
      }
      DispatchQueue.main.async {
        UIApplication.shared.open(url, options: [:]) { ok in
          result(ok)
        }
      }
    default:
      result(FlutterMethodNotImplemented)
    }
  }

  private func startDialer(_ call: FlutterMethodCall, result: @escaping FlutterResult) {
    #if canImport(RpTsnet)
    guard let args = call.arguments as? [String: Any],
          let remote = args["remote"] as? String, !remote.isEmpty else {
      result(FlutterError(code: "INVALID_ARGUMENT", message: "remote host:port is required", details: nil))
      return
    }
    let hostname = (args["hostname"] as? String) ?? "rpchat-ios"
    let controlUrl = (args["controlUrl"] as? String) ?? ""
    let authKey = (args["authKey"] as? String) ?? ""

    stopActive()

    let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
    let stateDir = appSupport.appendingPathComponent("tsnet", isDirectory: true)
    try? FileManager.default.createDirectory(at: stateDir, withIntermediateDirectories: true)

    var err: NSError?
    let listener = TailnetEventBridge(channel: self)
    if let dialer = RptsnetStartDialer(stateDir.path, hostname, remote, controlUrl, authKey, listener, &err) {
      activeDialer = dialer
      result(true)
    } else {
      result(FlutterError(code: "TSNET_FAILED", message: err?.localizedDescription ?? "Failed to start embedded tailnet", details: nil))
    }
    #else
    result(FlutterError(code: "UNAVAILABLE", message: "Embedded RpTsnet.xcframework is not linked in this build", details: nil))
    #endif
  }

  private func stopActive() {
    #if canImport(RpTsnet)
    if let d = activeDialer {
      activeDialer = nil
      try? d.stop()
    }
    #endif
  }
}

#if canImport(RpTsnet)
private final class TailnetEventBridge: NSObject, RptsnetEventListenerProtocol {
  private weak var channel: TailnetChannel?
  init(channel: TailnetChannel) { self.channel = channel }

  func onAuthURL(_ url: String?) {
    guard let url = url, !url.isEmpty else { return }
    channel?.emit(["type": "auth-url", "url": url])
  }

  func onReady(_ localAddr: String?, dnsName: String?, ipsCsv: String?) {
    let ips = (ipsCsv ?? "").isEmpty ? [String]() : (ipsCsv ?? "").split(separator: ",").map(String.init)
    channel?.emit([
      "type": "ready",
      "localAddr": localAddr ?? "",
      "dnsName": dnsName ?? "",
      "ips": ips,
    ])
  }

  func onError(_ message: String?) {
    channel?.emit(["type": "error", "message": message ?? "tailnet error"])
  }
}
#endif
