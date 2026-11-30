//go:build windows

package main

// Accounts: up to five WhatsApp / Telegram accounts, one sidebar button and
// one WebView each. Every account added in Twincxt 1.3 lives in its own
// WebView2 profile ("tw-<id>"), so two WhatsApp accounts are signed in
// separately. The first WhatsApp and Telegram keep the default profile they
// had in 1.2, so updating does not sign anyone out.

import (
	"encoding/json"
	"strconv"
)

var serviceNames = map[string]string{"wa": "WhatsApp", "tg": "Telegram"}

// account returns the saved settings of an account (nil if there is none).
// The pointer is valid until the account list changes.
func (a *app) account(id string) *account {
	if i := a.cfg.findAccount(id); i >= 0 {
		return &a.cfg.Accounts[i]
	}
	return nil
}

func (a *app) firstOfType(typ string) *service {
	for _, acc := range a.cfg.Accounts {
		if acc.Type == typ {
			return a.svc(acc.ID)
		}
	}
	return nil
}

func (a *app) countOfType(typ string) int {
	n := 0
	for _, acc := range a.cfg.Accounts {
		if acc.Type == typ {
			n++
		}
	}
	return n
}

// label is the name shown for an account: its own name, else the service
// name, numbered when several accounts of that service have no name. Same
// rule as label() in ui/shell.html.
func (a *app) label(acc *account) string {
	if acc.Name != "" {
		return acc.Name
	}
	n, pos := 0, 0
	for _, x := range a.cfg.Accounts {
		if x.Type == acc.Type && x.Name == "" {
			n++
			if x.ID == acc.ID {
				pos = n
			}
		}
	}
	if n > 1 {
		return serviceNames[acc.Type] + " " + strconv.Itoa(pos)
	}
	return serviceNames[acc.Type]
}

// nextAccount is the account after (dir 1) or before (dir -1) the active one.
func (a *app) nextAccount(dir int) string {
	n := len(a.cfg.Accounts)
	if n == 0 {
		return ""
	}
	i := a.cfg.findAccount(a.cfg.Active)
	if i < 0 {
		return a.cfg.Accounts[0].ID
	}
	return a.cfg.Accounts[((i+dir)%n+n)%n].ID
}

func (a *app) serviceURL(id string) string {
	acc := a.account(id)
	if acc != nil && acc.Type == "tg" {
		return "https://web.telegram.org/" + acc.TgVersion + "/"
	}
	return "https://web.whatsapp.com/"
}

// startService creates an account's WebView in its profile.
func (a *app) startService(s *service) {
	if a.env == nil || s == nil {
		return
	}
	a.env.createController(s.host, s.profile, func(wv *webView) {
		if wv == nil {
			return
		}
		if a.quitting || a.svc(s.id) != s {
			// Removed (or quitting) while the WebView was being created.
			wv.Close()
			wv.Release()
			return
		}
		a.setupService(s, wv)
	})
}

// onAccountMessage handles the shell's "account" messages (see the host
// protocol at the top of the script in ui/shell.html).
func (a *app) onAccountMessage(data json.RawMessage) {
	var m struct {
		Op    string          `json:"op"`
		ID    string          `json:"id"`
		Type  string          `json:"type"`
		Name  string          `json:"name"`
		Key   string          `json:"key"`
		Dir   int             `json:"dir"`
		Value json.RawMessage `json:"value"`
	}
	if json.Unmarshal(data, &m) != nil || a.locked || a.appLocked {
		return
	}
	switch m.Op {
	case "add":
		a.addAccount(m.Type, m.Name)
	case "remove":
		a.removeAccount(m.ID)
	case "move":
		a.moveAccount(m.ID, m.Dir)
	case "set":
		a.setAccountOption(m.ID, m.Key, m.Value)
	}
}

func (a *app) addAccount(typ, name string) {
	if (typ != "wa" && typ != "tg") || len(a.cfg.Accounts) >= maxAccounts {
		return
	}
	acc := account{ID: a.cfg.newAccountID(), Type: typ, Name: cleanName(name), Zoom: 100,
		Notify: true, Preview: true, Badge: true, TgVersion: "a"}
	acc.Profile = "tw-" + acc.ID
	if !a.env.profiles() {
		// An old WebView2 runtime has only the default profile: one account
		// per service then.
		if a.countOfType(typ) > 0 {
			return
		}
		acc.Profile = ""
	}
	a.cfg.Accounts = append(a.cfg.Accounts, acc)
	s := &service{id: acc.ID, typ: typ, profile: acc.Profile, host: a.createHost()}
	a.svcs[acc.ID] = s
	debugLog("account: added " + acc.ID + " (" + typ + ", profile " + acc.Profile + ")")
	a.startService(s)
	a.cfg.Active = acc.ID
	a.settings = false
	a.cfg.save()
	a.layout()
	a.pushState()
	a.applyStrip()
	a.focusActive()
	a.updateTray()
}

// removeAccount signs the account out (its site data is deleted), closes its
// WebView and call windows and forgets it. A profile of its own is deleted
// from disk on the next start, when WebView2 no longer holds it.
func (a *app) removeAccount(id string) {
	i := a.cfg.findAccount(id)
	s := a.svc(id)
	if i < 0 || s == nil {
		return
	}
	debugLog("account: removing " + id)
	a.cfg.Accounts = append(a.cfg.Accounts[:i], a.cfg.Accounts[i+1:]...)
	if a.cfg.Active == id {
		a.cfg.Active = ""
		if n := len(a.cfg.Accounts); n > 0 {
			if i >= n {
				i = n - 1
			}
			a.cfg.Active = a.cfg.Accounts[i].ID
		}
	}
	delete(a.svcs, id)
	if a.fullSvc == id {
		a.fullSvc = ""
	}
	for h, p := range a.popups {
		if p.svc == id {
			p.closing = true
			pDestroyWindow.Call(h)
		}
	}
	if !a.profileInUse(s.profile) {
		if sp := a.spares[s.profile]; sp != nil {
			delete(a.spares, s.profile)
			a.ui(func() {
				sp.wv.Close()
				sp.wv.Release()
				pDestroyWindow.Call(sp.hwnd)
			})
		}
	}
	pShowWindow.Call(s.host, SW_HIDE)
	// The WebView is closed from the message loop, never inside one of its
	// own callbacks (the sign-out completes in one): releasing it there
	// freed it under WebView2's feet and crashed Twincxt.
	finish := func() {
		a.ui(func() {
			if s.wv != nil {
				s.wv.Close()
				s.wv.Release()
				s.wv = nil
			}
			pDestroyWindow.Call(s.host)
			debugLog("account: " + s.id + " closed")
		})
	}
	if s.wv != nil {
		a.signOut(s, finish)
	} else {
		finish()
	}
	a.cfg.save()
	a.layout()
	a.pushState()
	a.applyStrip()
	a.updateBadge()
	a.updateTray()
}

// testAccountsTimer drives the TWINCXT_TEST_ACCOUNTS=1 test hook: a WhatsApp
// account (with its own profile and call window) is added, then removed
// again, and the counts are logged.
const testAccountsTimer = 7

var testAccountsAdded string

func (a *app) testAccountsStep() {
	if testAccountsAdded == "" {
		a.addAccount("wa", "Test")
		testAccountsAdded = a.cfg.Active
		debugLog("test: accounts after add = " + strconv.Itoa(len(a.cfg.Accounts)))
		return
	}
	pKillTimer.Call(a.hwnd, testAccountsTimer)
	a.removeAccount(testAccountsAdded)
	debugLog("test: accounts after remove = " + strconv.Itoa(len(a.cfg.Accounts)))
}

func (a *app) moveAccount(id string, dir int) {
	i := a.cfg.findAccount(id)
	j := i + dir
	if i < 0 || (dir != 1 && dir != -1) || j < 0 || j >= len(a.cfg.Accounts) {
		return
	}
	a.cfg.Accounts[i], a.cfg.Accounts[j] = a.cfg.Accounts[j], a.cfg.Accounts[i]
	a.cfg.save()
	a.pushState()
}

func (a *app) setAccountOption(id, key string, raw json.RawMessage) {
	acc := a.account(id)
	if acc == nil {
		return
	}
	var b bool
	var str string
	_ = json.Unmarshal(raw, &b)
	_ = json.Unmarshal(raw, &str)
	switch key {
	case "name":
		acc.Name = cleanName(str)
		a.updateTray()
	case "notify":
		acc.Notify = b
	case "preview":
		acc.Preview = b
	case "badge":
		acc.Badge = b
		a.badgeShown = -1
		a.updateBadge()
	case "tgVersion":
		if acc.Type == "tg" && (str == "a" || str == "k") && str != acc.TgVersion {
			acc.TgVersion = str
			if s := a.svc(id); s != nil && s.wv != nil {
				s.wv.Navigate(a.serviceURL(id))
			}
		}
	}
	a.cfg.save()
	a.pushState()
}
