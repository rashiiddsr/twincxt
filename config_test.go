//go:build windows

package main

import (
	"os"
	"path/filepath"
	"testing"
)

func withConfig(t *testing.T, json string) config {
	t.Helper()
	dir := t.TempDir()
	t.Setenv("APPDATA", dir)
	if json != "" {
		_ = os.MkdirAll(filepath.Join(dir, appName), 0o755)
		if err := os.WriteFile(filepath.Join(dir, appName, "config.json"), []byte(json), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return loadConfig()
}

// Settings of Twincxt 1.2 become the first two accounts, in the default
// profile, so nobody is signed out by the update.
func TestMigrateFrom12(t *testing.T) {
	c := withConfig(t, `{"active":"tg","zoomWa":125,"zoomTg":90,"notifyWa":true,"notifyTg":false,"telegramVersion":"k"}`)
	if len(c.Accounts) != 2 || c.Active != "tg" {
		t.Fatalf("accounts %+v active %q", c.Accounts, c.Active)
	}
	wa, tg := c.Accounts[0], c.Accounts[1]
	if wa.ID != "wa" || wa.Type != "wa" || wa.Profile != "" || wa.Zoom != 125 || !wa.Notify || !wa.Preview || !wa.Badge {
		t.Errorf("wa = %+v", wa)
	}
	if tg.ID != "tg" || tg.Type != "tg" || tg.Profile != "" || tg.Zoom != 90 || tg.Notify || tg.TgVersion != "k" {
		t.Errorf("tg = %+v", tg)
	}
	if c.ZoomWA != 0 || c.NotifyTG != nil || c.TelegramVersion != "" {
		t.Errorf("legacy fields kept: %+v", c)
	}
	if !c.ReleaseMedia {
		t.Error("releaseMedia should default to on")
	}
}

func TestFreshInstall(t *testing.T) {
	c := withConfig(t, "")
	if len(c.Accounts) != 2 || c.Active != "wa" {
		t.Fatalf("accounts %+v active %q", c.Accounts, c.Active)
	}
}

func TestNoAccountsStaysEmpty(t *testing.T) {
	c := withConfig(t, `{"active":"wa","accounts":[]}`)
	if len(c.Accounts) != 0 || c.Active != "" {
		t.Fatalf("accounts %+v active %q", c.Accounts, c.Active)
	}
}

func TestCleanAccounts(t *testing.T) {
	c := withConfig(t, `{"active":"zz","accounts":[
		{"id":"wa","type":"wa"},
		{"id":"b1","type":"wa"},
		{"id":"wa","type":"tg"},
		{"id":"BAD!","type":"wa"},
		{"id":"x1","type":"signal"},
		{"id":"c1","type":"tg","profile":"../evil","zoom":999,"tgVersion":"z","name":"  a   very long name that keeps on going  "},
		{"id":"c2","type":"wa"},{"id":"c3","type":"wa"},{"id":"c4","type":"wa"}]}`)
	if len(c.Accounts) != maxAccounts {
		t.Fatalf("want %d accounts, got %+v", maxAccounts, c.Accounts)
	}
	if c.Active != "wa" {
		t.Errorf("active %q", c.Active)
	}
	if c.Accounts[0].Profile != "" || c.Accounts[1].Profile != "tw-b1" {
		t.Errorf("two WhatsApp accounts must not share a profile: %+v", c.Accounts[:2])
	}
	c1 := c.Accounts[2]
	if c1.Profile != "tw-c1" || c1.Zoom != 100 || c1.TgVersion != "a" || c1.Name != "a very long name that ke" {
		t.Errorf("c1 = %+v", c1)
	}
	if !c1.Notify || !c1.Preview || !c1.Badge {
		t.Errorf("missing booleans must default to on: %+v", c1)
	}
}

func TestLabel(t *testing.T) {
	a := &app{cfg: config{Accounts: []account{
		{ID: "wa", Type: "wa"}, {ID: "a1", Type: "wa", Name: "Work"}, {ID: "a2", Type: "wa"}, {ID: "tg", Type: "tg"},
	}}}
	want := []string{"WhatsApp 1", "Work", "WhatsApp 2", "Telegram"}
	for i := range a.cfg.Accounts {
		if got := a.label(&a.cfg.Accounts[i]); got != want[i] {
			t.Errorf("label %d = %q, want %q", i, got, want[i])
		}
	}
}

func TestMenuItems(t *testing.T) {
	for name, link := range map[string]string{"copy": "", "copyImage": "blob:x", "copyLinkLocation": "https://example.com"} {
		if !keepMenuItem(name, link) {
			t.Errorf("%s should stay", name)
		}
	}
	for name, link := range map[string]string{"copyImageLocation": "", "copyLinkLocation": "blob:https://web.whatsapp.com/1",
		"saveImageAs": "", "openLinkInNewWindow": "https://x", "print": "", "back": ""} {
		if keepMenuItem(name, link) {
			t.Errorf("%s (%s) should go", name, link)
		}
	}
}
