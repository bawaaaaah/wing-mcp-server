package winos

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"github.com/bawaaaaah/wing-mcp-server/windows/internal/tray"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const (
	appName     = "WingMCPTray"
	runKey      = `Software\Microsoft\Windows\CurrentVersion\Run`
	approvedKey = `Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run`
	// interruptFlag runs the app as the helper that sends a Ctrl+C.
	interruptFlag = "--interrupt"
)

var (
	kernel32                  = windows.NewLazySystemDLL("kernel32.dll")
	procAttachConsole         = kernel32.NewProc("AttachConsole")
	procFreeConsole           = kernel32.NewProc("FreeConsole")
	procSetConsoleCtrlHandler = kernel32.NewProc("SetConsoleCtrlHandler")
)

// Init must run first. When the process was started as the Ctrl+C helper, it does that and exits.
func Init() {
	if len(os.Args) == 3 && os.Args[1] == interruptFlag {
		pid, err := strconv.Atoi(os.Args[2])
		if err == nil {
			err = sendCtrlC(uint32(pid))
		}
		if err != nil {
			fmt.Fprint(os.Stderr, err)
			os.Exit(1)
		}
		os.Exit(0)
	}
	// Whoever started the app may have had it ignore Ctrl+C, which node would inherit.
	_, _, _ = procSetConsoleCtrlHandler.Call(0, 0)
}

// sendCtrlC presses Ctrl+C in the hidden console of a process, the only polite way to stop a node on
// Windows: it gets a SIGINT, and closes its connections. Everything attached to that console receives it,
// this process included, so it is done from a short-lived helper that ignores it.
func sendCtrlC(pid uint32) error {
	_, _, _ = procFreeConsole.Call()
	if ok, _, err := procAttachConsole.Call(uintptr(pid)); ok == 0 {
		return fmt.Errorf("AttachConsole: %w", err)
	}
	if ok, _, err := procSetConsoleCtrlHandler.Call(0, 1); ok == 0 {
		return fmt.Errorf("SetConsoleCtrlHandler: %w", err)
	}
	if err := windows.GenerateConsoleCtrlEvent(windows.CTRL_C_EVENT, 0); err != nil {
		return fmt.Errorf("GenerateConsoleCtrlEvent: %w", err)
	}
	time.Sleep(200 * time.Millisecond)
	return nil
}

func interrupt(pid int) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	return runQuietly(exec.Command(exe, interruptFlag, strconv.Itoa(pid)))
}

func killTree(pid int) error {
	dir, err := windows.GetSystemDirectory()
	if err != nil {
		return err
	}
	return runQuietly(exec.Command(filepath.Join(dir, "taskkill.exe"), "/T", "/F", "/PID", strconv.Itoa(pid)))
}

func runQuietly(cmd *exec.Cmd) error {
	cmd.SysProcAttr = childAttributes()
	if output, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("%w: %s", err, strings.TrimSpace(string(output)))
	}
	return nil
}

// childAttributes gives a console program one nobody sees. It must stay in the app's own process group:
// a new one would ignore Ctrl+C.
func childAttributes() *syscall.SysProcAttr {
	return &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_NO_WINDOW}
}

// Adopt implements tray.Launcher. The handle it keeps also keeps the pid from being given to another
// process.
func (System) Adopt(pid int, marker string, onExit func(how string)) (tray.Process, bool) {
	handle, err := windows.OpenProcess(windows.SYNCHRONIZE|windows.PROCESS_QUERY_INFORMATION|windows.PROCESS_VM_READ, false, uint32(pid))
	if err != nil {
		return nil, false
	}
	event, err := windows.WaitForSingleObject(handle, 0)
	if err != nil || event != uint32(windows.WAIT_TIMEOUT) || !strings.Contains(commandLine(handle), marker) {
		_ = windows.CloseHandle(handle)
		return nil, false
	}
	go func() {
		defer windows.CloseHandle(handle)
		_, _ = windows.WaitForSingleObject(handle, windows.INFINITE)
		var code uint32
		_ = windows.GetExitCodeProcess(handle, &code)
		onExit(fmt.Sprintf("exit status %d", code))
	}()
	return process{pid}, true
}

// commandLine reads it where Windows keeps it, in the process's own memory: its environment block leads to
// its parameters, and those to the text.
func commandLine(handle windows.Handle) string {
	var basic windows.PROCESS_BASIC_INFORMATION
	if windows.NtQueryInformationProcess(handle, windows.ProcessBasicInformation, unsafe.Pointer(&basic), uint32(unsafe.Sizeof(basic)), nil) != nil {
		return ""
	}
	read := func(address, into unsafe.Pointer, size uintptr) bool {
		var n uintptr
		return address != nil && windows.ReadProcessMemory(handle, uintptr(address), (*byte)(into), size, &n) == nil && n == size
	}
	var peb windows.PEB
	var parameters windows.RTL_USER_PROCESS_PARAMETERS
	if !read(unsafe.Pointer(basic.PebBaseAddress), unsafe.Pointer(&peb), unsafe.Sizeof(peb)) ||
		!read(unsafe.Pointer(peb.ProcessParameters), unsafe.Pointer(&parameters), unsafe.Sizeof(parameters)) {
		return ""
	}
	text := make([]uint16, parameters.CommandLine.Length/2)
	if len(text) == 0 || !read(unsafe.Pointer(parameters.CommandLine.Buffer), unsafe.Pointer(&text[0]), uintptr(len(text))*2) {
		return ""
	}
	return windows.UTF16ToString(text)
}

func (s System) loginCommand() string { return `"` + s.ExePath + `"` }

// Enabled is false for another copy of the app, and when it was turned off in Task Manager or in Windows'
// settings, which leave the Run value alone and say so elsewhere.
func (s System) Enabled() bool {
	key, err := registry.OpenKey(registry.CURRENT_USER, runKey, registry.QUERY_VALUE)
	if err != nil {
		return false
	}
	defer key.Close()
	command, _, err := key.GetStringValue(appName)
	if err != nil || !strings.EqualFold(command, s.loginCommand()) {
		return false
	}
	approved, err := registry.OpenKey(registry.CURRENT_USER, approvedKey, registry.QUERY_VALUE)
	if err != nil {
		return true
	}
	defer approved.Close()
	state, _, err := approved.GetBinaryValue(appName)
	return err != nil || !turnedOff(state)
}

// SetEnabled writes or removes the Run value of the current user.
func (s System) SetEnabled(on bool) error {
	if approved, err := registry.OpenKey(registry.CURRENT_USER, approvedKey, registry.SET_VALUE); err == nil {
		_ = approved.DeleteValue(appName)
		approved.Close()
	}
	key, _, err := registry.CreateKey(registry.CURRENT_USER, runKey, registry.SET_VALUE)
	if err != nil {
		return err
	}
	defer key.Close()
	if on {
		return key.SetStringValue(appName, s.loginCommand())
	}
	if err := key.DeleteValue(appName); !errors.Is(err, registry.ErrNotExist) {
		return err
	}
	return nil
}

// FirstInstance is false when the app already runs in this session. The mutex goes with the process.
func FirstInstance() bool {
	name, err := windows.UTF16PtrFromString(`Local\` + appName)
	if err != nil {
		return true
	}
	_, err = windows.CreateMutex(nil, false, name)
	return !errors.Is(err, windows.ERROR_ALREADY_EXISTS)
}

// Open has Windows open a URL or a file with its usual program.
func Open(target string) error {
	file, err := windows.UTF16PtrFromString(target)
	if err != nil {
		return err
	}
	return windows.ShellExecute(0, nil, file, nil, nil, windows.SW_SHOWNORMAL)
}

// Alert shows a message box and waits for it to be closed.
func Alert(title, text string) {
	titlePtr, err := windows.UTF16PtrFromString(title)
	if err != nil {
		return
	}
	textPtr, err := windows.UTF16PtrFromString(strings.ReplaceAll(text, "\x00", ""))
	if err != nil {
		return
	}
	_, _ = windows.MessageBox(0, textPtr, titlePtr, windows.MB_OK|windows.MB_ICONWARNING|windows.MB_SETFOREGROUND)
}
