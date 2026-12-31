package tray

import (
	"fmt"
	"os"
	"path/filepath"
	"time"
)

// rotateBytes is the size past which the next server start moves prod.log to prod.log.1 (replacing the
// previous one), so the log never grows past about twice this on disk.
const rotateBytes = 10 * 1024 * 1024

// Log is data/prod.log, opened in append mode each time so the server, the build and the app can all
// write to it.
type Log struct{ Path string }

// Open opens the log for a child to write to.
func (l Log) Open() (*os.File, error) {
	if err := os.MkdirAll(filepath.Dir(l.Path), 0o755); err != nil {
		return nil, err
	}
	return os.OpenFile(l.Path, os.O_WRONLY|os.O_APPEND|os.O_CREATE, 0o644)
}

// Printf adds one of the app's own lines. A log that cannot be written is no reason to stop the server.
func (l Log) Printf(format string, args ...any) {
	file, err := l.Open()
	if err != nil {
		return
	}
	defer file.Close()
	fmt.Fprintf(file, "%s [tray] %s\n", time.Now().UTC().Format(time.RFC3339), fmt.Sprintf(format, args...))
}

// Rotate must only be called while no server holds the file open.
func (l Log) Rotate() {
	if info, err := os.Stat(l.Path); err == nil && info.Size() > rotateBytes {
		_ = os.Remove(l.Path + ".1")
		_ = os.Rename(l.Path, l.Path+".1")
	}
}
