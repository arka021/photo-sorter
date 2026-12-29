package config

import (
	"syscall"
	"unsafe"
)

// totalRAMGB is the PC's RAM in GB (0 when it cannot be told), from GlobalMemoryStatusEx.
func totalRAMGB() float64 {
	var status struct {
		length, load                                  uint32
		total, avail, totalPage, availPage            uint64
		totalVirtual, availVirtual, availExtendedVirt uint64
	}
	status.length = uint32(unsafe.Sizeof(status))
	proc := syscall.NewLazyDLL("kernel32.dll").NewProc("GlobalMemoryStatusEx")
	if ok, _, _ := proc.Call(uintptr(unsafe.Pointer(&status))); ok == 0 {
		return 0
	}
	return float64(status.total) / (1 << 30)
}
