package tray

import (
	"fmt"
	"os"
	"os/exec"
	"slices"
	"time"
)

// Icon is what the tray icon says at a glance.
type Icon int

const (
	IconRunning Icon = iota
	IconWarning
	IconBusy
	IconStopped
)

// ItemID names a line of the menu.
type ItemID int

const (
	ItemHeader ItemID = iota
	ItemDetail
	ItemStart
	ItemStop
	ItemRestart
	ItemRebuild
	ItemDashboard
	ItemPublicURL
	ItemLogs
	ItemAutoStart
	ItemLogin
	ItemQuit
)

// Item is a line of the menu.
type Item struct {
	ID      ItemID
	Title   string
	Enabled bool
	Checked bool
	Hidden  bool
	// Separated draws a line above it.
	Separated bool
}

// View is all there is to see. Its items are always the same ones, in the same order.
type View struct {
	Icon    Icon
	Tooltip string
	Items   []Item
}

// UI is the tray icon, and what the menu opens. The controller calls it from the scheduler; Alert must
// not wait for the user.
type UI interface {
	Render(View)
	Alert(title, text string)
	Open(target string) error
	Exit()
}

// Login is whether Windows starts the app with the session.
type Login interface {
	Enabled() bool
	SetEnabled(bool) error
}

// System is what the controller needs from the operating system.
type System interface {
	Launcher
	Login
	// Command prepares a program that shows no window.
	Command(path string, args ...string) *exec.Cmd
	KillTree(pid int) error
}

// Controller ties the server, its health and the build to the menu.
type Controller struct {
	settings   *Settings
	sched      Scheduler
	ui         UI
	login      Login
	log        Log
	supervisor *Supervisor
	health     *Health
	builder    *Builder
	rendered   *View
	quitting   bool
}

// NewController renders a first view; Launch starts the work.
func NewController(settings *Settings, sched Scheduler, ui UI, system System) *Controller {
	c := &Controller{
		settings: settings, sched: sched, ui: ui, login: system, log: Log{settings.LogPath()},
		supervisor: NewSupervisor(settings, sched, system),
		health:     NewHealth(settings.HealthURL(), sched),
	}
	c.builder = NewBuilder(c.log, sched, func() (*exec.Cmd, error) {
		npm, err := settings.Npm()
		if err != nil {
			return nil, err
		}
		cmd := system.Command(npm, "run", "build")
		cmd.Dir = settings.RepoPath
		cmd.Env = settings.ChildEnv(os.Environ())
		return cmd, nil
	}, system.KillTree)

	c.supervisor.OnChange = func() {
		if c.supervisor.IsRunning() {
			c.health.Check(nil)
		} else {
			c.health.Reset()
		}
		c.refresh()
	}
	c.health.OnCheck = c.refresh
	c.builder.OnChange = c.refresh
	return c
}

// Launch takes back a server left running, or starts one if the settings say so and the port is free.
func (c *Controller) Launch() {
	c.sched.Post(func() {
		c.refresh()
		c.supervisor.AdoptLeftover()
		c.health.Start(func() {
			if c.settings.StartServerOnLaunch && c.health.Status() == "" && !c.supervisor.IsRunning() && !c.quitting {
				c.start()
			}
		})
	})
}

// Click does what a line of the menu says.
func (c *Controller) Click(id ItemID) {
	c.sched.Post(func() { c.click(id) })
}

func (c *Controller) click(id ItemID) {
	// The menu may have been open while things changed.
	if item := c.view().Items[id]; c.quitting || !item.Enabled || item.Hidden {
		return
	}
	switch id {
	case ItemStart:
		c.start()
	case ItemStop:
		c.supervisor.Stop(nil)
	case ItemRestart:
		if c.settings.IsBuilt() {
			c.supervisor.Restart()
		} else {
			c.rebuildAndRestart()
		}
	case ItemRebuild:
		c.rebuildAndRestart()
	case ItemDashboard:
		c.open(c.settings.DashboardURL())
	case ItemPublicURL:
		c.open(c.settings.PublicURL())
	case ItemLogs:
		// There may be no log yet.
		if file, err := c.log.Open(); err == nil {
			file.Close()
		}
		c.open(c.settings.LogPath())
	case ItemAutoStart:
		if err := c.settings.SetStartServerOnLaunch(!c.settings.StartServerOnLaunch); err != nil {
			c.ui.Alert("Could not save the settings", err.Error())
		}
		c.refresh()
	case ItemLogin:
		if err := c.login.SetEnabled(!c.login.Enabled()); err != nil {
			c.ui.Alert("Could not change Open at Login", err.Error())
		}
		c.refresh()
	case ItemQuit:
		c.Quit(c.ui.Exit)
	}
}

func (c *Controller) start() {
	if c.settings.IsBuilt() {
		c.supervisor.Start()
	} else {
		c.rebuildAndRestart()
	}
}

// rebuildAndRestart leaves the running server serving during the build, and only restarts it once the
// build succeeds.
func (c *Controller) rebuildAndRestart() {
	c.builder.Build(func(ok bool, tail string) {
		switch {
		case c.quitting:
		case ok:
			c.supervisor.Restart()
		default:
			c.ui.Alert("Build failed", tail)
		}
	})
}

func (c *Controller) open(target string) {
	if err := c.ui.Open(target); err != nil {
		c.ui.Alert("Could not open "+target, err.Error())
	}
}

// quitTimeout leaves a second after the server is killed, past which the app goes anyway.
const quitTimeout = stopGrace + time.Second

// Quit stops the server the app runs, then calls then once. It must run on the scheduler.
func (c *Controller) Quit(then func()) {
	c.quitting = true
	c.builder.Cancel()
	called := false
	once := func() {
		if !called {
			called = true
			then()
		}
	}
	c.sched.After(quitTimeout, once)
	c.supervisor.Stop(once)
}

// QuitAndWait is Quit for a caller that must not return before the server is gone (the end of the
// Windows session). It must not run on the scheduler.
func (c *Controller) QuitAndWait() {
	done := make(chan struct{})
	c.sched.Post(func() { c.Quit(func() { close(done) }) })
	<-done
}

func (c *Controller) refresh() {
	view := c.view()
	if c.rendered != nil && c.rendered.Icon == view.Icon && c.rendered.Tooltip == view.Tooltip &&
		slices.Equal(c.rendered.Items, view.Items) {
		return
	}
	c.rendered = &view
	c.ui.Render(view)
}

// state is the text of the menu's first line and the icon that goes with it. external says whether
// something the app did not start answers on the port.
func (c *Controller) state() (text string, icon Icon, external bool) {
	building := c.builder.IsBuilding()
	health := c.health.Status()
	switch phase := c.supervisor.Phase(); {
	case building && !c.supervisor.IsRunning():
		return "Building…", IconBusy, false
	case phase == Stopping:
		text, icon = "Stopping…", IconBusy
	case phase == Running && health == "":
		text, icon = "Starting…", IconBusy
	case phase == Running:
		text, icon = "Running · "+health, IconRunning
		if health != "HEALTHY" {
			icon = IconWarning
		}
	case phase == WaitingToRestart:
		text, icon = "Crashed, restarting…", IconWarning
	case phase == Crashed:
		text, icon = "Crashed, see the logs", IconWarning
	case health != "":
		text, icon, external = "Running (external) · "+health, IconRunning, true
	default:
		text, icon = "Stopped", IconStopped
	}
	if building {
		text += " · building…"
	}
	return text, icon, external
}

func (c *Controller) view() View {
	text, icon, external := c.state()
	phase := c.supervisor.Phase()
	title := "WING MCP · " + text
	pid := c.supervisor.PID()
	canStop := c.supervisor.IsRunning() || phase == WaitingToRestart
	canStart := !c.builder.IsBuilding() && phase != Stopping && !external
	return View{Icon: icon, Tooltip: title, Items: []Item{
		{ID: ItemHeader, Title: title},
		{ID: ItemDetail, Title: fmt.Sprintf("pid %d · port %d", pid, c.settings.Port), Hidden: pid == 0},
		{ID: ItemStart, Title: "Start", Enabled: canStart, Hidden: canStop, Separated: true},
		{ID: ItemStop, Title: "Stop", Enabled: phase != Stopping, Hidden: !canStop},
		{ID: ItemRestart, Title: "Restart", Enabled: canStart},
		{ID: ItemRebuild, Title: "Rebuild & Restart", Enabled: canStart},
		{ID: ItemDashboard, Title: "Open Dashboard", Enabled: true, Separated: true},
		{ID: ItemPublicURL, Title: "Open Public URL", Enabled: true, Hidden: c.settings.PublicURL() == ""},
		{ID: ItemLogs, Title: "Show Logs", Enabled: true},
		{ID: ItemAutoStart, Title: "Start Server When App Opens", Enabled: true, Checked: c.settings.StartServerOnLaunch, Separated: true},
		{ID: ItemLogin, Title: "Open at Login", Enabled: true, Checked: c.login.Enabled()},
		{ID: ItemQuit, Title: "Quit (stops the server)", Enabled: true, Separated: true},
	}}
}
