// WingMCPTray is the Windows tray app that runs this checkout's server and keeps it running. See README.md.
package main

import (
	"log"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"

	"fyne.io/systray"
	"github.com/bawaaaaah/wing-mcp-server/windows/internal/icon"
	"github.com/bawaaaaah/wing-mcp-server/windows/internal/tray"
	"github.com/bawaaaaah/wing-mcp-server/windows/internal/winos"
)

const appTitle = "WING MCP"

// bakedRepo is the checkout's path, given at build time: -ldflags "-X 'main.bakedRepo=C:/...'".
var bakedRepo string

func main() {
	winos.Init()
	if !winos.FirstInstance() {
		return
	}
	exe, err := os.Executable()
	if err != nil {
		fatal(err)
	}
	configDir, err := os.UserConfigDir()
	if err != nil {
		fatal(err)
	}
	settings, err := tray.LoadSettings(tray.Origin{ExeDir: filepath.Dir(exe), ConfigDir: configDir, BakedRepo: bakedRepo})
	if err == nil {
		err = settings.CheckRepo()
	}
	if err != nil {
		fatal(err)
	}
	log.SetFlags(0)
	log.SetOutput(logWriter{tray.Log{Path: settings.LogPath()}})

	// The tray wants the main thread; the rest runs on the loop.
	ui := &trayUI{items: map[tray.ItemID]*menuLine{}}
	var controller atomic.Pointer[tray.Controller]
	systray.Run(func() {
		c := tray.NewController(&settings, tray.NewLoop(), ui, winos.System{ExePath: exe})
		ui.click = c.Click
		controller.Store(c)
		c.Launch()
	}, func() {
		// Quit has already stopped the server. The end of the Windows session comes straight here.
		if c := controller.Load(); c != nil && !ui.exiting.Load() {
			c.QuitAndWait()
		}
	})
}

func fatal(err error) {
	winos.Alert(appTitle, err.Error())
	os.Exit(1)
}

// logWriter sends what the tray library has to say to the server's log: there is no console.
type logWriter struct{ log tray.Log }

func (w logWriter) Write(line []byte) (int, error) {
	w.log.Printf("%s", strings.TrimSpace(string(line)))
	return len(line), nil
}

// trayUI draws the controller's views with systray.
type trayUI struct {
	click func(tray.ItemID)
	icon  []byte
	items map[tray.ItemID]*menuLine
	// exiting is set once the controller is done.
	exiting atomic.Bool
}

type menuLine struct {
	shown tray.Item
	entry *systray.MenuItem
}

var icons = map[tray.Icon][]byte{
	tray.IconRunning: icon.ICO(icon.Faders, icon.Green),
	tray.IconWarning: icon.ICO(icon.Warning, icon.Amber),
	tray.IconBusy:    icon.ICO(icon.Busy, icon.Blue),
	tray.IconStopped: icon.ICO(icon.Faders, icon.Grey),
}

// Render only touches what changed, since the menu may be open.
func (u *trayUI) Render(view tray.View) {
	if wanted := icons[view.Icon]; len(u.icon) == 0 || &u.icon[0] != &wanted[0] {
		u.icon = wanted
		systray.SetIcon(wanted)
	}
	systray.SetTooltip(view.Tooltip)
	for _, item := range view.Items {
		line := u.items[item.ID]
		if line == nil {
			line = u.add(item)
			u.items[item.ID] = line
		}
		line.update(item)
	}
}

func (u *trayUI) add(item tray.Item) *menuLine {
	if item.Separated {
		systray.AddSeparator()
	}
	entry := systray.AddMenuItem(menuText(item.Title), "")
	go func() {
		for range entry.ClickedCh {
			u.click(item.ID)
		}
	}()
	return &menuLine{shown: tray.Item{ID: item.ID, Title: item.Title, Enabled: true, Separated: item.Separated}, entry: entry}
}

func (l *menuLine) update(item tray.Item) {
	if l.shown == item {
		return
	}
	if item.Hidden {
		// Any other change of a hidden line would show it again.
		if !l.shown.Hidden {
			l.entry.Hide()
			l.shown.Hidden = true
		}
		return
	}
	if l.shown.Title != item.Title {
		l.entry.SetTitle(menuText(item.Title))
	}
	if l.shown.Enabled != item.Enabled {
		if item.Enabled {
			l.entry.Enable()
		} else {
			l.entry.Disable()
		}
	}
	if l.shown.Checked != item.Checked {
		if item.Checked {
			l.entry.Check()
		} else {
			l.entry.Uncheck()
		}
	}
	if l.shown.Hidden {
		l.entry.Show()
	}
	l.shown = item
}

// menuText keeps Windows from reading an & as the mark of a keyboard shortcut.
func menuText(title string) string {
	if runtime.GOOS == "windows" {
		return strings.ReplaceAll(title, "&", "&&")
	}
	return title
}

// Alert does not wait, so that the server is still looked after while the message shows.
func (u *trayUI) Alert(title, text string) { go winos.Alert(appTitle+" · "+title, text) }

func (u *trayUI) Open(target string) error { return winos.Open(target) }

func (u *trayUI) Exit() {
	u.exiting.Store(true)
	systray.Quit()
}
