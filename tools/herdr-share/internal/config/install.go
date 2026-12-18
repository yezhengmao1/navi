package config

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
)

const shareAction = "mod.open:herdr-share"

func MuxPath() string {
	name := "hc"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	return filepath.Join(HomeDir(), "bin", name)
}

// Keep only the fields we own. Restoring whole files would undo unrelated edits.
type muxBackup struct {
	OriginalCore json.RawMessage `json:"original_core,omitempty"`
	AddedKey     string          `json:"added_key,omitempty"`
}

func appObject(name string) (map[string]json.RawMessage, error) {
	path := filepath.Join(HerdrAppDir(), name)
	obj := make(map[string]json.RawMessage)
	if err := readJSON(path, &obj); err != nil && !os.IsNotExist(err) {
		return nil, fmt.Errorf("read %s: %w", path, err)
	}
	if obj == nil {
		return nil, fmt.Errorf("expected JSON object in %s", path)
	}
	return obj, nil
}

func InstallMuxSettings() (string, error) {
	key := "ctrl-shift-s"
	if runtime.GOOS == "darwin" {
		key = "cmd-shift-s"
	}
	return updateMuxSettings(key)
}

func UninstallMuxSettings() error {
	_, err := updateMuxSettings("")
	return err
}

func updateMuxSettings(key string) (string, error) {
	settings, err := appObject("settings.json")
	if err != nil {
		return "", err
	}
	backupPath := filepath.Join(HerdrAppDir(), ".herdr-share-install.json")
	var backup muxBackup
	if err := readJSON(backupPath, &backup); err != nil && !os.IsNotExist(err) {
		return "", fmt.Errorf("read mux backup: %w", err)
	}
	var core string
	_ = json.Unmarshal(settings["core"], &core)
	install := key != ""
	if !install {
		key = backup.AddedKey
	}
	var keys, global map[string]json.RawMessage
	if key != "" {
		keys, err = appObject("keys.json")
		if err != nil {
			return "", err
		}
		global = make(map[string]json.RawMessage)
		if raw, ok := keys["global"]; ok {
			if json.Unmarshal(raw, &global) != nil || global == nil {
				return "", fmt.Errorf("expected global object in keys.json")
			}
		}
	}

	var binding string
	current, bound := global[key]
	_ = json.Unmarshal(current, &binding)
	changeKey := false
	if install {
		if core != MuxPath() {
			backup.OriginalCore = settings["core"]
		}
		settings["core"], _ = json.Marshal(MuxPath())
		if !bound {
			global[key], _ = json.Marshal(shareAction)
			backup.AddedKey = key
			changeKey = true
		} else if binding != shareAction {
			backup.AddedKey = ""
			key = ""
		}
		// Write before switching core so a failed install can still be undone.
		if err := writeJSONAtomic(backupPath, backup); err != nil {
			return "", err
		}
	} else {
		if len(backup.OriginalCore) == 0 {
			delete(settings, "core")
		} else {
			settings["core"] = backup.OriginalCore
		}
		if key != "" && binding == shareAction {
			delete(global, key)
			changeKey = true
		}
	}
	if install || core == MuxPath() {
		if err := writeJSONAtomic(filepath.Join(HerdrAppDir(), "settings.json"), settings); err != nil {
			return "", err
		}
	}
	if changeKey {
		keys["global"], err = json.Marshal(global)
		if err != nil {
			return "", err
		}
		if err := writeJSONAtomic(filepath.Join(HerdrAppDir(), "keys.json"), keys); err != nil {
			return "", err
		}
	}
	if !install {
		if err := os.Remove(backupPath); err != nil && !os.IsNotExist(err) {
			return "", err
		}
	}
	return key, nil
}
