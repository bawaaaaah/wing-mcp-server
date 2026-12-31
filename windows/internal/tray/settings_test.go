package tray

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestDefaults(t *testing.T) {
	root := t.TempDir()
	origin := Origin{ExeDir: filepath.Join(root, "windows", "build"), ConfigDir: filepath.Join(root, "appdata")}
	s, err := LoadSettings(origin)
	if err != nil {
		t.Fatal(err)
	}
	equal(t, "port", s.Port, 8787)
	equal(t, "start", s.StartServerOnLaunch, true)
	equal(t, "file", s.File, filepath.Join(root, "appdata", "wing-mcp-tray", "settings.json"))
	equal(t, "repo with none around", s.RepoPath, filepath.Join(root, "windows"))
	if err := s.CheckRepo(); err == nil || !strings.Contains(err.Error(), s.File) {
		t.Errorf("CheckRepo: %v", err)
	}

	write(t, filepath.Join(root, "package.json"), `{"name":"@bawaaaaah/wing-mcp-server"}`)
	s, _ = LoadSettings(origin)
	equal(t, "repo from windows/build", s.RepoPath, root)
	equal(t, "CheckRepo", s.CheckRepo(), nil)

	origin.BakedRepo = "/baked"
	s, _ = LoadSettings(origin)
	equal(t, "baked repo", s.RepoPath, "/baked")
}

func TestSettingsFile(t *testing.T) {
	root := t.TempDir()
	origin := Origin{ExeDir: filepath.Join(root, "bin"), ConfigDir: root, BakedRepo: "/baked"}
	appData := filepath.Join(root, "wing-mcp-tray", "settings.json")
	write(t, appData, "\ufeff"+`{"repoPath":"/repo","nodePath":"~/node","port":9000,"startServerOnLaunch":false,"other":[1]}`)
	s, err := LoadSettings(origin)
	if err != nil {
		t.Fatal(err)
	}
	home, _ := os.UserHomeDir()
	equal(t, "repo", s.RepoPath, "/repo")
	equal(t, "node", s.NodePath, filepath.Join(home, "node"))
	equal(t, "port", s.Port, 9000)
	equal(t, "start", s.StartServerOnLaunch, false)

	if err := s.SetStartServerOnLaunch(true); err != nil {
		t.Fatal(err)
	}
	s, _ = LoadSettings(origin)
	equal(t, "start once changed", s.StartServerOnLaunch, true)
	equal(t, "port once changed", s.Port, 9000)
	text, _ := os.ReadFile(appData)
	equal(t, "unknown key kept", strings.Contains(string(text), `"other"`), true)

	write(t, filepath.Join(root, "bin", "settings.json"), `{"port":9001}`)
	s, _ = LoadSettings(origin)
	equal(t, "port from next to the .exe", s.Port, 9001)
}

func TestSettingsFileIsCreated(t *testing.T) {
	origin := Origin{ExeDir: t.TempDir(), ConfigDir: t.TempDir()}
	s, _ := LoadSettings(origin)
	if err := s.SetStartServerOnLaunch(false); err != nil {
		t.Fatal(err)
	}
	s, _ = LoadSettings(origin)
	equal(t, "start", s.StartServerOnLaunch, false)
}

func TestABadSettingsFileIsRefusedAndKept(t *testing.T) {
	for _, text := range []string{`{"repoPath":"C:\Users"}`, `{"port":70000}`, `{"port":"8787"}`} {
		dir := t.TempDir()
		file := filepath.Join(dir, "settings.json")
		write(t, file, text)
		if _, err := LoadSettings(Origin{ExeDir: dir}); err == nil || !strings.Contains(err.Error(), file) {
			t.Errorf("%s: %v", text, err)
		}
	}
	dir := t.TempDir()
	s := Settings{File: filepath.Join(dir, "settings.json")}
	write(t, s.File, "{oops")
	if s.SetStartServerOnLaunch(true) == nil {
		t.Error("a file that cannot be read was replaced")
	}
}

func TestPublicURL(t *testing.T) {
	s := newCheckout(t)
	for config, want := range map[string]string{
		`{"server":{"publicUrl":"https://wing.example.com/x"}}`: "https://wing.example.com/x",
		`{"server":{"publicUrl":"http://localhost:8787"}}`:      "",
		`{"server":{"publicUrl":"http://127.0.0.1:8787"}}`:      "",
		`{"server":{"publicUrl":"file://host/calc.exe"}}`:       "",
		`{"server":{"publicUrl":"calc.exe"}}`:                   "",
		`{"server":{}}`:                                         "",
		`{}`:                                                    "",
		`not json`:                                              "",
	} {
		write(t, filepath.Join(s.RepoPath, "data", "config.json"), config)
		equal(t, config, s.PublicURL(), want)
	}
	os.Remove(filepath.Join(s.RepoPath, "data", "config.json"))
	equal(t, "no config", s.PublicURL(), "")
}

func TestIsBuiltNeedsBothFiles(t *testing.T) {
	s := newCheckout(t)
	equal(t, "built", s.IsBuilt(), true)
	os.Remove(filepath.Join(s.RepoPath, "dist", "package.json"))
	equal(t, "built by an earlier version", s.IsBuilt(), false)
}

func TestChildEnv(t *testing.T) {
	s := newCheckout(t)
	env := s.ChildEnv([]string{"Path=/usr/bin", "port=1", "HOME=/h"})
	want := []string{"HOME=/h", "PATH=" + filepath.Dir(s.NodePath) + string(os.PathListSeparator) + "/usr/bin", "PORT=1"}
	if !slices.Equal(env, want) {
		t.Errorf("got %v, want %v", env, want)
	}
}

func TestNpmIsTheOneNextToNode(t *testing.T) {
	s := newCheckout(t)
	beside := filepath.Join(filepath.Dir(s.NodePath), "npm")
	write(t, beside, "")
	npm, err := s.Npm()
	equal(t, "npm", npm, beside)
	equal(t, "error", err, nil)
}
