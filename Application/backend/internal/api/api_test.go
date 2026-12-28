package api

import (
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestArrayItems(t *testing.T) {
	for in, want := range map[string][]string{
		`{}`:                    {},
		`{1,2}`:                 {"1", "2"},
		`{"C:\\a, b.nef",D:/c}`: {`C:\a, b.nef`, "D:/c"},
		`{"say \"hi\""}`:        {`say "hi"`},
	} {
		if got := arrayItems(in); !reflect.DeepEqual(got, want) {
			t.Errorf("arrayItems(%s) = %q, want %q", in, got, want)
		}
	}
}

func TestCleanLabel(t *testing.T) {
	for in, want := range map[string]string{" Marriage /  Gaye   Holud ": "marriage/gaye holud", "Birthday": "birthday"} {
		if got, err := cleanLabel(in); err != nil || got != want {
			t.Errorf("cleanLabel(%q) = %q, %v", in, got, err)
		}
	}
	for _, in := range []string{"", " / ", "a/b/c", "a/", "People", "review - x", strings.Repeat("a", 61)} {
		if got, err := cleanLabel(in); err == nil {
			t.Errorf("cleanLabel(%q) = %q, want an error", in, got)
		}
	}
}

func TestLocalPathStaysInside(t *testing.T) {
	for _, bad := range []string{"", "..", "../x", "a/../../x", `..\x`, "C:/x", "/x", ".env", "a/.hidden"} {
		if got := localPath("base", bad); got != "" {
			t.Errorf("localPath(%q) = %q, want none", bad, got)
		}
	}
	if got := localPath("base", "a/b.jpg"); got != filepath.Join("base", "a", "b.jpg") {
		t.Errorf("localPath = %q", got)
	}
}

func TestFreeNameNeverOverwrites(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "a.jpg"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	taken := map[string]bool{}
	for _, want := range []string{"a (2).jpg", "a (3).jpg"} {
		if got := filepath.Base(freeName(dir, "a.jpg", taken)); got != want {
			t.Errorf("freeName = %q, want %q", got, want)
		}
	}
}

// Other web sites can send text/plain without asking first, so it must never count as a request body.
func TestReadBodyNeedsJSONType(t *testing.T) {
	for kind, want := range map[string]int{"application/json": 1, "application/json; charset=utf-8": 1, "text/plain": 0, "": 0} {
		r := httptest.NewRequest("POST", "/", strings.NewReader(`{"a":1}`))
		r.Header.Set("Content-Type", kind)
		if body, err := readBody(httptest.NewRecorder(), r); err != nil || len(body) != want {
			t.Errorf("%q: %v, %v", kind, body, err)
		}
	}
}

func TestPeopleSearch(t *testing.T) {
	for _, c := range []struct {
		q                    string
		name, phone, cluster any
		unnamed              bool
	}{
		{"  ", nil, nil, nil, false},
		{"Riya", "%Riya%", nil, nil, false},
		{"50%_a", `%50\%\_a%`, nil, nil, false},
		{"PERSON 5", "%PERSON 5%", nil, 5, false},
		{"Per", "%Per%", nil, nil, true},
		{"12", "%12%", nil, 12, false},
		{"249", "%249%", "%249", 249, false},
		{"+91 98765-43210", "%+91 98765-43210%", "%9876543210", nil, false},
	} {
		name, phone, cluster, unnamed := peopleSearch(c.q)
		if name != c.name || phone != c.phone || cluster != c.cluster || unnamed != c.unnamed {
			t.Errorf("%q: got %v, %v, %v, %v", c.q, name, phone, cluster, unnamed)
		}
	}
}
