// Peel probe: checks whether a free-signed app can make Apple's Music app play
// Peel's queue in Hi-Res Lossless, on an iPhone and on a Mac through Mac Catalyst.
// It has no interface beyond a log. It answers one command per line on TCP port
// 7846 and announces itself over Bonjour as _peelprobe._tcp.

import AVFoundation
import MediaPlayer
import Network
import UIKit

final class Probe {
  static let shared = Probe()
  let player = MPMusicPlayerController.systemMusicPlayer
  var events: [String] = []
  var listener: NWListener?
  var keepAlive: AVAudioEngine?
  let started = Date()
  var onLog: ((String) -> Void)?

  func log(_ line: String) {
    let stamped = String(format: "%7.2f ", Date().timeIntervalSince(started)) + line
    NSLog("peel-probe %@", stamped)
    events.append(stamped)
    if events.count > 200 { events.removeFirst(events.count - 200) }
    onLog?(stamped)
  }

  func start() {
    player.beginGeneratingPlaybackNotifications()
    let center = NotificationCenter.default
    center.addObserver(forName: .MPMusicPlayerControllerNowPlayingItemDidChange, object: player, queue: .main) { [weak self] _ in
      guard let self else { return }
      self.log("item \(self.player.nowPlayingItem?.playbackStoreID ?? "-") index \(self.player.indexOfNowPlayingItem)")
    }
    center.addObserver(forName: .MPMusicPlayerControllerPlaybackStateDidChange, object: player, queue: .main) { [weak self] _ in
      guard let self else { return }
      self.log("state \(self.stateName(self.player.playbackState))")
    }
    center.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] _ in
      self?.log("route \(self?.route() ?? "")")
    }
    center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in self?.log("background") }
    center.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) { [weak self] _ in
      guard let self else { return }
      self.log("foreground, listener \(self.listener.map { "\($0.state)" } ?? "none")")
      if self.listener?.state != .ready {
        self.listener?.cancel()
        self.listen()
      }
    }
    listen()
    log("started, auth \(authName(MPMediaLibrary.authorizationStatus()))")
  }

  func listen() {
    do {
      let l = try NWListener(using: .tcp, on: 7846)
      l.service = NWListener.Service(name: "Peel probe", type: "_peelprobe._tcp")
      // iOS kills the listener while the app is suspended. Start a new one
      // when that happens, so the probe answers again after it resumes.
      l.stateUpdateHandler = { [weak self] s in
        self?.log("listener \(s)")
        if case .failed = s {
          l.cancel()
          DispatchQueue.main.asyncAfter(deadline: .now() + 1) { self?.listen() }
        }
      }
      l.newConnectionHandler = { [weak self] c in self?.serve(c) }
      l.start(queue: .main)
      listener = l
    } catch {
      log("listener failed: \(error)")
    }
  }

  func serve(_ c: NWConnection) {
    c.start(queue: .main)
    var buffer = Data()
    func read() {
      c.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, done, error in
        guard let self else { return }
        if let data { buffer.append(data) }
        while let nl = buffer.firstIndex(of: 10) {
          let line = String(decoding: buffer[buffer.startIndex..<nl], as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
          buffer.removeSubrange(buffer.startIndex...nl)
          self.handle(line) { reply in c.send(content: Data((reply + "\n").utf8), completion: .contentProcessed { _ in }) }
        }
        if done || error != nil { c.cancel() } else { read() }
      }
    }
    read()
  }

  func handle(_ line: String, reply: @escaping (String) -> Void) {
    let parts = line.split(separator: " ").map(String.init)
    guard let cmd = parts.first else { return reply("error empty") }
    let arg = parts.count > 1 ? parts[1] : ""
    switch cmd {
    case "auth":
      MPMediaLibrary.requestAuthorization { s in DispatchQueue.main.async { reply("auth \(self.authName(s))") } }
    case "list":
      // list <index> <id,id,...>
      guard parts.count == 3, let index = Int(arg) else { return reply("error usage: list <index> <id,...>") }
      let ids = parts[2].split(separator: ",").map(String.init)
      guard ids.indices.contains(index) else { return reply("error index") }
      let d = MPMusicPlayerStoreQueueDescriptor(storeIDs: ids)
      d.startItemID = ids[index]
      player.setQueue(with: d)
      let t = Date()
      player.prepareToPlay { error in
        DispatchQueue.main.async {
          if let error { self.log("prepare failed: \(error)"); return reply("error \(error)") }
          self.player.play()
          self.log(String(format: "prepared in %.2f s", Date().timeIntervalSince(t)))
          reply("ok")
        }
      }
    case "add":
      // add <next|end> <id,...>
      guard parts.count == 3 else { return reply("error usage: add <next|end> <id,...>") }
      let d = MPMusicPlayerStoreQueueDescriptor(storeIDs: parts[2].split(separator: ",").map(String.init))
      if arg == "next" { player.prepend(d) } else { player.append(d) }
      reply("ok")
    case "play": player.play(); reply("ok")
    case "pause": player.pause(); reply("ok")
    case "stop": player.stop(); reply("ok")
    case "next": player.skipToNextItem(); reply("ok")
    case "previous": player.skipToPreviousItem(); reply("ok")
    case "seek":
      guard let ms = Double(arg) else { return reply("error usage: seek <ms>") }
      player.currentPlaybackTime = ms / 1000; reply("ok")
    case "state": reply(state())
    case "events": reply(events.joined(separator: "\n") + "\n.")
    case "keepalive":
      reply(arg == "on" ? startKeepAlive() : stopKeepAlive())
    default: reply("error unknown \(cmd)")
    }
  }

  func state() -> String {
    let item = player.nowPlayingItem
    var s: [String: Any] = [
      "auth": authName(MPMediaLibrary.authorizationStatus()),
      "state": stateName(player.playbackState),
      "index": player.indexOfNowPlayingItem == NSNotFound ? -1 : player.indexOfNowPlayingItem,
      "storeID": item?.playbackStoreID ?? "",
      "title": item?.title ?? "",
      "artist": item?.artist ?? "",
      "position": player.currentPlaybackTime.isFinite ? player.currentPlaybackTime : -1,
      "duration": item?.playbackDuration ?? 0,
      "sessionRate": AVAudioSession.sharedInstance().sampleRate,
      "route": route(),
      "keepAlive": keepAlive != nil,
      "appState": UIApplication.shared.applicationState == .active ? "active" : UIApplication.shared.applicationState == .background ? "background" : "inactive",
    ]
    if let rate = item?.value(forProperty: "sampleRate") { s["itemSampleRate"] = "\(rate)" }
    let data = try? JSONSerialization.data(withJSONObject: s, options: [.sortedKeys])
    return data.map { String(decoding: $0, as: UTF8.self) } ?? "{}"
  }

  func route() -> String {
    AVAudioSession.sharedInstance().currentRoute.outputs.map { "\($0.portType.rawValue):\($0.portName)" }.joined(separator: ",")
  }

  // Plays silence mixed with other apps, so iOS keeps the probe running in the
  // background. The test checks whether this changes the DAC's rate.
  func startKeepAlive() -> String {
    if keepAlive != nil { return "ok already" }
    do {
      let session = AVAudioSession.sharedInstance()
      try session.setCategory(.playback, options: [.mixWithOthers])
      try session.setActive(true)
      let engine = AVAudioEngine()
      let format = engine.mainMixerNode.outputFormat(forBus: 0)
      let silence = AVAudioPlayerNode()
      engine.attach(silence)
      engine.connect(silence, to: engine.mainMixerNode, format: format)
      // A new PCM buffer is zeroed, so it plays silence.
      guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(format.sampleRate)) else { return "error buffer" }
      buffer.frameLength = buffer.frameCapacity
      try engine.start()
      silence.scheduleBuffer(buffer, at: nil, options: .loops)
      silence.play()
      keepAlive = engine
      log("keepalive on at \(format.sampleRate) Hz, session \(session.sampleRate) Hz")
      return "ok \(format.sampleRate)"
    } catch {
      log("keepalive failed: \(error)")
      return "error \(error)"
    }
  }

  func stopKeepAlive() -> String {
    keepAlive?.stop()
    keepAlive = nil
    try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
    log("keepalive off")
    return "ok"
  }

  func authName(_ s: MPMediaLibraryAuthorizationStatus) -> String {
    switch s {
    case .authorized: return "authorized"
    case .denied: return "denied"
    case .restricted: return "restricted"
    case .notDetermined: return "notDetermined"
    @unknown default: return "unknown"
    }
  }

  func stateName(_ s: MPMusicPlaybackState) -> String {
    switch s {
    case .stopped: return "stopped"
    case .playing: return "playing"
    case .paused: return "paused"
    case .interrupted: return "interrupted"
    case .seekingForward, .seekingBackward: return "seeking"
    @unknown default: return "unknown"
    }
  }
}

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
  func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
    Probe.shared.start()
    return true
  }

  func application(_ application: UIApplication, configurationForConnecting session: UISceneSession, options: UIScene.ConnectionOptions) -> UISceneConfiguration {
    let config = UISceneConfiguration(name: nil, sessionRole: session.role)
    config.delegateClass = SceneDelegate.self
    return config
  }
}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
  var window: UIWindow?

  func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
    guard let scene = scene as? UIWindowScene else { return }
    let text = UITextView()
    text.isEditable = false
    text.font = .monospacedSystemFont(ofSize: 11, weight: .regular)
    text.text = Probe.shared.events.joined(separator: "\n") + "\n"
    let controller = UIViewController()
    controller.view = text
    window = UIWindow(windowScene: scene)
    window?.rootViewController = controller
    window?.makeKeyAndVisible()
    Probe.shared.onLog = { line in text.text += line + "\n" }
  }
}
