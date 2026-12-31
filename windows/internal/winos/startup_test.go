package winos

import "testing"

func TestTurnedOff(t *testing.T) {
	for _, test := range []struct {
		state []byte
		off   bool
	}{
		{nil, false},
		{[]byte{2, 0, 0, 0}, false},
		{[]byte{6, 0, 0, 0}, false},
		{[]byte{3, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8}, true},
	} {
		if got := turnedOff(test.state); got != test.off {
			t.Errorf("%v: %v", test.state, got)
		}
	}
}
