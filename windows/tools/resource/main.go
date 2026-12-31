// Command resource writes what the Go linker adds to the .exe: its icon, its version and its manifest.
// The build scripts run it before `go build`, which picks up rsrc_windows_<arch>.syso by its name.
package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"log"
	"os"
	"strings"

	"github.com/bawaaaaah/wing-mcp-server/windows/internal/icon"
	"github.com/tc-hib/winres"
	"github.com/tc-hib/winres/version"
)

func main() {
	log.SetFlags(0)
	arch := flag.String("arch", "amd64", "GOARCH of the .exe")
	pkg := flag.String("package", "../package.json", "where the version comes from")
	flag.Parse()
	if err := write("rsrc_windows_"+*arch+".syso", *pkg, winres.Arch(*arch)); err != nil {
		log.Fatal(err)
	}
}

func write(path, packagePath string, arch winres.Arch) error {
	data, err := os.ReadFile(packagePath)
	if err != nil {
		return err
	}
	var pkg struct {
		Version string `json:"version"`
	}
	if err := json.Unmarshal(data, &pkg); err != nil {
		return err
	}

	resources := &winres.ResourceSet{}
	appIcon, err := winres.LoadICO(bytes.NewReader(icon.ICO(icon.Faders, icon.Blue)))
	if err != nil {
		return err
	}
	if err := resources.SetIcon(winres.Name("APPICON"), appIcon); err != nil {
		return err
	}
	resources.SetManifest(winres.AppManifest{
		Description:         "WING MCP tray app",
		Compatibility:       winres.Win10AndAbove,
		ExecutionLevel:      winres.AsInvoker,
		DPIAwareness:        winres.DPIPerMonitorV2,
		UseCommonControlsV6: true,
	})
	info := version.Info{}
	// Windows only knows numbers here.
	number, _, _ := strings.Cut(pkg.Version, "-")
	info.SetFileVersion(number)
	info.SetProductVersion(number)
	for key, value := range map[string]string{
		version.ProductName:      "WING MCP",
		version.FileDescription:  "WING MCP tray app",
		version.OriginalFilename: "WingMCPTray.exe",
		version.LegalCopyright:   "MIT License",
	} {
		if err := info.Set(version.LangDefault, key, value); err != nil {
			return err
		}
	}
	resources.SetVersionInfo(info)

	file, err := os.Create(path)
	if err != nil {
		return err
	}
	defer file.Close()
	return resources.WriteObject(file, arch)
}
