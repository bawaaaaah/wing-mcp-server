package tray

import (
	"os"
	"strconv"
	"strings"
	"time"
)

// Phase is what the app's own server is doing.
type Phase int

const (
	Stopped Phase = iota
	Running
	Stopping
	// WaitingToRestart: it died on its own and a restart is scheduled.
	WaitingToRestart
	// Crashed: it died too often in a row and is left stopped until the user acts.
	Crashed
)

const (
	crashLimit  = 5
	crashWindow = time.Minute
	// stopGrace is what the server gets to close its connections before it is killed.
	stopGrace = 5 * time.Second
)

var restartDelays = []time.Duration{1 * time.Second, 2 * time.Second, 5 * time.Second, 10 * time.Second}

// Spec is a process to start.
type Spec struct {
	Path   string
	Args   []string
	Dir    string
	Env    []string
	Output *os.File
}

// Process is a server the app started, in this run or an earlier one. onFail may be called from any
// goroutine; success shows as the process exiting.
type Process interface {
	PID() int
	// Interrupt asks it to stop.
	Interrupt(onFail func(error))
	// Kill ends it and everything it started.
	Kill(onFail func(error))
}

// Launcher starts processes. onExit is called once, from any goroutine, with how it ended.
type Launcher interface {
	Launch(spec Spec, onExit func(how string)) (Process, error)
	// Adopt finds a running process whose command line contains marker.
	Adopt(pid int, marker string, onExit func(how string)) (Process, bool)
}

// Supervisor owns the `node dist/index.js` child: it starts it, stops it, and restarts it when it dies
// on its own. It never signals a process it did not start, except one it started in an earlier run of
// the app, recognised through data/menubar.pid.
type Supervisor struct {
	OnChange func()

	settings *Settings
	log      Log
	sched    Scheduler
	launcher Launcher

	phase         Phase
	process       Process
	restartOnExit bool
	crashTimes    []time.Time
	cancelRestart func()
	onStopped     []func()
}

// NewSupervisor makes one whose server is stopped.
func NewSupervisor(settings *Settings, sched Scheduler, launcher Launcher) *Supervisor {
	return &Supervisor{OnChange: func() {}, settings: settings, log: Log{settings.LogPath()}, sched: sched, launcher: launcher}
}

// Phase is the current phase.
func (s *Supervisor) Phase() Phase { return s.phase }

// PID is the server's, or 0.
func (s *Supervisor) PID() int {
	if s.process == nil {
		return 0
	}
	return s.process.PID()
}

// IsRunning is true as long as there is a process.
func (s *Supervisor) IsRunning() bool { return s.phase == Running || s.phase == Stopping }

// Start does nothing when the server already runs.
func (s *Supervisor) Start() {
	if s.process != nil {
		return
	}
	s.unscheduleRestart()

	// While no server of ours holds the file open (Windows does not rename an open file).
	s.log.Rotate()
	s.log.Printf("starting node %s on port %d", EntryPoint, s.settings.Port)
	process, err := s.launch()
	if err != nil {
		s.log.Printf("could not start node: %v", err)
		s.recordCrash()
		return
	}
	s.process = process
	if err := os.WriteFile(s.settings.PidPath(), []byte(strconv.Itoa(process.PID())), 0o644); err != nil {
		s.log.Printf("could not write the pid file: %v", err)
	}
	s.setPhase(Running)
}

func (s *Supervisor) launch() (Process, error) {
	node, err := s.settings.Node()
	if err != nil {
		return nil, err
	}
	output, err := s.log.Open()
	if err != nil {
		return nil, err
	}
	// The child holds its own copy of the handle.
	defer output.Close()
	return s.launcher.Launch(Spec{
		Path: node, Args: []string{EntryPoint}, Dir: s.settings.RepoPath,
		Env: s.settings.ChildEnv(os.Environ()), Output: output,
	}, s.postExit)
}

// AdoptLeftover takes back a server a previous run of the app left behind (the app crashed, or was
// replaced by a new build).
func (s *Supervisor) AdoptLeftover() {
	if s.process != nil {
		return
	}
	if text, err := os.ReadFile(s.settings.PidPath()); err == nil {
		if pid, err := strconv.Atoi(strings.TrimSpace(string(text))); err == nil && pid > 0 {
			if process, ok := s.launcher.Adopt(pid, EntryPoint, s.postExit); ok {
				s.log.Printf("took over the running server (pid %d)", pid)
				s.process = process
				s.setPhase(Running)
				return
			}
		}
	}
	_ = os.Remove(s.settings.PidPath())
}

// Stop ends the server, and any restart to come. then, if not nil, runs once it is gone.
func (s *Supervisor) Stop(then func()) {
	s.restartOnExit = false
	s.unscheduleRestart()
	if s.process == nil {
		if s.phase != Stopped {
			s.setPhase(Stopped)
		}
		if then != nil {
			then()
		}
		return
	}
	if then != nil {
		s.onStopped = append(s.onStopped, then)
	}
	if s.phase == Stopping {
		return
	}
	s.setPhase(Stopping)

	target := s.process
	kill := func(why string) {
		if s.process != target {
			return
		}
		s.log.Printf("%s, killing it", why)
		target.Kill(func(err error) { s.log.Printf("could not kill the server: %v", err) })
	}
	s.log.Printf("stopping server (pid %d)", target.PID())
	target.Interrupt(func(err error) {
		s.sched.Post(func() { kill("could not ask the server to stop (" + err.Error() + ")") })
	})
	s.sched.After(stopGrace, func() { kill("the server did not stop within 5 s") })
}

// Restart starts the server again once it is gone, unless Stop is called before that.
func (s *Supervisor) Restart() {
	s.Stop(nil)
	if s.process == nil {
		s.Start()
		return
	}
	s.restartOnExit = true
}

// postExit is what the launcher calls, from any goroutine. There is one process at a time and each is
// reported once, so the exit is always that of s.process.
func (s *Supervisor) postExit(how string) {
	s.sched.Post(func() { s.exited(how) })
}

func (s *Supervisor) exited(how string) {
	s.process = nil
	_ = os.Remove(s.settings.PidPath())
	onStopped := s.onStopped
	s.onStopped = nil

	if s.phase != Stopping {
		s.log.Printf("server ended unexpectedly (%s)", how)
		s.recordCrash()
		return
	}
	s.log.Printf("server stopped")
	restart := s.restartOnExit
	s.restartOnExit = false
	s.setPhase(Stopped)
	for _, then := range onStopped {
		then()
	}
	if restart {
		s.Start()
	}
}

func (s *Supervisor) recordCrash() {
	now := s.sched.Now()
	recent := []time.Time{}
	for _, at := range s.crashTimes {
		if now.Sub(at) < crashWindow {
			recent = append(recent, at)
		}
	}
	s.crashTimes = append(recent, now)
	count := len(s.crashTimes)
	if count >= crashLimit {
		s.log.Printf("%d crashes within a minute, giving up", count)
		s.crashTimes = nil
		s.setPhase(Crashed)
		return
	}
	s.cancelRestart = s.sched.After(restartDelays[min(count, len(restartDelays))-1], s.Start)
	s.setPhase(WaitingToRestart)
}

func (s *Supervisor) unscheduleRestart() {
	if s.cancelRestart != nil {
		s.cancelRestart()
		s.cancelRestart = nil
	}
}

func (s *Supervisor) setPhase(phase Phase) {
	s.phase = phase
	s.OnChange()
}
