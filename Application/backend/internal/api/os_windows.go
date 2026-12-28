package api

import (
	"errors"
	"log"
	"os"
	"os/exec"
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

func explorer(target string, selectIt bool) *exec.Cmd {
	cmd := exec.Command("explorer.exe")
	// explorer wants /select,"C:\path" as one raw argument (Windows paths cannot contain ")
	line := `explorer.exe "` + target + `"`
	if selectIt {
		line = `explorer.exe /select,"` + target + `"`
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{CmdLine: line}
	return cmd
}

func hideConsole(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windows.CREATE_NO_WINDOW}
}

// One Windows job object for every script: Windows ends them all when this server ends, however
// that happens. Else a pipeline step could go on alone while its import is shown as paused.
var jobObject = sync.OnceValues(func() (windows.Handle, error) {
	h, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return 0, err
	}
	info := windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION{}
	info.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	_, err = windows.SetInformationJobObject(h, windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&info)), uint32(unsafe.Sizeof(info)))
	return h, err
})

func tieToServer(p *os.Process) {
	job, err := jobObject()
	if err == nil {
		var h windows.Handle
		if h, err = windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE, false, uint32(p.Pid)); err == nil {
			err = windows.AssignProcessToJobObject(job, h)
			_ = windows.CloseHandle(h)
		}
	}
	if err != nil {
		log.Println("this script may go on when the server stops:", err)
	}
}

func isOtherDrive(err error) bool { return errors.Is(err, windows.ERROR_NOT_SAME_DEVICE) }

func moveError(err error) string {
	switch {
	case errors.Is(err, windows.ERROR_SHARING_VIOLATION), errors.Is(err, windows.ERROR_LOCK_VIOLATION):
		return "the file is open in another program"
	case errors.Is(err, windows.ERROR_ACCESS_DENIED):
		return "Windows refused access to the file (open or read-only?)"
	case errors.Is(err, windows.ERROR_DISK_FULL), errors.Is(err, windows.ERROR_HANDLE_DISK_FULL):
		return "the disk is full"
	}
	return errText(err)
}
