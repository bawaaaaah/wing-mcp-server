package tray

import (
	"io"
	"os/exec"
	"strings"
	"sync"
	"time"
)

const (
	tailLines = 20
	tailBytes = 64 * 1024
)

// Builder runs `npm run build` in the checkout. Its output goes to the log, and its end is kept so that a
// failure can show it.
type Builder struct {
	OnChange func()

	log     Log
	sched   Scheduler
	command func() (*exec.Cmd, error)
	kill    func(pid int) error
	running *exec.Cmd
}

// NewBuilder runs what command returns; kill ends a process and all it started.
func NewBuilder(log Log, sched Scheduler, command func() (*exec.Cmd, error), kill func(pid int) error) *Builder {
	return &Builder{OnChange: func() {}, log: log, sched: sched, command: command, kill: kill}
}

// IsBuilding is true while the build runs.
func (b *Builder) IsBuilding() bool { return b.running != nil }

// Build does nothing when a build already runs. done gets the end of the output.
func (b *Builder) Build(done func(ok bool, tail string)) {
	if b.running != nil {
		return
	}
	b.log.Printf("npm run build")
	fail := func(err error) {
		b.log.Printf("could not run npm: %v", err)
		done(false, "Could not run npm: "+err.Error())
	}
	cmd, err := b.command()
	if err != nil {
		fail(err)
		return
	}
	file, err := b.log.Open()
	if err != nil {
		fail(err)
		return
	}
	output := &tail{}
	// The same writer for both, so exec writes to it from one goroutine only.
	cmd.Stdout = io.MultiWriter(output, file)
	cmd.Stderr = cmd.Stdout
	// Something the build left running must not keep the build from ending.
	cmd.WaitDelay = 2 * time.Second
	if err := cmd.Start(); err != nil {
		file.Close()
		fail(err)
		return
	}
	b.running = cmd
	b.OnChange()
	go func() {
		err := cmd.Wait()
		file.Close()
		ok := cmd.ProcessState != nil && cmd.ProcessState.Success()
		if ok {
			b.log.Printf("build succeeded")
		} else {
			b.log.Printf("build failed (%v)", err)
		}
		b.sched.Post(func() {
			b.running = nil
			b.OnChange()
			done(ok, output.lines(tailLines))
		})
	}()
}

// Cancel ends a build that runs.
func (b *Builder) Cancel() {
	if b.running != nil {
		if err := b.kill(b.running.Process.Pid); err != nil {
			b.log.Printf("could not stop the build: %v", err)
		}
	}
}

// tail keeps the last bytes written to it.
type tail struct {
	mu   sync.Mutex
	data []byte
}

func (t *tail) Write(chunk []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.data = append(t.data, chunk...)
	if extra := len(t.data) - tailBytes; extra > 0 {
		t.data = append([]byte(nil), t.data[extra:]...)
	}
	return len(chunk), nil
}

func (t *tail) lines(count int) string {
	t.mu.Lock()
	defer t.mu.Unlock()
	text := strings.TrimSpace(strings.ReplaceAll(strings.ToValidUTF8(string(t.data), "?"), "\r\n", "\n"))
	lines := strings.Split(text, "\n")
	return strings.Join(lines[max(0, len(lines)-count):], "\n")
}
