// Package winos is everything the tray app asks of Windows: processes, the registry, the mutex, message
// boxes. The other systems get just enough to run the tests and `go vet`.
package winos

import (
	"os/exec"

	"github.com/bawaaaaah/wing-mcp-server/windows/internal/tray"
)

// System implements tray.System.
type System struct {
	// ExePath is what Windows runs at login.
	ExePath string
}

// process is a server of ours: a child, or one adopted by its pid.
type process struct{ pid int }

func (p process) PID() int { return p.pid }

func (p process) Interrupt(onFail func(error)) {
	go func() {
		if err := interrupt(p.pid); err != nil {
			onFail(err)
		}
	}()
}

func (p process) Kill(onFail func(error)) {
	go func() {
		if err := killTree(p.pid); err != nil {
			onFail(err)
		}
	}()
}

// Command prepares a program that shows no window.
func (System) Command(path string, args ...string) *exec.Cmd {
	cmd := exec.Command(path, args...)
	cmd.SysProcAttr = childAttributes()
	return cmd
}

// KillTree ends a process and everything it started.
func (System) KillTree(pid int) error { return killTree(pid) }

// Launch starts a child.
func (s System) Launch(spec tray.Spec, onExit func(how string)) (tray.Process, error) {
	cmd := s.Command(spec.Path, spec.Args...)
	cmd.Dir = spec.Dir
	cmd.Env = spec.Env
	cmd.Stdout = spec.Output
	cmd.Stderr = spec.Output
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	go func() {
		_ = cmd.Wait()
		onExit(cmd.ProcessState.String())
	}()
	return process{cmd.Process.Pid}, nil
}
