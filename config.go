//go:build windows

package main

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"unsafe"
)

type windowState struct {
	X, Y, W, H int32
	Maximized  bool
}

// maxAccounts is how many WhatsApp / Telegram accounts Twincxt holds at once.
const maxAccounts = 5

// account is one signed-in WhatsApp or Telegram, shown as one sidebar button.
type account struct {
	ID        string `json:"id"`
	Type      string `json:"type"` // wa | tg
	Name      string `json:"name"` // "" = the service name (see label)
	Profile   string `json:"profile"`
	Zoom      int    `json:"zoom"`
	Notify    bool   `json:"notify"`
	Preview   bool   `json:"preview"` // message text in notifications
	Badge     bool   `json:"badge"`   // counted in the taskbar badge
	TgVersion string `json:"tgVersion"`
	// Profile is the WebView2 profile holding the account's logins. "" is the
	// default profile, which the WhatsApp and Telegram of Twincxt 1.2 use, so
	// they stay signed in; every account added later gets "tw-<id>".
}

// UnmarshalJSON fills in defaults for fields a saved account lacks.
func (a *account) UnmarshalJSON(b []byte) error {
	type plain account
	p := plain{Zoom: 100, Notify: true, Preview: true, Badge: true, TgVersion: "a"}
	if err := json.Unmarshal(b, &p); err != nil {
		return err
	}
	*a = account(p)
	return nil
}

type config struct {
	Active       string    `json:"active"` // account id, "" when there is none
	Accounts     []account `json:"accounts"`
	Theme        string    `json:"theme"`
	Autostart    bool      `json:"autostart"`
	StartHidden  bool      `json:"startHidden"`
	CloseAction  string    `json:"closeAction"`
	ReleaseMedia bool      `json:"releaseMedia"` // camera and microphone off when closed to the tray
	// Settings of Twincxt 1.2 (one WhatsApp, one Telegram), read once to build
	// the first two accounts and not written again.
	ZoomWA          int    `json:"zoomWa,omitempty"`
	ZoomTG          int    `json:"zoomTg,omitempty"`
	NotifyWA        *bool  `json:"notifyWa,omitempty"`
	NotifyTG        *bool  `json:"notifyTg,omitempty"`
	TelegramVersion string `json:"telegramVersion,omitempty"`

	NotifyMode     string      `json:"notifyMode"` // toast | attention | both
	AutoUpdate     bool        `json:"autoUpdate"`
	SkippedVersion string      `json:"skippedVersion"`
	BlurMessages   bool        `json:"blurMessages"`
	BlurPreviews   bool        `json:"blurPreviews"`
	BlurNames      bool        `json:"blurNames"`
	BlurPhotos     bool        `json:"blurPhotos"`
	BlurMedia      bool        `json:"blurMedia"`
	Badge          bool        `json:"badge"`       // unread count on the taskbar button
	DownloadDir    string      `json:"downloadDir"` // "" = the Downloads folder
	DownloadAsk    bool        `json:"downloadAsk"` // Save As for every download
	LockEnabled    bool        `json:"lockEnabled"`
	LockType       string      `json:"lockType"` // pin | password
	LockBiometric  bool        `json:"lockBiometric"`
	LockHash       string      `json:"lockHash"`  // PBKDF2-HMAC-SHA256 of the PIN, hex
	LockSalt       string      `json:"lockSalt"`  // hex
	LockAfter      int         `json:"lockAfter"` // minutes in the background; 0 = only on start
	LockFails      int         `json:"lockFails"`
	LockUntil      int64       `json:"lockUntil"` // unix seconds; no tries before this
	Window         windowState `json:"window"`
}

func defaultConfig() config {
	return config{
		Active:       "wa",
		Theme:        "system",
		CloseAction:  "tray",
		ReleaseMedia: true,
		NotifyMode:   "toast",
		AutoUpdate:   true,
		LockAfter:    5,
		Badge:        true,
	}
}

func appDataDir() string {
	dir, err := os.UserConfigDir()
	if err != nil || dir == "" {
		dir = os.Getenv("APPDATA")
	}
	return filepath.Join(dir, appName)
}

func configPath() string { return filepath.Join(appDataDir(), "config.json") }

func loadConfig() config {
	c := defaultConfig()
	hasAccounts := false
	if b, err := os.ReadFile(configPath()); err == nil {
		// Tolerate a UTF-8 BOM (added by some editors); json.Unmarshal rejects it
		// and every setting would silently fall back to its default.
		b = bytes.TrimPrefix(b, []byte{0xEF, 0xBB, 0xBF})
		_ = json.Unmarshal(b, &c)
		var keys map[string]json.RawMessage
		if json.Unmarshal(b, &keys) == nil {
			_, hasAccounts = keys["accounts"]
		}
	}
	if !hasAccounts {
		c.Accounts = legacyAccounts(c)
	}
	c.ZoomWA, c.ZoomTG, c.NotifyWA, c.NotifyTG, c.TelegramVersion = 0, 0, nil, nil, ""
	c.Accounts = cleanAccounts(c.Accounts)
	if c.findAccount(c.Active) < 0 {
		c.Active = ""
		if len(c.Accounts) > 0 {
			c.Active = c.Accounts[0].ID
		}
	}
	if c.Theme != "light" && c.Theme != "dark" {
		c.Theme = "system"
	}
	if c.CloseAction != "quit" {
		c.CloseAction = "tray"
	}
	if c.LockAfter != 0 && c.LockAfter != 1 && c.LockAfter != 5 && c.LockAfter != 15 {
		c.LockAfter = 5
	}
	if c.LockType != "password" {
		c.LockType = "pin"
	}
	if c.LockEnabled && c.LockHash == "" {
		c.LockEnabled = false
	}
	if c.NotifyMode != "attention" && c.NotifyMode != "both" {
		c.NotifyMode = "toast"
	}
	c.Autostart = autostartEnabled()
	return c
}

// legacyAccounts turns the WhatsApp and Telegram of Twincxt 1.2 (or a fresh
// install) into the first two accounts, in the default profile so their
// logins are kept.
func legacyAccounts(c config) []account {
	on := func(p *bool) bool { return p == nil || *p }
	zoom := func(z int) int {
		if z == 0 {
			return 100
		}
		return clampZoom(z)
	}
	tg := c.TelegramVersion
	if tg != "k" {
		tg = "a"
	}
	return []account{
		{ID: "wa", Type: "wa", Zoom: zoom(c.ZoomWA), Notify: on(c.NotifyWA), Preview: true, Badge: true, TgVersion: "a"},
		{ID: "tg", Type: "tg", Zoom: zoom(c.ZoomTG), Notify: on(c.NotifyTG), Preview: true, Badge: true, TgVersion: tg},
	}
}

var (
	accountIDRe = regexp.MustCompile(`^[a-z0-9]{1,16}$`)
	profileRe   = regexp.MustCompile(`^tw-[a-z0-9]{1,16}$`)
)

// cleanAccounts drops broken entries and keeps every account's logins apart:
// two accounts of one service never share a profile.
func cleanAccounts(in []account) []account {
	out := []account{}
	seen := map[string]bool{}
	sharedType := map[string]bool{} // services already living in the default profile
	for _, a := range in {
		if len(out) >= maxAccounts || (a.Type != "wa" && a.Type != "tg") || !accountIDRe.MatchString(a.ID) || seen[a.ID] {
			continue
		}
		seen[a.ID] = true
		a.Zoom = clampZoom(a.Zoom)
		if a.TgVersion != "k" {
			a.TgVersion = "a"
		}
		a.Name = cleanName(a.Name)
		if a.Profile != "" && !profileRe.MatchString(a.Profile) {
			a.Profile = "tw-" + a.ID
		}
		if a.Profile == "" {
			if sharedType[a.Type] {
				a.Profile = "tw-" + a.ID
			} else {
				sharedType[a.Type] = true
			}
		}
		out = append(out, a)
	}
	return out
}

func cleanName(s string) string {
	s = strings.Join(strings.Fields(s), " ")
	if r := []rune(s); len(r) > 24 {
		s = strings.TrimSpace(string(r[:24]))
	}
	return s
}

func (c *config) findAccount(id string) int {
	for i := range c.Accounts {
		if c.Accounts[i].ID == id && id != "" {
			return i
		}
	}
	return -1
}

// newAccountID returns an unused id like "a3f9c1".
func (c *config) newAccountID() string {
	for {
		b := make([]byte, 3)
		_, _ = rand.Read(b)
		id := "a" + hex.EncodeToString(b)
		if c.findAccount(id) < 0 {
			return id
		}
	}
}

// removeUnusedProfiles deletes the WebView2 profiles of removed accounts. It
// runs before WebView2 starts, when no profile is in use.
func removeUnusedProfiles(dataDir string, accounts []account) {
	used := map[string]bool{}
	for _, a := range accounts {
		used[strings.ToLower(a.Profile)] = true
	}
	entries, err := os.ReadDir(filepath.Join(dataDir, "EBWebView"))
	if err != nil {
		return
	}
	for _, e := range entries {
		// WebView2 keeps profile "tw-a1" in EBWebView\WV2Profile_tw-a1.
		name := strings.TrimPrefix(strings.ToLower(e.Name()), "wv2profile_")
		if e.IsDir() && name != strings.ToLower(e.Name()) && profileRe.MatchString(name) && !used[name] {
			debugLog("profile: removing " + e.Name() + " (account removed)")
			_ = os.RemoveAll(filepath.Join(dataDir, "EBWebView", e.Name()))
		}
	}
}

func clampZoom(z int) int {
	if z < 50 || z > 200 {
		return 100
	}
	return z
}

func (c config) save() {
	_ = os.MkdirAll(appDataDir(), 0o755)
	b, _ := json.MarshalIndent(c, "", "  ")
	tmp := configPath() + ".tmp"
	if os.WriteFile(tmp, b, 0o644) == nil {
		_ = os.Rename(tmp, configPath())
	}
}

// ---- autostart (HKCU\...\Run) ------------------------------------------------

const runKey = `Software\Microsoft\Windows\CurrentVersion\Run`

func autostartCommand() string {
	exe, _ := os.Executable()
	return `"` + exe + `" --autostart`
}

func autostartEnabled() bool {
	var buf [1024]uint16
	size := uint32(len(buf) * 2)
	r, _, _ := pRegGetValue.Call(HKEY_CURRENT_USER, utf16ptr(runKey), utf16ptr(appName),
		RRF_RT_REG_SZ, 0, uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&size)))
	return r == 0
}

func setAutostart(on bool) {
	if !on {
		pRegDeleteKeyValue.Call(HKEY_CURRENT_USER, utf16ptr(runKey), utf16ptr(appName))
		return
	}
	cmd := autostartCommand()
	data := utf16(cmd)
	size := uintptr((len(cmd) + 1) * 2)
	pRegSetKeyValue.Call(HKEY_CURRENT_USER, utf16ptr(runKey), utf16ptr(appName), REG_SZ,
		uintptr(unsafe.Pointer(data)), size)
}

// migrateLegacyProfile moves the WebView2 profile of the old single-app
// "WhatsApp Desktop" build so the existing WhatsApp login keeps working.
func migrateLegacyProfile(dataDir string) {
	if _, err := os.Stat(dataDir); err == nil {
		return
	}
	legacy := filepath.Join(filepath.Dir(appDataDir()), "WhatsAppDesktopLight", "UserData")
	if _, err := os.Stat(legacy); err != nil {
		return
	}
	_ = os.MkdirAll(filepath.Dir(dataDir), 0o755)
	_ = os.Rename(legacy, dataDir)
}
