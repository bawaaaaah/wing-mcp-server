package tray

import (
	"encoding/json"
	"io"
	"net/http"
	"time"
)

const healthInterval = 3 * time.Second

// Health polls the server's anonymous GET /health, which answers {"status":"HEALTHY"|"DEGRADED"|"ERROR"}.
type Health struct {
	// OnCheck is called after every check, and after Reset.
	OnCheck func()

	url    string
	sched  Scheduler
	client *http.Client
	status string
	// epoch counts the resets: an answer from before one says nothing about now.
	epoch int
}

// NewHealth makes a monitor that has not checked anything yet.
func NewHealth(url string, sched Scheduler) *Health {
	return &Health{
		OnCheck: func() {}, url: url, sched: sched,
		// No proxy (the server is on this machine), and no connection kept open while the server stops.
		client: &http.Client{Timeout: 2 * time.Second, Transport: &http.Transport{DisableKeepAlives: true}},
	}
}

// Status is the last aggregate status, or "" when nothing answered on the port.
func (h *Health) Status() string { return h.status }

// Start checks now and then every few seconds. first gets the first answer.
func (h *Health) Start(first func()) {
	h.Check(func() {
		first()
		h.scheduleNext()
	})
}

func (h *Health) scheduleNext() {
	h.sched.After(healthInterval, func() { h.Check(h.scheduleNext) })
}

// Reset forgets the last answer, once our own process has exited, so that a stale HEALTHY does not read
// as an external server for the next few seconds.
func (h *Health) Reset() {
	h.epoch++
	h.status = ""
	h.OnCheck()
	h.Check(nil)
}

// Check asks once, and calls then (if not nil) with the answer in Status.
func (h *Health) Check(then func()) {
	epoch := h.epoch
	go func() {
		status := h.ask()
		h.sched.Post(func() {
			if epoch == h.epoch {
				h.status = status
				h.OnCheck()
			}
			if then != nil {
				then()
			}
		})
	}()
}

func (h *Health) ask() string {
	response, err := h.client.Get(h.url)
	if err != nil {
		return ""
	}
	defer response.Body.Close()
	var body struct {
		Status string `json:"status"`
	}
	if response.StatusCode != http.StatusOK || json.NewDecoder(io.LimitReader(response.Body, 1<<20)).Decode(&body) != nil {
		return ""
	}
	if body.Status == "" {
		return "UNKNOWN"
	}
	return body.Status
}
