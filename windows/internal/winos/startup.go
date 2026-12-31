package winos

// turnedOff reads a value of Explorer\StartupApproved\Run: its first byte is even for an item that is
// allowed to start, odd for one the user turned off.
func turnedOff(state []byte) bool { return len(state) > 0 && state[0]&1 == 1 }
