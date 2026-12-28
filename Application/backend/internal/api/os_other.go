//go:build !windows

package api

import (
	"errors"
	"os"
	"os/exec"
	"syscall"
)

func explorer(target string, _ bool) *exec.Cmd { return exec.Command("xdg-open", target) }

func hideConsole(*exec.Cmd) {}

func tieToServer(*os.Process) {}

func isOtherDrive(err error) bool { return errors.Is(err, syscall.EXDEV) }

func moveError(err error) string {
	switch {
	case errors.Is(err, syscall.EBUSY):
		return "the file is open in another program"
	case errors.Is(err, syscall.EACCES), errors.Is(err, syscall.EPERM):
		return "no permission to move the file"
	case errors.Is(err, syscall.ENOSPC):
		return "the disk is full"
	}
	return errText(err)
}
