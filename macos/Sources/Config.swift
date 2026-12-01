// Settings file and debug log. Same keys and defaults as the Electron app
// (desktop/main.js) plus the privacy blur switches.

import Foundation

let env = ProcessInfo.processInfo.environment

// For tests: TWINCXT_USERDATA keeps the config and the update cache in another folder.
let dataDir: URL = {
  if let p = env["TWINCXT_USERDATA"], !p.isEmpty { return URL(fileURLWithPath: p, isDirectory: true) }
  let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
  return base.appendingPathComponent("Twincxt", isDirectory: true)
}()

let debugOn = !(env["TWINCXT_DEBUG"] ?? "").isEmpty

func dlog(_ line: String) {
  guard debugOn else { return }
  let f = DateFormatter()
  f.dateFormat = "HH:mm:ss.SSS"
  let text = f.string(from: Date()) + "  " + line + "\n"
  FileHandle.standardError.write(text.data(using: .utf8) ?? Data())
  let url = dataDir.appendingPathComponent("debug.log")
  try? FileManager.default.createDirectory(at: dataDir, withIntermediateDirectories: true)
  if let h = try? FileHandle(forWritingTo: url) {
    h.seekToEndOfFile()
    h.write(text.data(using: .utf8) ?? Data())
    h.closeFile()
  } else {
    try? text.data(using: .utf8)?.write(to: url)
  }
}

let BLUR_KEYS = ["blurMessages", "blurPreviews", "blurNames", "blurPhotos", "blurMedia"]

let MAX_ACCOUNTS = 5
let ACCOUNT_TYPES = ["wa", "tg"]
let NAMES = ["wa": "WhatsApp", "tg": "Telegram"]

// Each account signs in with storage of its own: WKWebsiteDataStore(forIdentifier:),
// new in macOS 14. Before that every page shares the default store, which
// holds one login per site, so only one account per service is possible.
let MULTI_SESSION: Bool = {
  if #available(macOS 14.0, *) { return true }
  return false
}()

// One WhatsApp or Telegram sign-in, a button in the sidebar.
final class Account {
  let id: String // [a-z0-9]{1,16}
  let type: String // wa | tg
  var name = "" // "" = the service's name (see Config.label)
  var profile = "" // UUID of its own data store; "" = the default store
  var zoom = 100
  var notify = true
  var preview = true // message text in notifications
  var badge = true // counted in the Dock badge
  var tgVersion = "a" // Telegram Web A or K

  init(id: String, type: String) {
    self.id = id
    self.type = type
  }

  // The shell never gets the profile: it is the host's business.
  func dict(profile withProfile: Bool) -> [String: Any] {
    var d: [String: Any] = ["id": id, "type": type, "name": name, "zoom": zoom, "notify": notify,
                            "preview": preview, "badge": badge, "tgVersion": tgVersion]
    if withProfile { d["profile"] = profile }
    return d
  }
}

// Account names: single spaces, at most 24 characters (like the shell).
func cleanName(_ s: String) -> String {
  let words = s.split(whereSeparator: { $0.isWhitespace })
  return String(words.joined(separator: " ").prefix(24))
}

func validAccountId(_ id: String) -> Bool {
  let b = Array(id.utf8)
  return (1...16).contains(b.count) && b.allSatisfy { (97...122).contains($0) || (48...57).contains($0) }
}

final class Config {
  var accounts: [Account] = [] // sidebar order
  var active = "" // account id, "" = none
  var theme = "system"
  var autostart = false
  var startHidden = false
  var closeAction = "tray"
  var badge = true // unread count on the Dock icon
  var releaseMedia = true // camera, microphone and screen sharing stop when the window is closed
  // A data store was picked anew while reading: saved at once, or the account
  // would get yet another (empty) store, signed out, at every start.
  var repaired = false
  var staleStores: [String] = [] // data stores of removed accounts, deleted at the next start
  var downloadDir = "" // "" = the Downloads folder
  var downloadAsk = false // Save panel for every download
  var autoUpdate = true
  var skippedVersion = ""
  var blur: [String: Bool] = [:]
  // App lock (AppLock.swift).
  var lockEnabled = false
  var lockType = "pin" // pin | password
  var lockBiometric = false // also unlock with Touch ID
  var lockHash = "" // PBKDF2-HMAC-SHA256 of the PIN, hex
  var lockSalt = "" // hex
  var lockAfter = 5 // minutes in the background; 0 = only on start
  var lockFails = 0
  var lockUntil: Int64 = 0 // unix seconds; no tries before this
  // Window frame, top-left origin on the primary screen (the Electron app's convention).
  var winX: Double = 0
  var winY: Double = 0
  var winW: Double = 1240
  var winH: Double = 800
  var winMax = false

  private var raw: [String: Any] = [:]
  let file = dataDir.appendingPathComponent("config.json")

  static func load() -> Config {
    let c = Config()
    for k in BLUR_KEYS { c.blur[k] = false }
    var loaded = false
    if var data = try? Data(contentsOf: c.file) {
      if data.starts(with: [0xEF, 0xBB, 0xBF]) { data = data.dropFirst(3) }
      if let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
        c.raw = obj
        c.read(obj)
        loaded = true
      }
    }
    if !loaded { c.read([:]) } // first start: the defaults, with one WhatsApp and one Telegram
    if c.repaired { c.save() }
    return c
  }

  func account(_ id: String) -> Account? { accounts.first(where: { $0.id == id }) }

  // The name shown for an account (the same rule as label() in ui/shell.html):
  // its name, else the service's, numbered when several accounts of that
  // service have no name ("WhatsApp 2" is the second unnamed WhatsApp).
  func label(_ a: Account) -> String {
    if !a.name.isEmpty { return a.name }
    let base = NAMES[a.type] ?? "Account"
    let same = accounts.filter { $0.type == a.type && $0.name.isEmpty }
    guard same.count > 1, let i = same.firstIndex(where: { $0 === a }) else { return base }
    return "\(base) \(i + 1)"
  }

  func newAccount(_ type: String, _ name: String) -> Account {
    var id = ""
    repeat {
      id = "a" + String(format: "%06x", UInt32.random(in: 0..<0x1000000))
    } while accounts.contains(where: { $0.id == id })
    let a = Account(id: id, type: type)
    a.name = cleanName(name)
    a.profile = MULTI_SESSION ? UUID().uuidString : ""
    return a
  }

  // accounts: validated; one that cannot work on this system is left out.
  private func readAccounts(_ list: [Any]) {
    var ids = Set<String>()
    var profiles = Set<String>()
    var onDefault = Set<String>() // services that already have their login in the default store
    for item in list {
      guard accounts.count < MAX_ACCOUNTS, let o = item as? [String: Any],
            let type = o["type"] as? String, ACCOUNT_TYPES.contains(type),
            let id = o["id"] as? String, validAccountId(id), !ids.contains(id) else { continue }
      var p = o["profile"] as? String ?? ""
      if !p.isEmpty && (UUID(uuidString: p) == nil || profiles.contains(p.lowercased())) {
        p = MULTI_SESSION ? UUID().uuidString : ""
        repaired = true
      }
      if (p.isEmpty || !MULTI_SESSION) && onDefault.contains(type) {
        // The default store keeps one login per service.
        if !MULTI_SESSION {
          dlog("config: account \(id) left out, a second \(type) account needs macOS 14")
          continue
        }
        p = UUID().uuidString
        repaired = true
      }
      if p.isEmpty || !MULTI_SESSION { onDefault.insert(type) }
      if !p.isEmpty { profiles.insert(p.lowercased()) }
      let a = Account(id: id, type: type)
      a.profile = p
      a.name = cleanName(o["name"] as? String ?? "")
      if let z = (o["zoom"] as? NSNumber)?.doubleValue, z >= 50, z <= 200 { a.zoom = Int(z.rounded()) }
      a.notify = (o["notify"] as? NSNumber)?.boolValue ?? true
      a.preview = (o["preview"] as? NSNumber)?.boolValue ?? true
      a.badge = (o["badge"] as? NSNumber)?.boolValue ?? true
      a.tgVersion = (o["tgVersion"] as? String) == "k" ? "k" : "a"
      ids.insert(id)
      accounts.append(a)
    }
  }

  private func read(_ d: [String: Any]) {
    func str(_ k: String, _ allowed: [String], _ def: String) -> String {
      if let v = d[k] as? String, allowed.contains(v) { return v }
      return def
    }
    func bool(_ k: String, _ def: Bool) -> Bool { (d[k] as? NSNumber)?.boolValue ?? def }
    func zoom(_ k: String) -> Int {
      if let v = (d[k] as? NSNumber)?.doubleValue, v >= 50, v <= 200 { return Int(v.rounded()) }
      return 100
    }
    accounts = []
    if let list = d["accounts"] as? [Any] {
      readAccounts(list) // an empty list means no accounts
    } else {
      // Before accounts there were exactly one WhatsApp and one Telegram, both
      // in the default data store: they keep their logins and settings.
      let wa = Account(id: "wa", type: "wa")
      wa.zoom = zoom("zoomWa")
      wa.notify = bool("notifyWa", true)
      let tg = Account(id: "tg", type: "tg")
      tg.zoom = zoom("zoomTg")
      tg.notify = bool("notifyTg", true)
      tg.tgVersion = str("telegramVersion", ["a", "k"], "a")
      accounts = [wa, tg]
    }
    let want = d["active"] as? String ?? ""
    active = accounts.contains(where: { $0.id == want }) ? want : (accounts.first?.id ?? "")
    theme = str("theme", ["light", "dark", "system"], "system")
    autostart = bool("autostart", false)
    startHidden = bool("startHidden", false)
    closeAction = str("closeAction", ["tray", "quit"], "tray")
    badge = bool("badge", true)
    releaseMedia = bool("releaseMedia", true)
    staleStores = (d["staleStores"] as? [Any] ?? []).compactMap { $0 as? String }.filter { UUID(uuidString: $0) != nil }
    downloadDir = d["downloadDir"] as? String ?? ""
    downloadAsk = bool("downloadAsk", false)
    autoUpdate = bool("autoUpdate", true)
    skippedVersion = d["skippedVersion"] as? String ?? ""
    for k in BLUR_KEYS { blur[k] = bool(k, false) }
    lockEnabled = bool("lockEnabled", false)
    lockType = (d["lockType"] as? String) == "password" ? "password" : "pin"
    lockBiometric = bool("lockBiometric", false)
    lockHash = d["lockHash"] as? String ?? ""
    lockSalt = d["lockSalt"] as? String ?? ""
    lockAfter = (d["lockAfter"] as? NSNumber)?.intValue ?? 5
    if ![0, 1, 5, 15].contains(lockAfter) { lockAfter = 5 }
    lockFails = max(0, (d["lockFails"] as? NSNumber)?.intValue ?? 0)
    lockUntil = (d["lockUntil"] as? NSNumber)?.int64Value ?? 0
    if lockEnabled && lockHash.isEmpty { lockEnabled = false }
    if let w = d["window"] as? [String: Any] {
      func n(_ k: String, _ def: Double) -> Double { (w[k] as? NSNumber)?.doubleValue ?? def }
      winX = n("x", 0)
      winY = n("y", 0)
      winW = n("w", 1240)
      winH = n("h", 800)
      winMax = (w["maximized"] as? NSNumber)?.boolValue ?? false
    }
  }

  func dict() -> [String: Any] {
    var d = raw // keys this version does not know are kept
    // Replaced by the accounts' own settings.
    for k in ["zoomWa", "zoomTg", "notifyWa", "notifyTg", "telegramVersion"] { d.removeValue(forKey: k) }
    d["accounts"] = accounts.map { $0.dict(profile: true) }
    d["active"] = active
    d["theme"] = theme
    d["autostart"] = autostart
    d["startHidden"] = startHidden
    d["closeAction"] = closeAction
    d["badge"] = badge
    d["releaseMedia"] = releaseMedia
    d["staleStores"] = staleStores
    d["downloadDir"] = downloadDir
    d["downloadAsk"] = downloadAsk
    d["autoUpdate"] = autoUpdate
    d["skippedVersion"] = skippedVersion
    for k in BLUR_KEYS { d[k] = blur[k] ?? false }
    d["lockEnabled"] = lockEnabled
    d["lockType"] = lockType
    d["lockBiometric"] = lockBiometric
    d["lockHash"] = lockHash
    d["lockSalt"] = lockSalt
    d["lockAfter"] = lockAfter
    d["lockFails"] = lockFails
    d["lockUntil"] = lockUntil
    d["window"] = ["x": winX, "y": winY, "w": winW, "h": winH, "maximized": winMax] as [String: Any]
    return d
  }

  func save() {
    do {
      try FileManager.default.createDirectory(at: dataDir, withIntermediateDirectories: true)
      let data = try JSONSerialization.data(withJSONObject: dict(), options: [.prettyPrinted, .sortedKeys])
      try data.write(to: file, options: .atomic)
    } catch {
      dlog("config: \(error.localizedDescription)")
    }
  }
}

// JSON text for a value (object, array, string, number or bool).
func json(_ v: Any) -> String {
  guard let d = try? JSONSerialization.data(withJSONObject: v, options: [.fragmentsAllowed]),
        let s = String(data: d, encoding: .utf8) else { return "null" }
  return s
}

func parseJSON(_ s: String) -> [String: Any]? {
  guard let d = s.data(using: .utf8) else { return nil }
  return (try? JSONSerialization.jsonObject(with: d)) as? [String: Any]
}
