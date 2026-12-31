package tray

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
)

const (
	defaultPort = 8787
	// SettingsName is the file read next to the .exe, or in %APPDATA%\wing-mcp-tray.
	SettingsName = "settings.json"
	packageName  = "wing-mcp-server"
)

// Settings says where the server lives and how to run it. Every value is optional in settings.json.
type Settings struct {
	RepoPath            string
	NodePath            string
	Port                int
	StartServerOnLaunch bool
	// File is the settings file in use, whether or not it exists yet.
	File string
}

// Origin is where the built-in values come from.
type Origin struct {
	ExeDir string
	// ConfigDir is %APPDATA%.
	ConfigDir string
	// BakedRepo is the checkout's path given at build time, or "".
	BakedRepo string
}

type settingsFile struct {
	RepoPath            *string `json:"repoPath"`
	NodePath            *string `json:"nodePath"`
	Port                *int    `json:"port"`
	StartServerOnLaunch *bool   `json:"startServerOnLaunch"`
}

// LoadSettings reads settings.json next to the .exe if there is one, else in %APPDATA%\wing-mcp-tray.
func LoadSettings(origin Origin) (Settings, error) {
	s := Settings{
		RepoPath:            defaultRepo(origin),
		Port:                defaultPort,
		StartServerOnLaunch: true,
		File:                filepath.Join(origin.ExeDir, SettingsName),
	}
	if !exists(s.File) {
		s.File = filepath.Join(origin.ConfigDir, "wing-mcp-tray", SettingsName)
	}

	var file settingsFile
	if err := readJSON(s.File, &file); errors.Is(err, fs.ErrNotExist) {
		return s, nil
	} else if err != nil {
		return s, err
	}
	if file.RepoPath != nil && *file.RepoPath != "" {
		s.RepoPath = expandHome(*file.RepoPath)
	}
	if file.NodePath != nil {
		s.NodePath = expandHome(*file.NodePath)
	}
	if file.Port != nil {
		if *file.Port < 1 || *file.Port > 65535 {
			return s, fmt.Errorf("%s: port %d is not between 1 and 65535", s.File, *file.Port)
		}
		s.Port = *file.Port
	}
	if file.StartServerOnLaunch != nil {
		s.StartServerOnLaunch = *file.StartServerOnLaunch
	}
	return s, nil
}

// SetStartServerOnLaunch saves the one setting the menu changes, and leaves the rest of the file as it is.
func (s *Settings) SetStartServerOnLaunch(on bool) error {
	values := map[string]json.RawMessage{}
	if err := readJSON(s.File, &values); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	values["startServerOnLaunch"] = json.RawMessage(strconv.FormatBool(on))
	data, err := json.MarshalIndent(values, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(s.File), 0o755); err != nil {
		return err
	}
	temp := s.File + ".tmp"
	if err := os.WriteFile(temp, append(data, '\n'), 0o644); err != nil {
		return err
	}
	if err := os.Rename(temp, s.File); err != nil {
		return err
	}
	s.StartServerOnLaunch = on
	return nil
}

// defaultRepo is the path given at build time, else the checkout the .exe is in (it is built in
// windows/build), else the folder above the .exe's.
func defaultRepo(origin Origin) string {
	if origin.BakedRepo != "" {
		return origin.BakedRepo
	}
	for dir := origin.ExeDir; ; dir = filepath.Dir(dir) {
		var pkg struct {
			Name string `json:"name"`
		}
		if readJSON(filepath.Join(dir, "package.json"), &pkg) == nil && strings.HasSuffix(pkg.Name, packageName) {
			return dir
		}
		if filepath.Dir(dir) == dir {
			return filepath.Dir(origin.ExeDir)
		}
	}
}

// CheckRepo says why RepoPath cannot be the server's checkout, or nil.
func (s *Settings) CheckRepo() error {
	if exists(filepath.Join(s.RepoPath, "package.json")) {
		return nil
	}
	return fmt.Errorf("The wing-mcp-server checkout is not in %s (no package.json there).\n\n"+
		"Put this program inside the checkout, or create %s with:\n\n{ \"repoPath\": \"C:/path/to/wing-mcp-server\" }", s.RepoPath, s.File)
}

// EntryPoint is what node runs, relative to the checkout. It is also how a server left by an earlier
// run of the app is recognised.
const EntryPoint = "dist/index.js"

// IsBuilt says whether `npm run build` made the dist/ there is: without its own package.json (a build by
// an earlier version, then a `git pull`), node cannot load it (scripts/check-dist.mjs says the same to
// `npm start`).
func (s *Settings) IsBuilt() bool {
	return exists(filepath.Join(s.RepoPath, "dist", "index.js")) && exists(filepath.Join(s.RepoPath, "dist", "package.json"))
}

// LogPath is where the server, the build and the app all write.
func (s *Settings) LogPath() string { return filepath.Join(s.RepoPath, "data", "prod.log") }

// PidPath has the name the macOS app gives it.
func (s *Settings) PidPath() string { return filepath.Join(s.RepoPath, "data", "menubar.pid") }

// DashboardURL is the dashboard on this machine.
func (s *Settings) DashboardURL() string { return fmt.Sprintf("http://localhost:%d", s.Port) }

// HealthURL is the server's anonymous health check.
func (s *Settings) HealthURL() string { return fmt.Sprintf("http://127.0.0.1:%d/health", s.Port) }

// PublicURL is server.publicUrl from data/config.json, or "" when it is unset, just the localhost
// default, or nothing a browser should be given.
func (s *Settings) PublicURL() string {
	var config struct {
		Server struct {
			PublicURL string `json:"publicUrl"`
		} `json:"server"`
	}
	if readJSON(filepath.Join(s.RepoPath, "data", "config.json"), &config) != nil {
		return ""
	}
	u, err := url.Parse(config.Server.PublicURL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return ""
	}
	switch u.Hostname() {
	case "", "localhost", "127.0.0.1":
		return ""
	}
	return u.String()
}

// Node is the node to run: nodePath, else the one on PATH, else where its installer puts it.
func (s *Settings) Node() (string, error) {
	name := s.NodePath
	if name == "" {
		name = "node"
	}
	path, err := exec.LookPath(name)
	if err == nil || s.NodePath != "" {
		return path, err
	}
	if installed := filepath.Join(os.Getenv("ProgramFiles"), "nodejs", "node.exe"); exists(installed) {
		return installed, nil
	}
	return "", err
}

// Npm is the npm that came with node, else the one on PATH. On Windows it is a .cmd: the plain `npm`
// next to it is a shell script.
func (s *Settings) Npm() (string, error) {
	name := "npm"
	if runtime.GOOS == "windows" {
		name = "npm.cmd"
	}
	if node, err := s.Node(); err == nil {
		if beside := filepath.Join(filepath.Dir(node), name); exists(beside) {
			return beside, nil
		}
	}
	return exec.LookPath(name)
}

// ChildEnv is env for node and npm: node's own folder first on PATH (npm and the build's scripts call
// `node`), and the port.
func (s *Settings) ChildEnv(env []string) []string {
	out := make([]string, 0, len(env)+2)
	path := ""
	for _, entry := range env {
		name, value, _ := strings.Cut(entry, "=")
		switch {
		// Windows usually spells it "Path", and takes either.
		case strings.EqualFold(name, "PATH"):
			path = value
		case strings.EqualFold(name, "PORT"):
		default:
			out = append(out, entry)
		}
	}
	if node, err := s.Node(); err == nil {
		path = strings.TrimSuffix(filepath.Dir(node)+string(os.PathListSeparator)+path, string(os.PathListSeparator))
	}
	return append(out, "PATH="+path, "PORT="+strconv.Itoa(s.Port))
}

func readJSON(path string, into any) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	// Notepad and PowerShell may start the file with a byte order mark.
	if err := json.Unmarshal(bytes.TrimPrefix(data, []byte("\xef\xbb\xbf")), into); err != nil {
		return fmt.Errorf("%s: %w", path, err)
	}
	return nil
}

func expandHome(path string) string {
	if rest, ok := strings.CutPrefix(path, "~"); ok && (rest == "" || rest[0] == '/' || rest[0] == '\\') {
		if home, err := os.UserHomeDir(); err == nil {
			return filepath.Join(home, rest)
		}
	}
	return filepath.FromSlash(path)
}

func exists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}
