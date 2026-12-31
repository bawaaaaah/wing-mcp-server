// Package tray is the tray app without its window: what runs the server, watches it, builds it and
// decides what the menu shows. Nothing here calls a Windows API, so all of it is tested on Linux.
package tray

import (
	"sync"
	"time"
)

// Scheduler runs functions one at a time, in order. All of the app's state is only touched from there,
// so nothing else needs a lock.
type Scheduler interface {
	Post(f func())
	// After posts f once d has passed. cancel must be called from the scheduler; f never runs after it.
	After(d time.Duration, f func()) (cancel func())
	Now() time.Time
}

// Loop is the Scheduler of the real app: a queue and the goroutine that empties it.
type Loop struct {
	mu    sync.Mutex
	ready *sync.Cond
	queue []func()
}

// NewLoop starts a loop, which runs until the process ends.
func NewLoop() *Loop {
	l := &Loop{}
	l.ready = sync.NewCond(&l.mu)
	go l.run()
	return l
}

func (l *Loop) run() {
	for {
		l.mu.Lock()
		for len(l.queue) == 0 {
			l.ready.Wait()
		}
		f := l.queue[0]
		l.queue = l.queue[1:]
		l.mu.Unlock()
		f()
	}
}

// Post never blocks, so it is safe from the loop itself.
func (l *Loop) Post(f func()) {
	l.mu.Lock()
	l.queue = append(l.queue, f)
	l.mu.Unlock()
	l.ready.Signal()
}

// After implements Scheduler.
func (l *Loop) After(d time.Duration, f func()) func() {
	cancelled := false
	timer := time.AfterFunc(d, func() {
		l.Post(func() {
			// The timer may have fired just before it was cancelled.
			if !cancelled {
				f()
			}
		})
	})
	return func() {
		cancelled = true
		timer.Stop()
	}
}

// Now implements Scheduler.
func (l *Loop) Now() time.Time { return time.Now() }
