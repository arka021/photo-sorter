package config

import "testing"

func TestMemorySaverSetting(t *testing.T) {
	for setting, want := range map[string]bool{"on": true, " YES ": true, "1": true, "off": false, "no": false, "0": false} {
		if got := memorySaver(setting); got != want {
			t.Errorf("memorySaver(%q) = %v, want %v", setting, got, want)
		}
	}
	// auto: on only with 6 GB of RAM or less
	ram := totalRAMGB()
	if ram <= 0 {
		t.Skip("RAM size not known on this system")
	}
	if got, want := memorySaver("auto"), ram <= 6; got != want {
		t.Errorf("memorySaver(auto) with %.1f GB = %v, want %v", ram, got, want)
	}
}
