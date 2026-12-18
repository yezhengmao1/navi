//go:build windows

package main

import (
	"os/exec"
	"syscall"
)

func detachCmd(cmd *exec.Cmd) {
	const createNoWindow = 0x08000000
	const detachedProcess = 0x00000008
	cmd.SysProcAttr = &syscall.SysProcAttr{
		CreationFlags: createNoWindow | detachedProcess,
		HideWindow:    true,
	}
}
