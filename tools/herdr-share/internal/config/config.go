package config

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

const InvitePrefix = "herdr-share://"

type Invite struct {
	Relay   string `json:"relay"`
	ShareID string `json:"share_id"`
	Token   string `json:"token"`
	Label   string `json:"label,omitempty"`
	Mode    string `json:"mode,omitempty"`
}

func EncodeInvite(inv Invite) (string, error) {
	inv.Relay = strings.TrimRight(strings.TrimSpace(inv.Relay), "/")
	raw, err := json.Marshal(inv)
	if err != nil {
		return "", err
	}
	return InvitePrefix + base64.RawURLEncoding.EncodeToString(raw), nil
}

func DecodeInvite(s string) (Invite, error) {
	s = strings.TrimSpace(s)
	if !strings.HasPrefix(s, InvitePrefix) {
		return Invite{}, errors.New("invite code must start with herdr-share://")
	}
	encoded := strings.TrimPrefix(s, InvitePrefix)
	raw, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil {
		// Also tolerate padded base64url.
		raw, err = base64.URLEncoding.DecodeString(encoded)
		if err != nil {
			return Invite{}, fmt.Errorf("invalid invite code encoding: %w", err)
		}
	}
	var inv Invite
	if err := json.Unmarshal(raw, &inv); err != nil {
		return Invite{}, fmt.Errorf("invalid invite payload: %w", err)
	}
	inv.Relay = strings.TrimRight(strings.TrimSpace(inv.Relay), "/")
	if inv.Relay == "" || inv.ShareID == "" || inv.Token == "" {
		return Invite{}, errors.New("invite code missing relay, share_id, or token")
	}
	return inv, nil
}

type AppConfig struct {
	RealHC       string `json:"real_hc,omitempty"`
	DefaultRelay string `json:"default_relay,omitempty"`
	RelaySecret  string `json:"relay_secret,omitempty"`
	GuestName    string `json:"guest_name,omitempty"`
}

type JoinEntry struct {
	Alias    string `json:"alias"`
	RelayURL string `json:"relay_url"`
	ShareID  string `json:"share_id"`
	Token    string `json:"token"`
	Label    string `json:"label,omitempty"`
	Mode     string `json:"mode,omitempty"`
	Name     string `json:"name,omitempty"`
	AddedAt  int64  `json:"added_at"`
}

type JoinsFile struct {
	Joins []JoinEntry `json:"joins"`
}

type HostEntry struct {
	ShareID     string   `json:"share_id"`
	HostSecret  string   `json:"host_secret"`
	GuestToken  string   `json:"guest_token"`
	Invite      string   `json:"invite"`
	WebURL      string   `json:"web_url,omitempty"`
	RelayURL    string   `json:"relay_url"`
	Machine     string   `json:"machine"`
	SpaceID     string   `json:"space_id"`
	SpaceName   string   `json:"space_name"`
	Terminals   []string `json:"terminals,omitempty"`
	Mode        string   `json:"mode"`
	EscapeGuard bool     `json:"escape_guard"`
	PID         int      `json:"pid"`
	StartedAt   int64    `json:"started_at"`
}

type HostsFile struct {
	Hosts []HostEntry `json:"hosts"`
}

func HomeDir() string {
	if d := os.Getenv("HERDR_SHARE_HOME"); d != "" {
		return d
	}
	h, _ := os.UserHomeDir()
	return filepath.Join(h, ".config", "herdr-share")
}

func HerdrAppDir() string {
	if d := os.Getenv("HERDR_APP_HOME"); d != "" {
		return d
	}
	h, _ := os.UserHomeDir()
	return filepath.Join(h, ".config", "herdr-app")
}

func ConfigPath() string { return filepath.Join(HomeDir(), "config.json") }
func JoinsPath() string  { return filepath.Join(HomeDir(), "joins.json") }
func HostsPath() string  { return filepath.Join(HomeDir(), "hosts.json") }
func RelayStatePath() string {
	return filepath.Join(HomeDir(), "relay.json")
}

func writeJSONAtomic(path string, v any) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	tmp := fmt.Sprintf("%s.tmp.%d", path, os.Getpid())
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		// A failed replacement must leave the user's existing configuration intact.
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func readJSON(path string, out any) error {
	raw, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	return json.Unmarshal(raw, out)
}

func LoadAppConfig() AppConfig {
	var cfg AppConfig
	_ = readJSON(ConfigPath(), &cfg)
	if cfg.DefaultRelay == "" {
		cfg.DefaultRelay = "http://127.0.0.1:17890"
	}
	if cfg.GuestName == "" {
		if u := os.Getenv("USERNAME"); u != "" {
			cfg.GuestName = u
		} else if u := os.Getenv("USER"); u != "" {
			cfg.GuestName = u
		} else {
			cfg.GuestName = "guest"
		}
	}
	return cfg
}

func SaveAppConfig(cfg AppConfig) error {
	return writeJSONAtomic(ConfigPath(), cfg)
}

func LoadJoins() JoinsFile {
	var jf JoinsFile
	_ = readJSON(JoinsPath(), &jf)
	return jf
}

func SaveJoins(jf JoinsFile) error {
	return writeJSONAtomic(JoinsPath(), jf)
}

func LoadHosts() HostsFile {
	var hf HostsFile
	_ = readJSON(HostsPath(), &hf)
	return hf
}

func SaveHosts(hf HostsFile) error {
	return writeJSONAtomic(HostsPath(), hf)
}

type RelayState struct {
	Listen string `json:"listen"`
	URL    string `json:"url"`
	PID    int    `json:"pid"`
}

func LoadRelayState() RelayState {
	var rs RelayState
	_ = readJSON(RelayStatePath(), &rs)
	return rs
}

func SaveRelayState(rs RelayState) error {
	return writeJSONAtomic(RelayStatePath(), rs)
}

// FindRealHC locates the real herdr-core binary without accidentally invoking ourselves.
func FindRealHC() (string, error) {
	selfExe, _ := os.Executable()
	selfInfo, _ := os.Stat(selfExe)
	isSelf := func(p string) bool {
		if p == "" {
			return false
		}
		info, err := os.Stat(p)
		if err != nil || info.IsDir() {
			return false
		}
		if selfInfo != nil && os.SameFile(selfInfo, info) {
			return true
		}
		return false
	}

	check := func(p string) bool {
		if p == "" || isSelf(p) {
			return false
		}
		info, err := os.Stat(p)
		if err != nil || info.IsDir() {
			return false
		}
		return true
	}

	if env := strings.TrimSpace(os.Getenv("HERDR_REAL_HC")); check(env) {
		return env, nil
	}
	cfg := LoadAppConfig()
	if check(cfg.RealHC) {
		return cfg.RealHC, nil
	}

	home, _ := os.UserHomeDir()
	exe := ""
	if runtime.GOOS == "windows" {
		exe = ".exe"
	}
	var candidates []string
	if runtime.GOOS == "windows" {
		localAppData := os.Getenv("LOCALAPPDATA")
		if localAppData == "" {
			localAppData = filepath.Join(home, "AppData", "Local")
		}
		candidates = append(candidates,
			filepath.Join(localAppData, "Programs", "herdr-core", "hc"+exe),
			filepath.Join(localAppData, "Programs", "herdr-core", "herdr-core"+exe),
			filepath.Join(home, ".cargo", "bin", "hc"+exe),
		)
	} else {
		candidates = append(candidates,
			filepath.Join(home, ".local", "bin", "hc"),
			filepath.Join(home, ".local", "bin", "herdr-core"),
			"/opt/homebrew/bin/hc",
			"/usr/local/bin/hc",
			filepath.Join(home, ".cargo", "bin", "hc"),
		)
		if runtime.GOOS == "darwin" {
			candidates = append(candidates,
				filepath.Join(home, ".local", "share", "herdr-core", "current", "Contents", "MacOS", "hc"),
			)
		}
	}

	// Also scan PATH entries.
	for _, dir := range filepath.SplitList(os.Getenv("PATH")) {
		if dir == "" {
			continue
		}
		candidates = append(candidates,
			filepath.Join(dir, "hc"+exe),
			filepath.Join(dir, "herdr-core"+exe),
		)
	}

	for _, c := range candidates {
		if !check(c) {
			continue
		}
		out, err := exec.Command(c, "--version").Output()
		if err == nil && strings.HasPrefix(strings.TrimSpace(string(out)), "hc ") {
			return c, nil
		}
	}
	return "", errors.New("could not find real herdr-core (hc); set HERDR_REAL_HC or ~/.config/herdr-share/config.json real_hc")
}

// SanitizeAlias makes a valid machine alias name for herdr-app (no slashes or spaces).
func SanitizeAlias(s string) string {
	s = strings.TrimSpace(s)
	var b strings.Builder
	for _, r := range s {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '-', r == '_':
			b.WriteRune(r)
		case r >= 0x4e00 && r <= 0x9fff: // CJK characters are great for readable aliases
			b.WriteRune(r)
		default:
			b.WriteByte('-')
		}
	}
	out := strings.Trim(b.String(), "-")
	if out == "" {
		return "shared"
	}
	return out
}
