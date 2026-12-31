//go:build !windows

package tray

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// fakeSystem runs fake servers, and real programs for the build.
type fakeSystem struct {
	fakeLauncher
	login bool
}

func (s *fakeSystem) Enabled() bool { return s.login }

func (s *fakeSystem) SetEnabled(on bool) error {
	s.login = on
	return nil
}

func (s *fakeSystem) Command(path string, args ...string) *exec.Cmd {
	cmd := exec.Command(path, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	return cmd
}

func (s *fakeSystem) KillTree(pid int) error { return syscall.Kill(-pid, syscall.SIGKILL) }

type fakeUI struct {
	mu     sync.Mutex
	view   View
	alerts []string
	opened []string
	exits  int
}

func (u *fakeUI) with(f func()) {
	u.mu.Lock()
	defer u.mu.Unlock()
	f()
}

func (u *fakeUI) Render(view View) { u.with(func() { u.view = view }) }
func (u *fakeUI) Alert(title, text string) {
	u.with(func() { u.alerts = append(u.alerts, title+": "+text) })
}
func (u *fakeUI) Exit() { u.with(func() { u.exits++ }) }
func (u *fakeUI) Open(target string) error {
	u.with(func() { u.opened = append(u.opened, target) })
	return nil
}

type app struct {
	*Controller
	t        *testing.T
	ui       *fakeUI
	system   *fakeSystem
	settings *Settings
	// answer is what /health answers; nothing when it is empty.
	answer atomic.Value
}

// newApp is the whole app on a real loop, with a health check that answers what the test wants.
func newApp(t *testing.T) *app {
	a := &app{t: t, ui: &fakeUI{}, system: &fakeSystem{}, settings: newCheckout(t)}
	a.answer.Store("")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if answer := a.answer.Load().(string); r.URL.Path == "/health" && answer != "" {
			_, _ = w.Write([]byte(answer))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	t.Cleanup(server.Close)
	address, _ := url.Parse(server.URL)
	a.settings.Port, _ = strconv.Atoi(address.Port())
	a.Controller = NewController(a.settings, NewLoop(), a.ui, a.system)
	return a
}

func (a *app) npm(script string) {
	write(a.t, filepath.Join(a.settings.RepoPath, "node", "npm"), "#!/bin/sh\n"+script)
}

func (a *app) waitFor(what string, ok func() bool) {
	a.t.Helper()
	for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
		done := make(chan bool)
		a.sched.Post(func() { a.ui.with(func() { done <- ok() }) })
		if <-done {
			return
		}
	}
	a.t.Fatalf("still waiting for %s; the view is %+v", what, a.ui.view)
}

func (a *app) waitForTitle(title string) {
	a.t.Helper()
	a.waitFor(title, func() bool { return a.ui.view.Tooltip == "WING MCP · "+title })
}

func (a *app) item(id ItemID) (item Item) {
	a.ui.with(func() { item = a.ui.view.Items[id] })
	return item
}

const healthy = `{"status":"HEALTHY"}`

func TestLaunchStartsTheServerAndFollowsItsHealth(t *testing.T) {
	a := newApp(t)
	a.Launch()
	a.waitForTitle("Starting…")
	equal(t, "icon", a.ui.view.Icon, IconBusy)
	equal(t, "Start hidden", a.item(ItemStart).Hidden, true)
	equal(t, "Stop enabled", a.item(ItemStop).Enabled, true)
	equal(t, "detail", a.item(ItemDetail).Title, "pid 100 · port "+strconv.Itoa(a.settings.Port))
	a.answer.Store(healthy)
	a.waitForTitle("Running · HEALTHY")
	equal(t, "icon", a.ui.view.Icon, IconRunning)
	a.answer.Store(`{"status":"DEGRADED"}`)
	a.waitForTitle("Running · DEGRADED")
	equal(t, "icon", a.ui.view.Icon, IconWarning)
}

func TestLaunchDoesNotStartWhenTurnedOff(t *testing.T) {
	a := newApp(t)
	a.settings.StartServerOnLaunch = false
	checks := 0
	a.health.OnCheck = func() { checks++ }
	a.Launch()
	a.waitFor("a health check", func() bool { return checks > 0 })
	a.waitForTitle("Stopped")
	equal(t, "starts", len(a.system.started), 0)
	equal(t, "Start enabled", a.item(ItemStart).Enabled, true)
	a.Click(ItemStart)
	a.waitForTitle("Starting…")
}

func TestAnExternalServerIsLeftAlone(t *testing.T) {
	a := newApp(t)
	a.answer.Store(healthy)
	a.Launch()
	a.waitForTitle("Running (external) · HEALTHY")
	for _, id := range []ItemID{ItemStart, ItemRestart, ItemRebuild} {
		equal(t, a.item(id).Title+" enabled", a.item(id).Enabled, false)
		a.Click(id)
	}
	equal(t, "Stop hidden", a.item(ItemStop).Hidden, true)
	a.Click(ItemStop)
	a.Click(ItemQuit)
	a.waitFor("the exit", func() bool { return a.ui.exits == 1 })
	equal(t, "starts", len(a.system.started), 0)
}

func TestLaunchTakesOverALeftoverServer(t *testing.T) {
	a := newApp(t)
	a.answer.Store(healthy)
	write(t, a.settings.PidPath(), "42")
	a.system.left, a.system.leftCommand = &fakeProcess{pid: 42}, "node dist/index.js"
	a.Launch()
	a.waitForTitle("Running · HEALTHY")
	equal(t, "starts", len(a.system.started), 0)
}

func TestStartBuildsFirstWithoutAUsableBuild(t *testing.T) {
	a := newApp(t)
	os.RemoveAll(filepath.Join(a.settings.RepoPath, "dist"))
	a.npm(`echo "args: $*, port $PORT"; mkdir dist; echo > dist/index.js; echo > dist/package.json`)
	a.Launch()
	a.waitForTitle("Starting…")
	log := readLog(t, a.settings)
	for _, want := range []string{"args: run build, port " + strconv.Itoa(a.settings.Port), "[tray] build succeeded"} {
		equal(t, want, strings.Contains(log, want), true)
	}
}

func TestAFailedBuildLeavesTheServerRunning(t *testing.T) {
	a := newApp(t)
	a.Launch()
	a.waitForTitle("Starting…")
	a.answer.Store(healthy)
	a.waitForTitle("Running · HEALTHY")
	a.npm(`while [ ! -e go ]; do sleep 0.02; done; i=0; while [ $i -lt 30 ]; do echo "line $i"; i=$((i+1)); done; echo "it broke" >&2; exit 3`)
	a.Click(ItemRebuild)
	a.waitForTitle("Running · HEALTHY · building…")
	equal(t, "Rebuild enabled", a.item(ItemRebuild).Enabled, false)
	equal(t, "Stop enabled", a.item(ItemStop).Enabled, true)
	write(t, filepath.Join(a.settings.RepoPath, "go"), "")
	a.waitFor("the alert", func() bool { return len(a.ui.alerts) == 1 })
	alert := a.ui.alerts[0]
	if !strings.HasPrefix(alert, "Build failed: line 11\n") || !strings.HasSuffix(alert, "line 29\nit broke") {
		t.Errorf("alert: %s", alert)
	}
	a.waitForTitle("Running · HEALTHY")
	equal(t, "server asked to stop", a.system.last().interrupted, 0)
}

func TestAGoodBuildRestartsTheServer(t *testing.T) {
	a := newApp(t)
	a.Launch()
	a.waitForTitle("Starting…")
	a.npm("exit 0")
	a.Click(ItemRebuild)
	a.waitForTitle("Stopping…")
	a.system.last().exit("exit status 0")
	a.waitFor("a second start", func() bool { return len(a.system.started) == 2 })
}

func TestABuildWithoutNpmSaysSo(t *testing.T) {
	a := newApp(t)
	t.Setenv("PATH", "")
	a.settings.StartServerOnLaunch = false
	a.Launch()
	a.Click(ItemRebuild)
	a.waitFor("the alert", func() bool { return len(a.ui.alerts) == 1 })
	equal(t, "alert", strings.HasPrefix(a.ui.alerts[0], "Build failed: Could not run npm: "), true)
}

func TestQuitStopsTheServerAndTheBuild(t *testing.T) {
	a := newApp(t)
	a.Launch()
	a.waitForTitle("Starting…")
	a.npm("echo $$ > npm.pid; sleep 60")
	a.Click(ItemRebuild)
	pidFile := filepath.Join(a.settings.RepoPath, "npm.pid")
	a.waitFor("npm", func() bool { data, _ := os.ReadFile(pidFile); return len(data) > 0 })
	a.Click(ItemQuit)
	a.waitFor("the request to stop", func() bool { return a.system.last().interrupted == 1 })
	equal(t, "exits while the server runs", a.ui.exits, 0)
	a.system.last().exit("exit status 0")
	a.waitFor("the exit", func() bool { return a.ui.exits == 1 && !a.builder.IsBuilding() })
	equal(t, "alerts", len(a.ui.alerts), 0)
	equal(t, "starts", len(a.system.started), 1)
}

func TestTheEndOfTheSessionWaitsForTheServer(t *testing.T) {
	a := newApp(t)
	a.Launch()
	a.waitForTitle("Starting…")
	done := make(chan struct{})
	go func() {
		a.QuitAndWait()
		close(done)
	}()
	a.waitFor("the request to stop", func() bool { return a.system.last().interrupted == 1 })
	select {
	case <-done:
		t.Error("did not wait")
	default:
	}
	a.system.last().exit("exit status 0")
	<-done
}

func TestTheRestOfTheMenu(t *testing.T) {
	a := newApp(t)
	a.settings.StartServerOnLaunch = false
	a.Launch()
	a.waitForTitle("Stopped")
	equal(t, "Public URL hidden", a.item(ItemPublicURL).Hidden, true)
	for i, item := range a.ui.view.Items {
		equal(t, "position of "+item.Title, item.ID, ItemID(i))
	}
	write(t, filepath.Join(a.settings.RepoPath, "data", "config.json"), `{"server":{"publicUrl":"https://wing.example.com"}}`)
	a.waitFor("the public URL", func() bool { return !a.ui.view.Items[ItemPublicURL].Hidden })

	a.Click(ItemDashboard)
	a.Click(ItemPublicURL)
	a.Click(ItemLogs)
	a.waitFor("three openings", func() bool { return len(a.ui.opened) == 3 })
	equal(t, "opened", strings.Join(a.ui.opened, " "),
		a.settings.DashboardURL()+" https://wing.example.com "+a.settings.LogPath())
	equal(t, "the log exists", exists(a.settings.LogPath()), true)

	a.Click(ItemAutoStart)
	a.Click(ItemLogin)
	a.waitFor("both ticks", func() bool { return a.ui.view.Items[ItemAutoStart].Checked && a.ui.view.Items[ItemLogin].Checked })
	equal(t, "saved", exists(a.settings.File), true)
}

func TestHealthAnswers(t *testing.T) {
	a := newApp(t)
	for answer, want := range map[string]string{healthy: "HEALTHY", `{}`: "UNKNOWN", `<html>`: "", "": ""} {
		a.answer.Store(answer)
		equal(t, answer, a.health.ask(), want)
	}
	equal(t, "nothing listens", NewHealth("http://127.0.0.1:1/health", a.sched).ask(), "")
}

func TestAnAnswerFromBeforeAResetIsForgotten(t *testing.T) {
	arrived, release := make(chan struct{}), make(chan struct{})
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if calls.Add(1) > 1 {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		close(arrived)
		<-release
		_, _ = w.Write([]byte(healthy))
	}))
	defer server.Close()
	loop := NewLoop()
	h := NewHealth(server.URL, loop)
	answered := make(chan string, 1)
	loop.Post(func() { h.Check(func() { answered <- h.Status() }) })
	<-arrived
	loop.Post(h.Reset)
	loop.Post(func() { close(release) })
	equal(t, "status", <-answered, "")
}

func TestLoopTimersCanBeCancelled(t *testing.T) {
	loop := NewLoop()
	fired, done := false, make(chan struct{})
	loop.Post(func() {
		cancel := loop.After(time.Millisecond, func() { fired = true })
		time.Sleep(20 * time.Millisecond) // fired by now, and waiting for this function to return
		cancel()
		loop.After(20*time.Millisecond, func() { close(done) })
	})
	<-done
	equal(t, "fired", fired, false)
}
