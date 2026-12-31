package tray

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// fakeClock is a Scheduler whose time only moves when a test says so.
type fakeClock struct {
	now    time.Time
	queue  []func()
	timers []*fakeTimer
}

type fakeTimer struct {
	at time.Time
	f  func()
}

func newFakeClock() *fakeClock { return &fakeClock{now: time.Unix(1_000_000, 0)} }

func (c *fakeClock) Post(f func()) { c.queue = append(c.queue, f) }

func (c *fakeClock) After(d time.Duration, f func()) func() {
	timer := &fakeTimer{c.now.Add(d), f}
	c.timers = append(c.timers, timer)
	return func() { timer.f = func() {} }
}

func (c *fakeClock) Now() time.Time { return c.now }

func (c *fakeClock) run() {
	for len(c.queue) > 0 {
		f := c.queue[0]
		c.queue = c.queue[1:]
		f()
	}
}

func (c *fakeClock) advance(d time.Duration) {
	c.run()
	for end := c.now.Add(d); ; {
		slices.SortStableFunc(c.timers, func(a, b *fakeTimer) int { return a.at.Compare(b.at) })
		if len(c.timers) == 0 || c.timers[0].at.After(end) {
			c.now = end
			return
		}
		timer := c.timers[0]
		c.timers = c.timers[1:]
		c.now = timer.at
		timer.f()
		c.run()
	}
}

type fakeProcess struct {
	pid          int
	exit         func(how string)
	interrupted  int
	killed       int
	interruptErr error
}

func (p *fakeProcess) PID() int { return p.pid }

func (p *fakeProcess) Interrupt(onFail func(error)) {
	p.interrupted++
	if p.interruptErr != nil {
		onFail(p.interruptErr)
	}
}

func (p *fakeProcess) Kill(func(error)) { p.killed++ }

type fakeLauncher struct {
	started []*fakeProcess
	specs   []Spec
	fail    bool
	// left is a process an earlier run of the app left, with its command line.
	left        *fakeProcess
	leftCommand string
}

func (l *fakeLauncher) Launch(spec Spec, onExit func(string)) (Process, error) {
	if l.fail {
		return nil, errors.New("no such program")
	}
	process := &fakeProcess{pid: 100 + len(l.started), exit: onExit}
	l.started = append(l.started, process)
	l.specs = append(l.specs, spec)
	return process, nil
}

func (l *fakeLauncher) Adopt(pid int, marker string, onExit func(string)) (Process, bool) {
	if l.left == nil || l.left.pid != pid || !strings.Contains(l.leftCommand, marker) {
		return nil, false
	}
	l.left.exit = onExit
	return l.left, true
}

func (l *fakeLauncher) last() *fakeProcess { return l.started[len(l.started)-1] }

func write(t *testing.T, path, text string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(text), 0o755); err != nil {
		t.Fatal(err)
	}
}

// newCheckout is a built checkout whose node is a file nothing runs.
func newCheckout(t *testing.T) *Settings {
	t.Helper()
	dir := t.TempDir()
	for _, file := range []string{"package.json", "dist/index.js", "dist/package.json", "node/node", "data/config.json"} {
		write(t, filepath.Join(dir, file), "{}")
	}
	return &Settings{RepoPath: dir, NodePath: filepath.Join(dir, "node", "node"), Port: 1, StartServerOnLaunch: true, File: filepath.Join(dir, "settings.json")}
}

func readLog(t *testing.T, settings *Settings) string {
	t.Helper()
	data, err := os.ReadFile(settings.LogPath())
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func equal[T comparable](t *testing.T, what string, got, want T) {
	t.Helper()
	if got != want {
		t.Errorf("%s: got %v, want %v", what, got, want)
	}
}
