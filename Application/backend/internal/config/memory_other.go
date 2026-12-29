//go:build !windows

package config

// totalRAMGB: not measured outside Windows; MEMORY_SAVER=on in .env turns the saver on there.
func totalRAMGB() float64 { return 0 }
