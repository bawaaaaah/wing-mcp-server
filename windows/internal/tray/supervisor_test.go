package tray

import (
	"errors"
	"os"
	"slices"
	"strings"
	"testing"
	"time"
)

func newTestSupervisor(t *testing.T) (*Supervisor, *fakeClock, *fakeLauncher, *Settings) {
	settings, clock, launcher := newCheckout(t), newFakeClock(), &fakeLauncher{}
	return NewSupervisor(settings, clock, launcher), clock, launcher, settings
}

func TestStartRunsTheServerInTheCheckout(t *testing.T) {
	s, _, launcher, settings := newTestSupervisor(t)
	s.Start()
	s.Start() // already running
	equal(t, "phase", s.Phase(), Running)
	equal(t, "starts", len(launcher.specs), 1)
	spec := launcher.specs[0]
	equal(t, "program", spec.Path, settings.NodePath)
	equal(t, "arguments", strings.Join(spec.Args, " "), "dist/index.js")
	equal(t, "folder", spec.Dir, settings.RepoPath)
	equal(t, "PORT given", slices.Contains(spec.Env, "PORT=1"), true)
	pid, err := os.ReadFile(settings.PidPath())
	equal(t, "pid file", string(pid), "100")
	equal(t, "pid file error", err, nil)
}

func TestCrashesAreRestartedLaterAndLaterThenGivenUp(t *testing.T) {
	s, clock, launcher, settings := newTestSupervisor(t)
	s.Start()
	for i, delay := range []time.Duration{1, 2, 5, 10} {
		launcher.last().exit("exit status 1")
		clock.run()
		equal(t, "phase after a crash", s.Phase(), WaitingToRestart)
		clock.advance(delay*time.Second - time.Millisecond)
		equal(t, "starts before the delay", len(launcher.started), i+1)
		clock.advance(time.Millisecond)
		equal(t, "starts after the delay", len(launcher.started), i+2)
		equal(t, "phase after the restart", s.Phase(), Running)
	}
	launcher.last().exit("exit status 1")
	clock.advance(time.Hour)
	equal(t, "phase", s.Phase(), Crashed)
	equal(t, "starts", len(launcher.started), 5)
	if _, err := os.Stat(settings.PidPath()); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("the pid file is still there: %v", err)
	}
	if log := readLog(t, settings); !strings.Contains(log, "[tray] server ended unexpectedly (exit status 1)") || !strings.Contains(log, "giving up") {
		t.Errorf("log: %s", log)
	}

	s.Start()
	equal(t, "phase once started by hand", s.Phase(), Running)
	launcher.last().exit("exit status 1")
	clock.advance(time.Second)
	equal(t, "the count starts again: phase", s.Phase(), Running)
}

func TestCrashesFarApartNeverGiveUp(t *testing.T) {
	s, clock, launcher, _ := newTestSupervisor(t)
	s.Start()
	for i := range 10 {
		clock.advance(time.Minute)
		launcher.last().exit("exit status 1")
		clock.advance(time.Second)
		equal(t, "starts", len(launcher.started), i+2)
	}
}

func TestANodeThatCannotStartCountsAsACrash(t *testing.T) {
	s, clock, launcher, _ := newTestSupervisor(t)
	launcher.fail = true
	s.Start()
	equal(t, "phase", s.Phase(), WaitingToRestart)
	clock.advance(time.Minute)
	equal(t, "phase in the end", s.Phase(), Crashed)
}

func TestStopAsksThenKills(t *testing.T) {
	s, clock, launcher, _ := newTestSupervisor(t)
	s.Start()
	server, stopped := launcher.last(), 0
	s.Stop(func() { stopped++ })
	s.Stop(func() { stopped++ })
	equal(t, "phase", s.Phase(), Stopping)
	equal(t, "asked", server.interrupted, 1)
	clock.advance(5*time.Second - time.Millisecond)
	equal(t, "killed too early", server.killed, 0)
	clock.advance(time.Millisecond)
	equal(t, "killed", server.killed, 1)
	server.exit("exit status 1")
	clock.advance(time.Hour)
	equal(t, "phase", s.Phase(), Stopped)
	equal(t, "callbacks", stopped, 2)
	equal(t, "starts", len(launcher.started), 1)
}

func TestAServerThatStopsInTimeIsNotKilledNorIsTheNextOne(t *testing.T) {
	s, clock, launcher, _ := newTestSupervisor(t)
	s.Start()
	first := launcher.last()
	s.Restart()
	first.exit("exit status 0")
	clock.run()
	equal(t, "phase", s.Phase(), Running)
	equal(t, "starts", len(launcher.started), 2)
	clock.advance(time.Hour)
	equal(t, "kills", first.killed+launcher.last().killed, 0)
}

func TestAServerThatCannotBeAskedIsKilledAtOnce(t *testing.T) {
	s, clock, launcher, _ := newTestSupervisor(t)
	s.Start()
	launcher.last().interruptErr = errors.New("no console")
	s.Stop(nil)
	clock.run()
	equal(t, "killed", launcher.last().killed, 1)
}

func TestStopCancelsARestart(t *testing.T) {
	s, clock, launcher, _ := newTestSupervisor(t)
	s.Start()
	launcher.last().exit("exit status 1")
	clock.run()
	s.Stop(nil)
	clock.advance(time.Hour)
	equal(t, "phase after a crash, then Stop", s.Phase(), Stopped)
	equal(t, "starts", len(launcher.started), 1)

	s.Start()
	s.Restart()
	s.Stop(nil)
	launcher.last().exit("exit status 0")
	clock.advance(time.Hour)
	equal(t, "phase after Restart, then Stop", s.Phase(), Stopped)
	equal(t, "starts", len(launcher.started), 2)
}

func TestALeftoverServerIsTakenOver(t *testing.T) {
	s, clock, launcher, settings := newTestSupervisor(t)
	write(t, settings.PidPath(), "42\n")
	launcher.left, launcher.leftCommand = &fakeProcess{pid: 42}, "node dist/index.js"
	s.AdoptLeftover()
	equal(t, "phase", s.Phase(), Running)
	equal(t, "pid", s.PID(), 42)
	s.Start()
	equal(t, "starts", len(launcher.started), 0)
	launcher.left.exit("gone")
	clock.advance(time.Second)
	equal(t, "starts once it died", len(launcher.started), 1)
}

func TestAnotherProcessIsNotTakenOver(t *testing.T) {
	for name, pid := range map[string]string{"another program": "42", "a dead one": "43", "not a pid": "x", "a group": "-42"} {
		t.Run(name, func(t *testing.T) {
			s, _, launcher, settings := newTestSupervisor(t)
			write(t, settings.PidPath(), pid)
			launcher.left, launcher.leftCommand = &fakeProcess{pid: 42}, "notepad.exe"
			s.AdoptLeftover()
			equal(t, "phase", s.Phase(), Stopped)
			equal(t, "signals", launcher.left.interrupted+launcher.left.killed, 0)
			equal(t, "pid file kept", exists(settings.PidPath()), false)
		})
	}
}

func TestStartRotatesALongLog(t *testing.T) {
	s, _, _, settings := newTestSupervisor(t)
	write(t, settings.LogPath(), strings.Repeat("x", rotateBytes+1))
	s.Start()
	old, err := os.Stat(settings.LogPath() + ".1")
	if err != nil || old.Size() != rotateBytes+1 {
		t.Errorf("prod.log.1: %v %v", old, err)
	}
	equal(t, "new log is short", len(readLog(t, settings)) < 1000, true)
}
