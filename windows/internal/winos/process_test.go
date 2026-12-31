//go:build !windows

package winos

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/bawaaaaah/wing-mcp-server/windows/internal/tray"
)

// A real process, from the supervisor's start to its stop, with the app replaced in between.
func TestARealServerSurvivesTheAppAndIsStoppedByTheNext(t *testing.T) {
	dir := t.TempDir()
	write := func(name, text string) {
		path := filepath.Join(dir, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(text), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	write("node", "#!/bin/sh\ntrap 'echo bye; exit 0' TERM\necho hello from $1\nwhile :; do sleep 0.05; done\n")
	settings := &tray.Settings{RepoPath: dir, NodePath: filepath.Join(dir, "node"), Port: 1}
	loop := tray.NewLoop()
	do := func(f func()) {
		done := make(chan struct{})
		loop.Post(func() { f(); close(done) })
		<-done
	}
	waitForLog := func(text string) {
		t.Helper()
		for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
			if data, _ := os.ReadFile(settings.LogPath()); strings.Contains(string(data), text) {
				return
			}
		}
		t.Fatalf("%q never came", text)
	}

	first := tray.NewSupervisor(settings, loop, System{})
	do(first.Start)
	waitForLog("hello from dist/index.js")

	second := tray.NewSupervisor(settings, loop, System{})
	stopped := make(chan struct{})
	do(func() {
		second.AdoptLeftover()
		if second.PID() == 0 || second.PID() != first.PID() {
			t.Errorf("adopted %d, started %d", second.PID(), first.PID())
		}
		// So that the first one does not start another.
		first.Stop(nil)
		second.Stop(func() { close(stopped) })
	})
	waitForLog("bye")
	<-stopped
}
