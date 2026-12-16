//go:build testserver

package main

// The mock controller (make dev) must answer get_status in the shape the real
// controller does, because the data-pusher polls it in local development
// (#850). The golden file pins that shape: a gobot envelope whose `result` is
// the status as a JSON string. This test checks the envelope and the field
// names; the made-up values are free to differ from the golden file's.

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"sort"
	"strings"
	"testing"
	"time"
)

const (
	goldenFile = "../../libs/api-interfaces/test-vectors/controller-get-status.json"
	statusPath = "/api/robots/MeatGeekBot/commands/get_status"
	tempsPath  = "/api/robots/MeatGeekBot/commands/get_temps"
)

// fixedNow is the mock's clock in this test: no wall clock.
func fixedNow() time.Time { return time.Date(2026, 12, 8, 17, 30, 7, 0, time.UTC) }

// unwrap decodes a gobot envelope: {"result": "<json>"} into the inner object.
func unwrap(t *testing.T, body []byte) map[string]json.RawMessage {
	t.Helper()
	var env map[string]json.RawMessage
	if err := json.Unmarshal(body, &env); err != nil {
		t.Fatalf("body is not a JSON object: %v\n%s", err, body)
	}
	raw, ok := env["result"]
	if !ok {
		t.Fatalf("body has no gobot envelope (no 'result' field): %s", body)
	}
	var result string
	if err := json.Unmarshal(raw, &result); err != nil {
		t.Fatalf("'result' is not a JSON string: %v\n%s", err, body)
	}
	var inner map[string]json.RawMessage
	if err := json.Unmarshal([]byte(result), &inner); err != nil {
		t.Fatalf("'result' does not decode to a JSON object: %v\n%s", err, result)
	}
	return inner
}

func keys[V any](m map[string]V) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func get(t *testing.T, srv *httptest.Server, path string) []byte {
	t.Helper()
	// The data-pusher's poll: a GET with no body.
	resp, err := srv.Client().Get(srv.URL + path)
	if err != nil {
		t.Fatalf("GET %s: %v", path, err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read body: %v", err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET %s: status %d, body %s; want 200", path, resp.StatusCode, body)
	}
	return body
}

func TestMockGetStatus_HasGoldenShape(t *testing.T) {
	golden, err := os.ReadFile(goldenFile)
	if err != nil {
		t.Fatalf("read golden: %v", err)
	}
	want := unwrap(t, golden)
	var wantTemps map[string]json.RawMessage
	if err := json.Unmarshal(want["temps"], &wantTemps); err != nil {
		t.Fatalf("golden temps: %v", err)
	}

	srv := httptest.NewServer(newMockHandler(fixedNow))
	t.Cleanup(srv.Close)

	got := unwrap(t, get(t, srv, statusPath))
	if !reflect.DeepEqual(keys(got), keys(want)) {
		t.Errorf("status keys = %v; golden has %v", keys(got), keys(want))
	}
	var gotTemps map[string]json.RawMessage
	if err := json.Unmarshal(got["temps"], &gotTemps); err != nil {
		t.Fatalf("temps is not an object: %v", err)
	}
	if !reflect.DeepEqual(keys(gotTemps), keys(wantTemps)) {
		t.Errorf("temps keys = %v; golden has %v", keys(gotTemps), keys(wantTemps))
	}

	// The made-up values the issue keeps: smokerid meatgeek3, Food Ports 3
	// and 4 empty (null), and currentTime from the mock's clock.
	if s := string(got["smokerid"]); s != `"meatgeek3"` {
		t.Errorf("smokerid = %s; want \"meatgeek3\"", s)
	}
	for _, port := range []string{"food3Temp", "food4Temp"} {
		if s := string(gotTemps[port]); s != "null" {
			t.Errorf("%s = %s; want null (empty Port)", port, s)
		}
	}
	for _, port := range []string{"smokerTemp", "food1Temp", "food2Temp"} {
		var v float64
		if err := json.Unmarshal(gotTemps[port], &v); err != nil {
			t.Errorf("%s = %s; want a number", port, gotTemps[port])
		}
	}
	if s := string(got["currentTime"]); s != `"2026-12-08T17:30:07Z"` {
		t.Errorf("currentTime = %s; want the injected clock's time", s)
	}
}

func TestMockGetTemps_IsEnvelopedTemps(t *testing.T) {
	srv := httptest.NewServer(newMockHandler(fixedNow))
	t.Cleanup(srv.Close)

	got := unwrap(t, get(t, srv, tempsPath))
	want := []string{"food1Temp", "food2Temp", "food3Temp", "food4Temp", "smokerTemp"}
	if !reflect.DeepEqual(keys(got), want) {
		t.Errorf("get_temps keys = %v; want %v", keys(got), want)
	}
}

// TestMockTemps_Ranges keeps today's made-up ranges: smoker 215–235 °F,
// Food 1 160–170 °F, Food 2 141–149 °F, over a full cycle of the clock.
func TestMockTemps_Ranges(t *testing.T) {
	base := fixedNow()
	for s := 0; s < 40; s++ {
		now := base.Add(time.Duration(s) * time.Second)
		st := mockSource{now: func() time.Time { return now }}.Status()
		check := func(name string, v, lo, hi float64) {
			if v < lo || v > hi {
				t.Errorf("at +%ds %s = %v; want %v..%v", s, name, v, lo, hi)
			}
		}
		check("smoker", st.Temps.SmokerTemp, 215, 235)
		check("food1", st.Temps.Food1Temp, 160, 170)
		check("food2", st.Temps.Food2Temp, 141, 149)
	}
}

// The mock controller answers set_temperature_unit as the real one does
// (#1009), so the data-pusher's side of it can run against make dev.
func TestMockSetTemperatureUnit(t *testing.T) {
	srv := httptest.NewServer(newMockHandler(fixedNow))
	t.Cleanup(srv.Close)

	resp, err := srv.Client().Post(srv.URL+"/api/robots/MeatGeekBot/commands/set_temperature_unit",
		"application/json", strings.NewReader(`{"temperatureUnit":"celsius"}`))
	if err != nil {
		t.Fatalf("POST set_temperature_unit: %v", err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read body: %v", err)
	}
	got := unwrap(t, body)
	if s := string(got["temperatureUnit"]); resp.StatusCode != http.StatusOK || s != `"celsius"` || len(got) != 1 {
		t.Errorf("status %d, result %s; want 200 and {\"temperatureUnit\":\"celsius\"}", resp.StatusCode, body)
	}
}
