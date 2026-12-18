package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func installFixture(t *testing.T) (string, string, string) {
	t.Helper()
	root := t.TempDir()
	t.Setenv("HERDR_APP_HOME", root)
	t.Setenv("HERDR_SHARE_HOME", filepath.Join(root, "share"))
	realHC := filepath.Join(root, "real-hc")
	writeFixture(t, realHC, "stub")
	t.Setenv("HERDR_REAL_HC", realHC)
	key := "ctrl-shift-s"
	if runtime.GOOS == "darwin" {
		key = "cmd-shift-s"
	}
	return filepath.Join(root, "settings.json"), filepath.Join(root, "keys.json"), key
}

func writeFixture(t *testing.T, path, value string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(value), 0o600); err != nil {
		t.Fatal(err)
	}
}

func readFixture(t *testing.T, path string) map[string]any {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var obj map[string]any
	if err := json.Unmarshal(data, &obj); err != nil {
		t.Fatal(err)
	}
	return obj
}

func TestMuxReinstallRestoresCustomCoreAndRemovesOwnKey(t *testing.T) {
	settings, keys, key := installFixture(t)
	writeFixture(t, settings, `{"core":"custom-hc","theme":"blue"}`)
	writeFixture(t, keys, `{"global":{"other":"keep"}}`)
	for range 2 {
		if err := cmdInstallMux(nil); err != nil || !isMuxInstalled() {
			t.Fatalf("install failed: %v", err)
		}
	}
	if readFixture(t, keys)["global"].(map[string]any)[key] != "mod.open:herdr-share" {
		t.Fatal("shortcut missing")
	}
	for range 2 {
		if err := cmdUninstallMux(); err != nil {
			t.Fatal(err)
		}
	}
	if obj := readFixture(t, settings); obj["core"] != "custom-hc" || obj["theme"] != "blue" {
		t.Fatalf("settings not restored: %v", obj)
	}
	if global := readFixture(t, keys)["global"].(map[string]any); len(global) != 1 || global["other"] != "keep" {
		t.Fatalf("unexpected bindings: %v", global)
	}
}

func TestMuxRespectsUserChanges(t *testing.T) {
	settings, keys, key := installFixture(t)
	if err := cmdInstallMux(nil); err != nil {
		t.Fatal(err)
	}
	writeFixture(t, settings, `{"core":"user-selected"}`)
	writeFixture(t, keys, `{"global":{"`+key+`":"user-action"}}`)
	if err := cmdUninstallMux(); err != nil {
		t.Fatal(err)
	}
	if readFixture(t, settings)["core"] != "user-selected" || readFixture(t, keys)["global"].(map[string]any)[key] != "user-action" {
		t.Fatal("overwrote user changes")
	}
}

func TestMuxKeepsExistingBinding(t *testing.T) {
	settings, keys, key := installFixture(t)
	writeFixture(t, keys, `{"global":{"`+key+`":"mod.open:herdr-share"}}`)
	if err := cmdInstallMux(nil); err != nil {
		t.Fatal(err)
	}
	if err := cmdUninstallMux(); err != nil {
		t.Fatal(err)
	}
	if _, ok := readFixture(t, settings)["core"]; ok || readFixture(t, keys)["global"].(map[string]any)[key] != "mod.open:herdr-share" {
		t.Fatal("did not preserve initial settings")
	}
}

func TestMuxRejectsInvalidKeysBeforeChangingCore(t *testing.T) {
	settings, keys, _ := installFixture(t)
	writeFixture(t, settings, `{"core":"original"}`)
	writeFixture(t, keys, `{"global":[]}`)
	if err := cmdInstallMux(nil); err == nil || readFixture(t, settings)["core"] != "original" {
		t.Fatal("expected invalid keys to stop install without switching core")
	}
	if _, ok := readFixture(t, keys)["global"].([]any); !ok {
		t.Fatal("overwrote invalid keys")
	}
}
