//go:build !windows

package winos

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/bawaaaaah/wing-mcp-server/windows/internal/tray"
)

// Processes work, so that the tests can run real ones. The rest does nothing.

var errNotWindows = errors.New("only on Windows")

// Init has nothing to prepare here.
func Init() {}

// FirstInstance is always true here.
func FirstInstance() bool { return true }

// Open does nothing here.
func Open(string) error { return errNotWindows }

// Alert prints the message.
func Alert(title, text string) { fmt.Fprintf(os.Stderr, "%s\n%s\n", title, text) }

// Enabled is always false here.
func (System) Enabled() bool { return false }

// SetEnabled does nothing here.
func (System) SetEnabled(bool) error { return errNotWindows }

func childAttributes() *syscall.SysProcAttr { return &syscall.SysProcAttr{Setpgid: true} }

func interrupt(pid int) error { return syscall.Kill(pid, syscall.SIGTERM) }

func killTree(pid int) error { return syscall.Kill(-pid, syscall.SIGKILL) }

// Adopt implements tray.Launcher.
func (System) Adopt(pid int, marker string, onExit func(how string)) (tray.Process, bool) {
	command, err := exec.Command("ps", "-o", "command=", "-p", strconv.Itoa(pid)).Output()
	if err != nil || !strings.Contains(string(command), marker) {
		return nil, false
	}
	go func() {
		for syscall.Kill(pid, 0) == nil {
			time.Sleep(100 * time.Millisecond)
		}
		onExit("gone")
	}()
	return process{pid}, true
}
