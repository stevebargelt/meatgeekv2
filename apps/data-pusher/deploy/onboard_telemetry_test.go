package deploy

// #584: onboarding turns the Device's telemetry on. onboard-pi.sh fetches the
// collector release, hands it to the Pi with its config and unit, adds the
// RSA certificate the Pi made to the device-telemetry app (named by the device
// id), and passes the app and the ingestion endpoints to the start phase.

import (
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha1" //nolint:gosec // Entra names a certificate by its SHA-1 thumbprint
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/hex"
	"encoding/pem"
	"math/big"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

// writeRSACert writes a self-signed RSA certificate, as remote-install.sh
// makes one on the Pi, and returns its path.
func (e *env) writeRSACert(name, cn string) string {
	e.t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		e.t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(2),
		Subject:      pkix.Name{CommonName: cn, Organization: []string{"MeatGeek"}},
		NotBefore:    time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC),
		NotAfter:     time.Date(2036, 1, 1, 0, 0, 0, 0, time.UTC),
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		e.t.Fatal(err)
	}
	pemBytes := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	lines := strings.Split(string(pemBytes), "\n")
	pemMu.Lock()
	pemBodies = append(pemBodies, lines[1:len(lines)-2]...)
	pemMu.Unlock()
	path := filepath.Join(e.dir, name)
	if err := os.WriteFile(path, pemBytes, 0o644); err != nil {
		e.t.Fatal(err)
	}
	return path
}

// collectorVersion is BUILDER_VERSION in apps/collector/build.sh: the release
// onboarding installs.
func collectorVersion(t *testing.T) string {
	t.Helper()
	m := regexp.MustCompile(`(?m)^BUILDER_VERSION=([0-9.]+)$`).FindSubmatch(mustRead(t, "../../collector/build.sh"))
	if m == nil {
		t.Fatal("no BUILDER_VERSION in apps/collector/build.sh")
	}
	return string(m[1])
}

// release publishes a collector release whose arm64 binary is content, with a
// SHA256SUMS in sha256sum's format that lists it.
func (e *onboardEnv) release(content string) {
	e.t.Helper()
	dir := filepath.Join(e.fixtures, "curl")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		e.t.Fatal(err)
	}
	v := collectorVersion(e.t)
	arm64 := "meatgeek-otelcol_" + v + "_linux_arm64"
	sum := sha256.Sum256([]byte(content))
	sums := strings.Repeat("ab", 32) + "  meatgeek-otelcol_" + v + "_linux_armv7\n" +
		hex.EncodeToString(sum[:]) + "  " + arm64 + "\n"
	for name, body := range map[string]string{arm64: content, "SHA256SUMS": sums} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o644); err != nil {
			e.t.Fatal(err)
		}
	}
}

func (e *onboardEnv) telemetryThumbprints() (hexThumb, b64Thumb string) {
	e.t.Helper()
	block, _ := pem.Decode(mustRead(e.t, e.telemetry))
	sum := sha1.Sum(block.Bytes) //nolint:gosec // the thumbprint Entra reports
	return strings.ToUpper(hex.EncodeToString(sum[:])), base64.StdEncoding.EncodeToString(sum[:])
}

// An enrolled Pi set up before #584: DPS already holds its certificate, the
// app holds no telemetry certificate. The re-run adds it and starts the
// collector with the app and the endpoints.
func TestOnboardRerunOnAnEnrolledPiTurnsTelemetryOn(t *testing.T) {
	t.Parallel()
	e := newOnboardEnv(t)
	e.reply("iot_dps_enrollment_show", enrollmentOut("enabled", certThumbprint(t, e.cert)), 0, "")
	r := e.run(nil, piHost)
	if r.code != 0 || r.stdout != unclaimedOutput(derivedID) {
		t.Fatalf("exit %d, stdout:\n%s\nstderr:\n%s", r.code, r.stdout, r.stderr)
	}
	if !strings.Contains(r.stderr, "unchanged "+derivedID) {
		t.Errorf("the enrollment was not left unchanged:\n%s", r.stderr)
	}
	if got := telemetryWrites(r.calls); len(got) != 1 || !strings.HasPrefix(got[0], "ad app credential reset") {
		t.Errorf("telemetry app writes: %v", got)
	}
	start := find(r.calls, func(c call) bool {
		return c.tool == "ssh" && strings.Contains(remoteCommand(c), "remote-install.sh start ")
	})
	if len(start) != 1 || remoteCommand(start[0]) != "sudo bash "+remoteDir+"/remote-install.sh "+strings.Join(startArgs(), " ") {
		t.Errorf("start: %v", start)
	}
}

// A second run on a Pi whose certificate the app already holds changes
// nothing on the app, whichever form Entra reports the thumbprint in.
func TestOnboardTelemetryCertificateAlreadyHeld(t *testing.T) {
	t.Parallel()
	for name, form := range map[string]func(e *onboardEnv) string{
		"hex":    func(e *onboardEnv) string { h, _ := e.telemetryThumbprints(); return h },
		"base64": func(e *onboardEnv) string { _, b := e.telemetryThumbprints(); return b },
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			e := newOnboardEnv(t)
			e.reply("ad_app_credential_list", "key-1\t"+form(e)+"\n", 0, "")
			r := e.run(nil, piHost)
			if r.code != 0 {
				t.Fatalf("exit %d\nstderr:\n%s", r.code, r.stderr)
			}
			if got := telemetryWrites(r.calls); len(got) != 0 {
				t.Errorf("changed the app: %v", got)
			}
			if !strings.Contains(r.stderr, "telemetry certificate unchanged "+derivedID) {
				t.Errorf("stderr:\n%s", r.stderr)
			}
			list := find(r.calls, func(c call) bool {
				return c.tool == "az" && strings.HasPrefix(strings.Join(c.args, " "), "ad app credential list")
			})
			if len(list) != 1 || strings.Join(list[0].args, " ") != "ad app credential list --id "+telemetryAppID+
				" --cert --query [?displayName=='"+derivedID+"'].[keyId, customKeyIdentifier] --output tsv" {
				t.Errorf("credential list: %v", list)
			}
		})
	}
}

// A Pi set up again from scratch makes a new key: the new certificate goes in
// first, then the old one under the same name comes out.
func TestOnboardTelemetryCertificateReplaced(t *testing.T) {
	t.Parallel()
	e := newOnboardEnv(t)
	e.reply("ad_app_credential_list", "old-key\t0123456789ABCDEF0123456789ABCDEF01234567\n", 0, "")
	r := e.run(nil, piHost)
	if r.code != 0 {
		t.Fatalf("exit %d\nstderr:\n%s", r.code, r.stderr)
	}
	got := telemetryWrites(r.calls)
	if len(got) != 2 || !strings.HasPrefix(got[0], "ad app credential reset ") ||
		got[1] != "ad app credential delete --id "+telemetryAppID+" --key-id old-key --cert" {
		t.Errorf("telemetry app writes: %v", got)
	}
}

// rerun forgets how often each az command was called, so the replyNth answers
// apply again to the next run.
func (e *onboardEnv) rerun(args ...string) onboardResult {
	e.t.Helper()
	counts, err := filepath.Glob(filepath.Join(e.fixtures, "*.count"))
	if err != nil {
		e.t.Fatal(err)
	}
	for _, c := range counts {
		if err := os.Remove(c); err != nil {
			e.t.Fatal(err)
		}
	}
	return e.run(nil, args...)
}

// Partial failure, order and retry: the app write fails after each step, the
// run stops before the Pi starts anything, and a re-run finishes the job.
func TestOnboardTelemetryCertificateFailsThenRetries(t *testing.T) {
	t.Parallel()
	const old = "old-key\t0123456789ABCDEF0123456789ABCDEF01234567\n"
	started := func(r onboardResult) bool { return contains(steps(r.calls), "start") }

	t.Run("the add fails", func(t *testing.T) {
		t.Parallel()
		e := newOnboardEnv(t)
		e.reply("ad_app_credential_list", old, 0, "")
		e.reply("ad_app_credential_reset", "", 1, "ERROR: Insufficient privileges\n")
		r := e.run(nil, piHost)
		if r.code == 0 || started(r) {
			t.Fatalf("exit %d, started %v\nstderr:\n%s", r.code, started(r), r.stderr)
		}
		// Nothing was added, so the old certificate stays: the Pi is no worse off.
		if got := telemetryWrites(r.calls); len(got) != 1 || !strings.HasPrefix(got[0], "ad app credential reset ") {
			t.Errorf("telemetry app writes: %v", got)
		}
		e.reply("ad_app_credential_reset", "", 0, "")
		r = e.rerun(piHost)
		if r.code != 0 || !started(r) {
			t.Fatalf("retry: exit %d\nstderr:\n%s", r.code, r.stderr)
		}
		if got := telemetryWrites(r.calls); len(got) != 2 || !strings.HasPrefix(got[0], "ad app credential reset ") ||
			!strings.HasPrefix(got[1], "ad app credential delete ") {
			t.Errorf("retry: telemetry app writes: %v", got)
		}
	})

	t.Run("the delete fails after the add", func(t *testing.T) {
		t.Parallel()
		e := newOnboardEnv(t)
		e.reply("ad_app_credential_list", old, 0, "")
		e.reply("ad_app_credential_delete", "", 1, "ERROR: Insufficient privileges\n")
		r := e.run(nil, piHost)
		if r.code == 0 || started(r) {
			t.Fatalf("exit %d, started %v\nstderr:\n%s", r.code, started(r), r.stderr)
		}
		// The app now holds the new certificate and the stale one.
		hexThumb, _ := e.telemetryThumbprints()
		e.reply("ad_app_credential_list", "new-key\t"+hexThumb+"\n"+old, 0, "")
		e.reply("ad_app_credential_delete", "", 0, "")
		r = e.rerun(piHost)
		if r.code != 0 || !started(r) {
			t.Fatalf("retry: exit %d\nstderr:\n%s", r.code, r.stderr)
		}
		if got := telemetryWrites(r.calls); len(got) != 1 ||
			got[0] != "ad app credential delete --id "+telemetryAppID+" --key-id old-key --cert" {
			t.Errorf("retry: telemetry app writes: %v", got)
		}
		if !strings.Contains(r.stderr, "telemetry certificate unchanged "+derivedID) {
			t.Errorf("retry: stderr:\n%s", r.stderr)
		}
	})
}

func TestOnboardTelemetryCertificateMustBeRSA(t *testing.T) {
	t.Parallel()
	e := newOnboardEnv(t)
	e.telemetry, _ = e.writeCert("ecdsa-telemetry.crt", derivedID)
	r := e.run(nil, piHost)
	if r.code != 1 || !strings.Contains(r.stderr, "not an RSA certificate") {
		t.Errorf("exit %d\nstderr:\n%s", r.code, r.stderr)
	}
	if got := telemetryWrites(r.calls); len(got) != 0 {
		t.Errorf("changed the app: %v", got)
	}
	if contains(steps(r.calls), "start") {
		t.Errorf("started without telemetry")
	}
}

// Telemetry is checked before anything changes: no app, no endpoints, no
// tenant, a release that does not match its SHA256SUMS.
func TestOnboardTelemetryPreflightFailures(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name  string
		setup func(e *onboardEnv)
		want  string
	}{
		{"no app", func(e *onboardEnv) { e.reply("ad_app_list", "", 0, "") },
			"there is no Entra app named meatgeek-v2-dev-device-telemetry\n  fix: bash apps/infrastructure/bootstrap/bootstrap.sh"},
		{"two apps", func(e *onboardEnv) {
			e.reply("ad_app_list", telemetryAppID+"\n"+"22222222-3333-4444-5555-666666666666\n", 0, "")
		},
			"more than one Entra app is named meatgeek-v2-dev-device-telemetry"},
		{"no tenant", func(e *onboardEnv) { e.reply("account_show", "None\n", 0, "") }, "no usable tenant id"},
		{"no OTLP DCE", func(e *onboardEnv) {
			e.replyNth("resource_show_dataCollectionEndpoints", 1, "", 3, "ERROR: (ResourceNotFound) not found\n")
		}, "meatgeek-v2-dev-otlp-dce is not in " + rg + ": the environment's Terraform has not turned on Device telemetry"},
		// az prints a null as None, which the character check alone lets through.
		{"DCR without an id", func(e *onboardEnv) { e.replyNth("resource_show_dataCollectionRules", 1, "None\n", 0, "") },
			"meatgeek-v2-dev-otlp-dcr returned no usable properties.immutableId"},
		{"DCR id with a space", func(e *onboardEnv) { e.replyNth("resource_show_dataCollectionRules", 1, "dcr-1 x\n", 0, "") },
			"meatgeek-v2-dev-otlp-dcr returned no usable properties.immutableId"},
		{"tampered release", func(e *onboardEnv) {
			e.release("stand-in collector\n")
			if err := os.WriteFile(filepath.Join(e.fixtures, "curl", "meatgeek-otelcol_"+collectorVersion(t)+"_linux_arm64"),
				[]byte("something else\n"), 0o644); err != nil {
				t.Fatal(err)
			}
		}, "does not match SHA256SUMS"},
		{"no release", func(e *onboardEnv) {
			if err := os.RemoveAll(filepath.Join(e.fixtures, "curl")); err != nil {
				t.Fatal(err)
			}
		}, "could not download https://github.com/stevebargelt/meatgeekv2/releases/download/collector-v"},
		{"curl missing", func(e *onboardEnv) {
			if err := os.Remove(filepath.Join(e.bin, "curl")); err != nil {
				t.Fatal(err)
			}
		}, "fix: brew install curl"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()
			e := newOnboardEnv(t)
			c.setup(e)
			r := e.run(nil, piHost)
			if r.code == 0 || r.stdout != "" || !strings.Contains(r.stderr, c.want) {
				t.Errorf("exit %d, stdout %q\nstderr:\n%s\nwant it to contain %q", r.code, r.stdout, r.stderr, c.want)
			}
			if w := remoteWrites(r.calls); len(w) != 0 {
				t.Errorf("changed the Pi: %v", w)
			}
			for _, call := range r.calls {
				if call.tool == "az" && (contains(call.args, "enrollment") || contains(call.args, "credential")) {
					t.Errorf("touched Azure: %s", call)
				}
			}
		})
	}
}

// --collector installs a local build instead of the release.
func TestOnboardLocalCollector(t *testing.T) {
	t.Parallel()
	e := newOnboardEnv(t)
	local := filepath.Join(e.dir, "meatgeek-otelcol_local")
	if err := os.WriteFile(local, []byte("local collector\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	r := e.run(nil, piHost, "--collector", local)
	if r.code != 0 {
		t.Fatalf("exit %d\nstderr:\n%s", r.code, r.stderr)
	}
	if got := find(r.calls, func(c call) bool { return c.tool == "curl" }); len(got) != 0 {
		t.Errorf("downloaded with --collector: %v", got)
	}
	if got, _ := os.ReadFile(filepath.Join(e.upload, "meatgeek-otelcol")); string(got) != "local collector\n" {
		t.Errorf("uploaded collector: %q", got)
	}
	if r := e.run(nil, piHost, "--collector", filepath.Join(e.dir, "missing")); r.code != 2 || len(r.calls) != 0 {
		t.Errorf("a missing --collector: exit %d, calls %v", r.code, r.calls)
	}
}

func TestOnboardResourceGroupNamesTheTelemetryResources(t *testing.T) {
	t.Parallel()
	e := newOnboardEnv(t)
	if r := e.run(nil, piHost, "--resource-group", "my-group"); r.code != 2 || len(r.calls) != 0 ||
		!strings.Contains(r.stderr, "does not end in -rg") {
		t.Errorf("exit %d, calls %v\nstderr:\n%s", r.code, r.calls, r.stderr)
	}
}

// #585: revoke removed the Device's certificate from the app. Bringing the
// Pi back (REINSTATE=1) finds none under its name and adds the Pi's
// certificate again.
func TestOnboardAfterRevokeRegistersTheCertificateAgain(t *testing.T) {
	t.Parallel()
	e := newOnboardEnv(t)
	e.reply("iot_dps_enrollment_show", enrollmentOut("disabled", certThumbprint(t, e.cert)), 0, "")
	e.reply("iot_hub_device-identity_show", "disabled\n", 0, "")
	e.reply("ad_app_credential_list", "", 0, "")
	r := e.run([]string{"REINSTATE=1"}, piHost)
	if r.code != 0 || r.stdout != unclaimedOutput(derivedID) || !strings.Contains(r.stderr, "reinstated "+derivedID) {
		t.Fatalf("exit %d, stdout:\n%s\nstderr:\n%s", r.code, r.stdout, r.stderr)
	}
	got := telemetryWrites(r.calls)
	if len(got) != 1 || !strings.HasPrefix(got[0], "ad app credential reset --id "+telemetryAppID+" --cert @") ||
		!strings.HasSuffix(got[0], " --append --display-name "+derivedID+" --output none") {
		t.Errorf("telemetry app writes: %v", got)
	}
	if !strings.Contains(r.stderr, "telemetry certificate added "+derivedID) {
		t.Errorf("stderr:\n%s", r.stderr)
	}
}
