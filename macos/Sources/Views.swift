// The window's views: a flipped root view, the shell web view that lets you
// drag the window by the title strip (WKWebView has no -webkit-app-region),
// and the account web views with a context menu cut down to what works.

import AppKit
import WebKit

final class RootView: NSView {
  var onResize: (() -> Void)?
  override var isFlipped: Bool { true }
  override func setFrameSize(_ newSize: NSSize) {
    super.setFrameSize(newSize)
    onResize?()
  }
}

// What a double-click on a title bar does (System Settings → Desktop & Dock).
func titleBarDoubleClick(_ w: NSWindow?) {
  guard let w = w else { return }
  let d = UserDefaults.standard
  let action = d.string(forKey: "AppleActionOnDoubleClick")
    ?? (d.bool(forKey: "AppleMiniaturizeOnDoubleClick") ? "Minimize" : "Maximize")
  switch action {
  case "Minimize": w.performMiniaturize(nil)
  case "None": break
  default: w.performZoom(nil)
  }
}

final class ShellWebView: WKWebView {
  // CSS pixels from the top-left, sent by the shell ("regions" message).
  var dragRects: [CGRect] = []
  var noDragRects: [CGRect] = []

  private func pagePoint(_ windowPoint: NSPoint) -> CGPoint {
    let p = convert(windowPoint, from: nil)
    let y = isFlipped ? p.y : bounds.height - p.y
    let z = pageZoom > 0 ? pageZoom : 1
    return CGPoint(x: p.x / z, y: y / z)
  }

  func inDragRegion(_ windowPoint: NSPoint) -> Bool {
    let p = pagePoint(windowPoint)
    return dragRects.contains { $0.contains(p) } && !noDragRects.contains { $0.contains(p) }
  }

  override func hitTest(_ point: NSPoint) -> NSView? {
    // point is in the superview's coordinates.
    if let sv = superview, frame.contains(point) {
      let wp = sv.convert(point, to: nil)
      if inDragRegion(wp) { return self }
    }
    return super.hitTest(point)
  }

  override func mouseDown(with event: NSEvent) {
    if inDragRegion(event.locationInWindow) {
      if event.clickCount >= 2 {
        titleBarDoubleClick(window)
      } else {
        window?.performDrag(with: event)
      }
      return
    }
    super.mouseDown(with: event)
  }

  override func acceptsFirstMouse(for event: NSEvent?) -> Bool {
    if let e = event, inDragRegion(e.locationInWindow) { return true }
    return super.acceptsFirstMouse(for: event)
  }

  override var mouseDownCanMoveWindow: Bool { false }
}

// Injected into every frame of the account pages: tells the host which link a
// right-click is on ("" = none) before WebKit shows its menu (AccountWebView).
let MENU_JS = """
window.addEventListener('contextmenu',function(e){
  var t=e.target,a=t&&t.closest?t.closest('a[href]'):null;
  try{window.webkit.messageHandlers.twincxtMenu.postMessage(a&&typeof a.href==='string'?a.href:'');}catch(x){}
},true);
"""

// WebKit's menu item identifiers (WKMenuItemIdentifiers), with the English
// titles as a fallback for items that have none.
private let KEEP_IDS: Set<String> = [
  "WKMenuItemIdentifierCopy", "WKMenuItemIdentifierCut", "WKMenuItemIdentifierPaste",
  "WKMenuItemIdentifierPasteAsPlainText", "WKMenuItemIdentifierSelectAll", "WKMenuItemIdentifierCopyImage",
  "WKMenuItemIdentifierSpellingMenu", "WKMenuItemIdentifierSpellingGuess", "WKMenuItemIdentifierNoGuessesFound",
  "WKMenuItemIdentifierIgnoreSpelling", "WKMenuItemIdentifierLearnSpelling", "WKMenuItemIdentifierIgnoreGrammar",
  "WKMenuItemIdentifierShowSpellingPanel", "WKMenuItemIdentifierCheckSpelling",
  "WKMenuItemIdentifierCheckSpellingWhileTyping", "WKMenuItemIdentifierCheckGrammarWithSpelling",
]
private let KEEP_TITLES: Set<String> = [
  "Copy", "Cut", "Paste", "Paste and Match Style", "Select All", "Copy Image",
  "Spelling and Grammar", "Ignore Spelling", "Learn Spelling", "Unlearn Spelling", "Ignore Grammar", "No Guesses Found",
]
private let SPELLING_TITLES: Set<String> = ["Ignore Spelling", "Learn Spelling", "Unlearn Spelling", "No Guesses Found"]
private let SPELLING_IDS: Set<String> = [
  "WKMenuItemIdentifierIgnoreSpelling", "WKMenuItemIdentifierLearnSpelling", "WKMenuItemIdentifierNoGuessesFound",
]
private let LINK_IDS: Set<String> = ["WKMenuItemIdentifierCopyLink", "WKMenuItemIdentifierOpenLink"]
private let LINK_TITLES: Set<String> = ["Copy Link", "Open Link"]
private let INSPECT_ID = "WKMenuItemIdentifierInspectElement"

// The account pages and their call windows. WebKit's own context menu offers
// things that make no sense here: WhatsApp's and Telegram's pictures and files
// are private blob: URLs, so "Open Image in New Window", "Download Image",
// "Copy Image Address" or the link items lead nowhere, and "Share…", "Look Up",
// "Translate" or "Search with Google" hand chat text to other apps. Only the
// editing items, Copy Image, spelling, and the link items of real web links stay.
final class AccountWebView: WKWebView {
  var menuLink = "" // from MENU_JS, for the menu about to open
  var allowInspect = false // the debug build keeps "Inspect Element"

  override func willOpenMenu(_ menu: NSMenu, with event: NSEvent) {
    super.willOpenMenu(menu, with: event)
    let l = menuLink.lowercased()
    trimMenu(menu, webLink: l.hasPrefix("http://") || l.hasPrefix("https://"), inspect: allowInspect)
  }

  override func didCloseMenu(_ menu: NSMenu, with event: NSEvent?) {
    super.didCloseMenu(menu, with: event)
    menuLink = ""
  }
}

private func keepMenuItem(_ item: NSMenuItem, guess: Bool, webLink: Bool, inspect: Bool) -> Bool {
  let id = item.identifier?.rawValue ?? ""
  let title = item.title
  if LINK_IDS.contains(id) || LINK_TITLES.contains(title) { return webLink }
  if id == INSPECT_ID || title == "Inspect Element" { return inspect }
  if KEEP_IDS.contains(id) || KEEP_TITLES.contains(title) { return true }
  return guess
}

func trimMenu(_ menu: NSMenu, webLink: Bool, inspect: Bool) {
  let items = menu.items
  // On a misspelled word the suggestions (plain words, no identifier) come
  // first, above Ignore / Learn Spelling.
  let spelling = items.contains { SPELLING_TITLES.contains($0.title) || SPELLING_IDS.contains($0.identifier?.rawValue ?? "") }
  let guessEnd = spelling ? (items.firstIndex(where: { $0.isSeparatorItem }) ?? 0) : 0
  for (i, item) in items.enumerated() where !item.isSeparatorItem {
    if !keepMenuItem(item, guess: i < guessEnd, webLink: webLink, inspect: inspect) { menu.removeItem(item) }
  }
  // No separator at the top, at the bottom, or next to another one.
  var afterSeparator = true
  for item in menu.items {
    if item.isSeparatorItem {
      if afterSeparator { menu.removeItem(item) }
      afterSeparator = true
    } else {
      afterSeparator = false
    }
  }
  while let last = menu.items.last, last.isSeparatorItem { menu.removeItem(last) }
}

// WKUserContentController keeps its handlers alive; this breaks the cycle.
final class ScriptProxy: NSObject, WKScriptMessageHandler {
  weak var target: WKScriptMessageHandler?
  init(_ t: WKScriptMessageHandler) { target = t }
  func userContentController(_ u: WKUserContentController, didReceive m: WKScriptMessage) {
    target?.userContentController(u, didReceive: m)
  }
}
