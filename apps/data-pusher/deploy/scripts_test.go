// Package deploy holds the operator scripts for the data pusher. These tests
// (HAR-135) run enrol-device.sh and revoke-device.sh with bash against a fake
// `az` on PATH: it records each invocation and answers from a per-test fixture
// directory, so the tests assert both the result line and the exact az calls
// without touching Azure.
package deploy

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha1" //nolint:gosec // DPS identifies certificates by SHA-1 thumbprint.
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"math/big"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

const (
	deviceID = "meatgeek-pi-7"
	rg       = "meatgeek-v2-dev-rg"
	dpsName  = "meatgeek-v2-dev-dps-abc"
	hubName  = "meatgeek-v2-dev-hub-abc"
	hubHost  = "meatgeek-v2-dev-hub-abc.azure-devices.net"
)

// fakeAz records its arguments, one invocation per line with the arguments
// separated by \x1f, and answers from $FAKE_AZ_DIR/<key>.{out,err,rc}. The
// key is the command words before the first option, joined by '_', plus the
// last segment of --resource-type when there is one (so the DPS and hub
// `resource list` calls can answer differently). The n-th call with a key
// answers from <key>.<n>.{out,err,rc} instead when <key>.<n>.rc exists
// (HAR-149: a second `enrollment show` asks for a different field). No
// fixture: exit 0, no output.
const fakeAz = `#!/usr/bin/env bash
set -u
{ for a in "$@"; do printf '%s\x1f' "$a"; done; printf '\n'; } >>"$FAKE_AZ_LOG"
key=""
words=1
prev=""
for a in "$@"; do
  case "$a" in
    -*) words=0 ;;
    *)
      if [[ $words -eq 1 ]]; then key="${key:+${key}_}$a"; fi
      if [[ "$prev" == "--resource-type" ]]; then key="${key}_${a##*/}"; fi
      ;;
  esac
  prev=$a
done
f="$FAKE_AZ_DIR/$key"
n=1
[[ -f "$f.count" ]] && n=$(( $(cat "$f.count") + 1 ))
echo "$n" >"$f.count"
[[ -f "$f.$n.rc" ]] && f="$f.$n"
[[ -f "$f.out" ]] && cat "$f.out"
[[ -f "$f.err" ]] && cat "$f.err" >&2
if [[ -f "$f.rc" ]]; then exit "$(cat "$f.rc")"; fi
exit 0
`

type env struct {
	t        *testing.T
	bin      string
	fixtures string
	log      string
	dir      string
}

func newEnv(t *testing.T) *env {
	t.Helper()
	dir := t.TempDir()
	e := &env{
		t:        t,
		bin:      filepath.Join(dir, "bin"),
		fixtures: filepath.Join(dir, "fixtures"),
		log:      filepath.Join(dir, "az.log"),
		dir:      dir,
	}
	for _, d := range []string{e.bin, e.fixtures} {
		if err := os.Mkdir(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(e.bin, "az"), []byte(fakeAz), 0o755); err != nil {
		t.Fatal(err)
	}
	// One DPS and one hub in the resource group, as in dev.
	e.reply("resource_list_provisioningServices", dpsName+"\n", 0, "")
	e.reply("resource_list_IotHubs", hubName+"\n", 0, "")
	e.reply("resource_show_IotHubs", hubHost+"\n", 0, "")
	// The device-telemetry app (#585: revoke removes the Device's certificate).
	e.reply("ad_app_list", telemetryAppID+"\n", 0, "")
	return e
}

func (e *env) reply(key, stdout string, rc int, stderr string) {
	e.t.Helper()
	base := filepath.Join(e.fixtures, key)
	write := func(path, s string) {
		if err := os.WriteFile(path, []byte(s), 0o644); err != nil {
			e.t.Fatal(err)
		}
	}
	write(base+".out", stdout)
	write(base+".err", stderr)
	write(base+".rc", strconv.Itoa(rc))
}

// replyNth answers the n-th call with key (counting from 1), as reply does
// for every other call.
func (e *env) replyNth(key string, n int, stdout string, rc int, stderr string) {
	e.t.Helper()
	e.reply(key+"."+strconv.Itoa(n), stdout, rc, stderr)
}

func (e *env) notFound(key string) {
	e.reply(key, "", 3, "ERROR: (ResourceNotFound) "+deviceID+" not found\n")
}

type result struct {
	code   int
	stdout string
	stderr string
	calls  [][]string
}

// run runs a script with bash, the fake az first on PATH, and checks on every
// run that the certificate PEM never reaches stdout or stderr.
func (e *env) run(script string, extraEnv []string, args ...string) result {
	e.t.Helper()
	cmd := exec.Command("bash", append([]string{script}, args...)...)
	var env []string
	for _, kv := range os.Environ() {
		if strings.HasPrefix(kv, "REINSTATE=") || strings.HasPrefix(kv, "PATH=") {
			continue
		}
		env = append(env, kv)
	}
	env = append(env,
		"PATH="+e.bin+string(os.PathListSeparator)+os.Getenv("PATH"),
		"FAKE_AZ_DIR="+e.fixtures,
		"FAKE_AZ_LOG="+e.log,
	)
	cmd.Env = append(env, extraEnv...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	err := cmd.Run()
	r := result{stdout: stdout.String(), stderr: stderr.String()}
	var exitErr *exec.ExitError
	switch {
	case err == nil:
	case errors.As(err, &exitErr):
		r.code = exitErr.ExitCode()
	default:
		e.t.Fatalf("running %s: %v", script, err)
	}
	r.calls = e.calls()
	for _, out := range []string{r.stdout, r.stderr} {
		assertNoPEM(e.t, out)
	}
	return r
}

func (e *env) calls() [][]string {
	e.t.Helper()
	b, err := os.ReadFile(e.log)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		e.t.Fatal(err)
	}
	var calls [][]string
	for _, line := range strings.Split(strings.TrimSuffix(string(b), "\n"), "\n") {
		calls = append(calls, strings.Split(strings.TrimSuffix(line, "\x1f"), "\x1f"))
	}
	// The log is per test; start the next run clean.
	if err := os.Remove(e.log); err != nil {
		e.t.Fatal(err)
	}
	return calls
}

// pemBodies holds the base64 lines of every certificate the tests wrote;
// the onboarding tests run in parallel, so it is guarded.
var (
	pemMu     sync.Mutex
	pemBodies []string
)

func assertNoPEM(t *testing.T, out string) {
	t.Helper()
	if strings.Contains(out, "-----BEGIN") || strings.Contains(out, "-----END") {
		t.Errorf("output contains a PEM marker:\n%s", out)
	}
	pemMu.Lock()
	bodies := append([]string(nil), pemBodies...)
	pemMu.Unlock()
	for _, body := range bodies {
		if strings.Contains(out, body) {
			t.Errorf("output contains certificate PEM content:\n%s", out)
		}
	}
}

// writeCert writes a self-signed certificate with the given subject CN and
// returns its path and its SHA-1 thumbprint as DPS reports it.
func (e *env) writeCert(name, cn string) (path, thumbprint string) {
	e.t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		e.t.Fatal(err)
	}
	// Fixed validity: the scripts never look at dates, and the test never
	// reads the clock.
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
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
	pemBodies = append(pemBodies, lines[1:len(lines)-2]...) // the base64 body lines
	pemMu.Unlock()
	path = filepath.Join(e.dir, name)
	if err := os.WriteFile(path, pemBytes, 0o644); err != nil {
		e.t.Fatal(err)
	}
	sum := sha1.Sum(der) //nolint:gosec // matching DPS's thumbprint
	return path, strings.ToUpper(hex.EncodeToString(sum[:]))
}

// --- expected az invocations -------------------------------------------------

func split(s string) []string { return strings.Fields(s) }

var (
	callExtension = split("extension show --name azure-iot --output none")
	callListDPS   = split("resource list --resource-group " + rg +
		" --resource-type Microsoft.Devices/provisioningServices --query [].name --output tsv")
	callListHub = split("resource list --resource-group " + rg +
		" --resource-type Microsoft.Devices/IotHubs --query [].name --output tsv")
	callHubHost = split("resource show --resource-group " + rg + " --name " + hubName +
		" --resource-type Microsoft.Devices/IotHubs --query properties.hostName --output tsv")
)

func callEnrollmentShow(auth string) []string {
	return append(split("iot dps enrollment show --dps-name "+dpsName+" --resource-group "+rg+
		" --enrollment-id "+deviceID+" --auth-type "+auth+" --query"),
		"[provisioningStatus, attestation.x509.clientCertificates.primary.info.sha1Thumbprint]",
		"--output", "tsv")
}

// enrollmentOut is what real az prints for callEnrollmentShow (HAR-149). The
// query is a JMESPath list of two scalars, and az's TSV output writes each
// item of a list as its own row (knack's _TsvOutput.dump), so the status and
// the thumbprint are on separate lines, not one tab-separated row. A null
// thumbprint is written as "None". The thumbprint itself is DPS's
// attestation.x509.clientCertificates.primary.info.sha1Thumbprint, upper-case
// hex, the same for --auth-type key and login (azure-iot returns DPS's JSON
// as is, and the auth type only picks the credential).
func enrollmentOut(status, thumbprint string) string {
	return status + "\n" + thumbprint + "\n"
}

// callEnrollmentCertificate is enrol-device.sh's fallback when DPS reports no
// thumbprint: it asks for the enrollment's certificate itself.
func callEnrollmentCertificate(auth string) []string {
	return append(split("iot dps enrollment show --dps-name "+dpsName+" --resource-group "+rg+
		" --enrollment-id "+deviceID+" --auth-type "+auth+" --query"),
		"attestation.x509.clientCertificates.primary.certificate",
		"--output", "tsv")
}

func callIdentityShow(auth string) []string {
	return split("iot hub device-identity show --hub-name " + hubName + " --resource-group " + rg +
		" --device-id " + deviceID + " --auth-type " + auth + " --query status --output tsv")
}

func callIdentityStatus(auth, status, reason string) []string {
	return split("iot hub device-identity update --hub-name " + hubName + " --resource-group " + rg +
		" --device-id " + deviceID + " --auth-type " + auth +
		" --status " + status + " --status-reason " + reason + " --output none")
}

func callCreate(auth, cert string) []string {
	return split("iot dps enrollment create --dps-name " + dpsName + " --resource-group " + rg +
		" --enrollment-id " + deviceID + " --auth-type " + auth +
		" --attestation-type x509 --certificate-path " + cert +
		" --device-id " + deviceID + " --provisioning-status enabled" +
		" --allocation-policy static --iot-hubs " + hubHost + " --output none")
}

func callUpdateCert(auth, cert string, extra ...string) []string {
	c := split("iot dps enrollment update --dps-name " + dpsName + " --resource-group " + rg +
		" --enrollment-id " + deviceID + " --auth-type " + auth + " --certificate-path " + cert)
	return append(append(c, extra...), "--output", "none")
}

func callDisableEnrollment(auth string) []string {
	return split("iot dps enrollment update --dps-name " + dpsName + " --resource-group " + rg +
		" --enrollment-id " + deviceID + " --auth-type " + auth +
		" --provisioning-status disabled --output none")
}

func discovery() [][]string { return [][]string{callExtension, callListDPS, callListHub} }

func calls(groups ...[][]string) [][]string {
	var all [][]string
	for _, g := range groups {
		all = append(all, g...)
	}
	return all
}

func assertCalls(t *testing.T, got, want [][]string) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Errorf("az calls:\n got: %s\nwant: %s", formatCalls(got), formatCalls(want))
	}
}

func formatCalls(cs [][]string) string {
	var b strings.Builder
	for _, c := range cs {
		b.WriteString("\n  az " + strings.Join(c, " "))
	}
	return b.String()
}

func assertResult(t *testing.T, r result, code int, stdout string) {
	t.Helper()
	if r.code != code || r.stdout != stdout {
		t.Errorf("got exit %d stdout %q, want exit %d stdout %q\nstderr:\n%s", r.code, r.stdout, code, stdout, r.stderr)
	}
}

// writes are the az calls that change something.
func writes(cs [][]string) [][]string {
	var w [][]string
	for _, c := range cs {
		for _, a := range c {
			if a == "create" || a == "update" || a == "delete" {
				w = append(w, c)
				break
			}
		}
	}
	return w
}

const (
	enrol  = "enrol-device.sh"
	revoke = "revoke-device.sh"
	del    = "delete-device.sh"
)

// --- enrol-device.sh ---------------------------------------------------------

func TestEnrolNewDevice(t *testing.T) {
	for _, auth := range []string{"key", "login"} {
		t.Run(auth, func(t *testing.T) {
			e := newEnv(t)
			cert, _ := e.writeCert("cert.pem", deviceID)
			e.notFound("iot_dps_enrollment_show")
			args := []string{"--device-id", deviceID, "--certificate", cert}
			if auth == "login" {
				args = append(args, "--auth-type", "login")
			}
			r := e.run(enrol, nil, args...)
			assertResult(t, r, 0, "enrolled "+deviceID+"\n")
			assertCalls(t, r.calls, calls(discovery(), [][]string{
				callEnrollmentShow(auth), callHubHost, callCreate(auth, cert),
			}))
		})
	}
}

// HAR-149: the real Pi printed "certificate replaced" on every re-run with an
// unchanged key, because the thumbprint was read from the wrong line of az's
// output. With real-shaped output the same certificate is unchanged and
// nothing is written, for both auth types.
func TestEnrolSameCertificateChangesNothing(t *testing.T) {
	for _, auth := range []string{"key", "login"} {
		t.Run(auth, func(t *testing.T) {
			e := newEnv(t)
			cert, thumb := e.writeCert("cert.pem", deviceID)
			e.reply("iot_dps_enrollment_show", enrollmentOut("enabled", thumb), 0, "")
			r := e.run(enrol, nil, "--device-id", deviceID, "--certificate", cert, "--auth-type", auth)
			assertResult(t, r, 0, "unchanged "+deviceID+"\n")
			assertCalls(t, r.calls, calls(discovery(), [][]string{callEnrollmentShow(auth)}))
			if r.stderr != "" {
				t.Errorf("stderr is not empty:\n%s", r.stderr)
			}
		})
	}
}

func TestEnrolSameCertificateThumbprintCaseAndColons(t *testing.T) {
	e := newEnv(t)
	cert, thumb := e.writeCert("cert.pem", deviceID)
	var colons []string
	for i := 0; i < len(thumb); i += 2 {
		colons = append(colons, strings.ToLower(thumb[i:i+2]))
	}
	e.reply("iot_dps_enrollment_show", enrollmentOut("enabled", " "+strings.Join(colons, ":")+" "), 0, "")
	r := e.run(enrol, nil, "--device-id", deviceID, "--certificate", cert)
	assertResult(t, r, 0, "unchanged "+deviceID+"\n")
	assertCalls(t, writes(r.calls), nil)
}

// Older output, one tab-separated row, is still read the same way.
func TestEnrolSameCertificateTabSeparated(t *testing.T) {
	e := newEnv(t)
	cert, thumb := e.writeCert("cert.pem", deviceID)
	e.reply("iot_dps_enrollment_show", "enabled\t"+thumb+"\n", 0, "")
	r := e.run(enrol, nil, "--device-id", deviceID, "--certificate", cert)
	assertResult(t, r, 0, "unchanged "+deviceID+"\n")
	assertCalls(t, writes(r.calls), nil)
}

func TestEnrolDifferentCertificateReplacesIt(t *testing.T) {
	for _, auth := range []string{"key", "login"} {
		t.Run(auth, func(t *testing.T) {
			e := newEnv(t)
			cert, _ := e.writeCert("cert.pem", deviceID)
			_, oldThumb := e.writeCert("old.pem", deviceID)
			e.reply("iot_dps_enrollment_show", enrollmentOut("enabled", oldThumb), 0, "")
			r := e.run(enrol, nil, "--device-id", deviceID, "--certificate", cert, "--auth-type", auth)
			assertResult(t, r, 0, "certificate replaced "+deviceID+"\n")
			assertCalls(t, r.calls, calls(discovery(), [][]string{
				callEnrollmentShow(auth), callUpdateCert(auth, cert),
			}))
			if !strings.Contains(r.stderr, "has a different certificate") {
				t.Errorf("stderr does not say the certificate differs:\n%s", r.stderr)
			}
		})
	}
}

// readPEM returns the certificate file's PEM text and its base64 body on one
// line, the two ways DPS could hand a certificate back.
func readPEM(t *testing.T, path string) (pemText, oneLine string) {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var body strings.Builder
	for _, line := range strings.Split(string(b), "\n") {
		if !strings.HasPrefix(line, "-----") {
			body.WriteString(line)
		}
	}
	return string(b), body.String()
}

// With no thumbprint in the record, enrol-device.sh compares the enrollment's
// certificate itself, when DPS returns it.
func TestEnrolNoThumbprintComparesTheCertificate(t *testing.T) {
	for _, form := range []string{"pem", "base64"} {
		t.Run(form, func(t *testing.T) {
			e := newEnv(t)
			cert, _ := e.writeCert("cert.pem", deviceID)
			pemText, oneLine := readPEM(t, cert)
			stored := pemText
			if form == "base64" {
				stored = oneLine + "\n"
			}
			e.replyNth("iot_dps_enrollment_show", 1, enrollmentOut("enabled", "None"), 0, "")
			e.replyNth("iot_dps_enrollment_show", 2, stored, 0, "")
			r := e.run(enrol, nil, "--device-id", deviceID, "--certificate", cert)
			assertResult(t, r, 0, "unchanged "+deviceID+"\n")
			assertCalls(t, r.calls, calls(discovery(), [][]string{
				callEnrollmentShow("key"), callEnrollmentCertificate("key"),
			}))
		})
	}
}

func TestEnrolNoThumbprintDifferentCertificateReplacesIt(t *testing.T) {
	e := newEnv(t)
	cert, _ := e.writeCert("cert.pem", deviceID)
	old, _ := e.writeCert("old.pem", deviceID)
	oldPEM, _ := readPEM(t, old)
	e.replyNth("iot_dps_enrollment_show", 1, enrollmentOut("enabled", "None"), 0, "")
	e.replyNth("iot_dps_enrollment_show", 2, oldPEM, 0, "")
	r := e.run(enrol, nil, "--device-id", deviceID, "--certificate", cert)
	assertResult(t, r, 0, "certificate replaced "+deviceID+"\n")
	assertCalls(t, writes(r.calls), [][]string{callUpdateCert("key", cert)})
	if !strings.Contains(r.stderr, "has a different certificate") {
		t.Errorf("stderr does not say the certificate differs:\n%s", r.stderr)
	}
}

// Neither the thumbprint nor the certificate: replace it, and say on stderr
// that it could not be compared.
func TestEnrolNothingReadableReplacesWithAWarning(t *testing.T) {
	for _, missing := range []string{"None", ""} {
		t.Run("certificate="+missing, func(t *testing.T) {
			e := newEnv(t)
			cert, _ := e.writeCert("cert.pem", deviceID)
			e.replyNth("iot_dps_enrollment_show", 1, enrollmentOut("enabled", "None"), 0, "")
			e.replyNth("iot_dps_enrollment_show", 2, missing+"\n", 0, "")
			r := e.run(enrol, nil, "--device-id", deviceID, "--certificate", cert)
			assertResult(t, r, 0, "certificate replaced "+deviceID+"\n")
			assertCalls(t, r.calls, calls(discovery(), [][]string{
				callEnrollmentShow("key"), callEnrollmentCertificate("key"), callUpdateCert("key", cert),
			}))
			if !strings.Contains(r.stderr, "warning: cannot read the certificate of the enrollment") {
				t.Errorf("stderr has no warning that it could not compare:\n%s", r.stderr)
			}
		})
	}
}

func TestEnrolCertificateReadFailureFails(t *testing.T) {
	e := newEnv(t)
	cert, _ := e.writeCert("cert.pem", deviceID)
	e.replyNth("iot_dps_enrollment_show", 1, enrollmentOut("enabled", "None"), 0, "")
	e.replyNth("iot_dps_enrollment_show", 2, "", 1, "ERROR: throttled\n")
	r := e.run(enrol, nil, "--device-id", deviceID, "--certificate", cert)
	assertResult(t, r, 1, "")
	assertCalls(t, writes(r.calls), nil)
}

func TestEnrolRevokedIsRefused(t *testing.T) {
	for _, reinstate := range []string{"", "0", "yes"} {
		t.Run("REINSTATE="+reinstate, func(t *testing.T) {
			e := newEnv(t)
			cert, thumb := e.writeCert("cert.pem", deviceID)
			e.reply("iot_dps_enrollment_show", enrollmentOut("disabled", thumb), 0, "")
			var extra []string
			if reinstate != "" {
				extra = []string{"REINSTATE=" + reinstate}
			}
			r := e.run(enrol, extra, "--device-id", deviceID, "--certificate", cert)
			assertResult(t, r, 4, "")
			if !strings.Contains(r.stderr, "revoked") || !strings.Contains(r.stderr, "REINSTATE=1") {
				t.Errorf("stderr does not say revoked and how to reinstate:\n%s", r.stderr)
			}
			assertCalls(t, r.calls, calls(discovery(), [][]string{callEnrollmentShow("key")}))
		})
	}
}

func TestEnrolReinstate(t *testing.T) {
	for _, auth := range []string{"key", "login"} {
		t.Run(auth, func(t *testing.T) {
			e := newEnv(t)
			cert, _ := e.writeCert("cert.pem", deviceID)
			_, oldThumb := e.writeCert("old.pem", deviceID)
			e.reply("iot_dps_enrollment_show", enrollmentOut("disabled", oldThumb), 0, "")
			e.reply("iot_hub_device-identity_show", "disabled\n", 0, "")
			r := e.run(enrol, []string{"REINSTATE=1"},
				"--device-id", deviceID, "--certificate", cert, "--auth-type", auth)
			assertResult(t, r, 0, "reinstated "+deviceID+"\n")
			assertCalls(t, r.calls, calls(discovery(), [][]string{
				callEnrollmentShow(auth),
				callUpdateCert(auth, cert, "--provisioning-status", "enabled"),
				callIdentityShow(auth),
				callIdentityStatus(auth, "enabled", "reinstated"),
			}))
		})
	}
}

func TestEnrolReinstateWithoutHubIdentity(t *testing.T) {
	e := newEnv(t)
	cert, thumb := e.writeCert("cert.pem", deviceID)
	e.reply("iot_dps_enrollment_show", enrollmentOut("disabled", thumb), 0, "")
	e.notFound("iot_hub_device-identity_show")
	r := e.run(enrol, []string{"REINSTATE=1"}, "--device-id", deviceID, "--certificate", cert)
	assertResult(t, r, 0, "reinstated "+deviceID+"\n")
	assertCalls(t, r.calls, calls(discovery(), [][]string{
		callEnrollmentShow("key"),
		callUpdateCert("key", cert, "--provisioning-status", "enabled"),
		callIdentityShow("key"),
	}))
}

func TestEnrolRefusesCNMismatch(t *testing.T) {
	e := newEnv(t)
	cert, _ := e.writeCert("cert.pem", "meatgeek-pi-8")
	r := e.run(enrol, nil, "--device-id", deviceID, "--certificate", cert)
	assertResult(t, r, 2, "")
	if !strings.Contains(r.stderr, "meatgeek-pi-8") || !strings.Contains(r.stderr, "refusing") {
		t.Errorf("stderr does not name the CN and refuse:\n%s", r.stderr)
	}
	assertCalls(t, r.calls, nil)
}

func TestEnrolRefusesANonCertificate(t *testing.T) {
	e := newEnv(t)
	// A PEM that is a key, not a certificate, and plain text.
	_, _ = e.writeCert("unused.pem", deviceID)
	for name, content := range map[string]string{
		"text.pem": "not a certificate\n",
		"key.pem":  "-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIA==\n-----END PRIVATE KEY-----\n",
	} {
		t.Run(name, func(t *testing.T) {
			path := filepath.Join(e.dir, name)
			if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
				t.Fatal(err)
			}
			r := e.run(enrol, nil, "--device-id", deviceID, "--certificate", path)
			assertResult(t, r, 2, "")
			if !strings.Contains(r.stderr, "not a PEM X.509 certificate") {
				t.Errorf("stderr does not refuse the file:\n%s", r.stderr)
			}
			if strings.Contains(r.stderr, "MC4CAQAw") {
				t.Errorf("stderr echoes the file:\n%s", r.stderr)
			}
			assertCalls(t, r.calls, nil)
		})
	}
}

func TestEnrolMissingCertificateFile(t *testing.T) {
	e := newEnv(t)
	r := e.run(enrol, nil, "--device-id", deviceID, "--certificate", filepath.Join(e.dir, "nope.pem"))
	assertResult(t, r, 2, "")
	assertCalls(t, r.calls, nil)
}

func TestDiscoveryNeedsExactlyOne(t *testing.T) {
	cases := []struct {
		name, key, list, want string
	}{
		{"zero DPS", "resource_list_provisioningServices", "", "no DPS (Microsoft.Devices/provisioningServices) in resource group " + rg + "; pass --dps"},
		{"two DPS", "resource_list_provisioningServices", "dps-a\ndps-b\n", "2 DPSs (Microsoft.Devices/provisioningServices) in resource group " + rg + " (dps-a dps-b); pass --dps"},
		{"zero hubs", "resource_list_IotHubs", "", "no IoT hub (Microsoft.Devices/IotHubs) in resource group " + rg + "; pass --hub"},
		{"two hubs", "resource_list_IotHubs", "hub-a\nhub-b\n", "2 IoT hubs (Microsoft.Devices/IotHubs) in resource group " + rg + " (hub-a hub-b); pass --hub"},
	}
	for _, script := range []string{enrol, revoke} {
		for _, c := range cases {
			t.Run(script+"/"+c.name, func(t *testing.T) {
				e := newEnv(t)
				cert, _ := e.writeCert("cert.pem", deviceID)
				e.reply(c.key, c.list, 0, "")
				args := []string{"--device-id", deviceID}
				if script == enrol {
					args = append(args, "--certificate", cert)
				}
				r := e.run(script, nil, args...)
				assertResult(t, r, 1, "")
				if !strings.Contains(r.stderr, c.want) {
					t.Errorf("stderr:\n%s\nwant it to contain %q", r.stderr, c.want)
				}
				assertCalls(t, writes(r.calls), nil)
				for _, call := range r.calls {
					if call[0] == "iot" {
						t.Errorf("an az iot call ran without a resolved DPS and hub: az %s", strings.Join(call, " "))
					}
				}
			})
		}
	}
}

func TestExplicitNamesAreChecked(t *testing.T) {
	e := newEnv(t)
	cert, thumb := e.writeCert("cert.pem", deviceID)
	e.reply("iot_dps_enrollment_show", enrollmentOut("enabled", thumb), 0, "")
	// Azure resource names are case-insensitive; the listed name is used.
	r := e.run(enrol, nil, "--device-id", deviceID, "--certificate", cert,
		"--dps", strings.ToUpper(dpsName), "--hub", strings.ToUpper(hubName))
	assertResult(t, r, 0, "unchanged "+deviceID+"\n")
	assertCalls(t, r.calls, calls(discovery(), [][]string{callEnrollmentShow("key")}))
}

// A mistyped --dps or --hub must fail before any device state is read, not
// make the device look missing: revoke would otherwise print "revoked" while
// the real hub identity stays enabled.
func TestExplicitNameNotInResourceGroup(t *testing.T) {
	cases := []struct {
		name, flag, value, key, list, want string
	}{
		{"wrong hub", "--hub", hubName + "-typo", "", "",
			"no IoT hub named " + hubName + "-typo in resource group " + rg + " (it has: " + hubName + "); check --hub"},
		{"wrong DPS", "--dps", dpsName + "-typo", "", "",
			"no DPS named " + dpsName + "-typo in resource group " + rg + " (it has: " + dpsName + "); check --dps"},
		{"hub in an empty resource group", "--hub", hubName, "resource_list_IotHubs", "",
			"no IoT hub named " + hubName + " in resource group " + rg + ": it has no IoT hub (Microsoft.Devices/IotHubs)"},
		{"DPS among several", "--dps", "dps-c", "resource_list_provisioningServices", "dps-a\ndps-b\n",
			"no DPS named dps-c in resource group " + rg + " (it has: dps-a dps-b); check --dps"},
	}
	for _, script := range []string{enrol, revoke} {
		for _, c := range cases {
			t.Run(script+"/"+c.name, func(t *testing.T) {
				e := newEnv(t)
				cert, _ := e.writeCert("cert.pem", deviceID)
				if c.key != "" {
					e.reply(c.key, c.list, 0, "")
				}
				// Were the device state read, it would look missing.
				e.notFound("iot_dps_enrollment_show")
				e.notFound("iot_hub_device-identity_show")
				args := []string{"--device-id", deviceID, c.flag, c.value}
				if script == enrol {
					args = append(args, "--certificate", cert)
				}
				r := e.run(script, nil, args...)
				assertResult(t, r, 1, "")
				if !strings.Contains(r.stderr, c.want) {
					t.Errorf("stderr:\n%s\nwant it to contain %q", r.stderr, c.want)
				}
				for _, call := range r.calls {
					if call[0] == "iot" {
						t.Errorf("an az iot call ran against an unchecked name: az %s", strings.Join(call, " "))
					}
				}
			})
		}
	}
}

// The azure-iot extension exits 3 (ResourceNotFoundError) when it cannot find
// the DPS or hub, or a usable access policy on it. That is a failure, not a
// missing device.
func TestRevokeExtensionCannotFindTheServiceIsAFailure(t *testing.T) {
	cases := []struct {
		name, key, stderr string
	}{
		{"hub not found", "iot_hub_device-identity_show",
			"ERROR: Unable to find IoT Hub: " + hubName + " in resource group: " + rg + "\n"},
		{"no hub policy", "iot_hub_device-identity_show",
			"ERROR: Unable to discover a priviledged policy for IoT Hub: " + hubName + ", in subscription x.\n"},
		{"DPS not found", "iot_dps_enrollment_show",
			"ERROR: Unable to find DPS: " + dpsName + " in resource group: " + rg + "\n"},
		{"no DPS policy", "iot_dps_enrollment_show",
			"ERROR: Unable to discover a privileged policy for DPS: " + dpsName + ".\n"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			e := newEnv(t)
			e.reply("iot_dps_enrollment_show", enrollmentOut("enabled", "ABC"), 0, "")
			e.reply("iot_hub_device-identity_show", "enabled\n", 0, "")
			e.reply(c.key, "", 3, c.stderr)
			r := e.run(revoke, nil, "--device-id", deviceID)
			assertResult(t, r, 1, "")
			if strings.Contains(r.stdout+r.stderr, "revoked "+deviceID) {
				t.Errorf("reported a revoke that did not happen:\n%s%s", r.stdout, r.stderr)
			}
			if !strings.Contains(r.stderr, "failed (exit 3)") {
				t.Errorf("stderr:\n%s", r.stderr)
			}
			assertCalls(t, writes(r.calls), nil)
		})
	}
}

func TestAuthTypeLoginOnEveryAzIotCall(t *testing.T) {
	e := newEnv(t)
	cert, _ := e.writeCert("cert.pem", deviceID)
	var all [][]string
	// enrol: new device, then revoke, then reinstate.
	e.notFound("iot_dps_enrollment_show")
	all = append(all, e.run(enrol, nil, "--device-id", deviceID, "--certificate", cert, "--auth-type", "login").calls...)
	e.reply("iot_dps_enrollment_show", enrollmentOut("enabled", "X"), 0, "")
	e.reply("iot_hub_device-identity_show", "enabled\n", 0, "")
	all = append(all, e.run(revoke, nil, "--device-id", deviceID, "--auth-type", "login").calls...)
	e.reply("iot_dps_enrollment_show", enrollmentOut("disabled", "X"), 0, "")
	e.reply("iot_hub_device-identity_show", "disabled\n", 0, "")
	all = append(all, e.run(enrol, []string{"REINSTATE=1"}, "--device-id", deviceID, "--certificate", cert, "--auth-type", "login").calls...)

	iot := 0
	for _, c := range all {
		if c[0] != "iot" {
			continue
		}
		iot++
		joined := " " + strings.Join(c, " ") + " "
		if !strings.Contains(joined, " --auth-type login ") || strings.Count(joined, "--auth-type") != 1 {
			t.Errorf("az iot call without exactly --auth-type login: az %s", strings.Join(c, " "))
		}
	}
	if iot != 10 {
		t.Errorf("got %d az iot calls, want 10:%s", iot, formatCalls(all))
	}
}

// --- host names (HAR-139) ----------------------------------------------------
//
// CI's identity holds only data-plane roles, so it cannot list or show
// resources in ARM. With --dps and --hub given as host names and
// --auth-type login, the scripts make no ARM call and pass no
// --resource-group to az iot (azure-iot 1.0.0 looks a hub up in ARM by name
// when it gets one, even with a host name).

const dpsHost = dpsName + ".azure-devices-provisioning.net"

var hostArgs = []string{"--dps", dpsHost, "--hub", hubHost, "--auth-type", "login"}

func TestHostNamesEnrolNewDeviceWithoutARM(t *testing.T) {
	e := newEnv(t)
	cert, _ := e.writeCert("cert.pem", deviceID)
	e.notFound("iot_dps_enrollment_show")
	r := e.run(enrol, nil, append([]string{"--device-id", deviceID, "--certificate", cert}, hostArgs...)...)
	assertResult(t, r, 0, "enrolled "+deviceID+"\n")
	assertCalls(t, r.calls, [][]string{
		callExtension,
		append(split("iot dps enrollment show --dps-name "+dpsHost+
			" --enrollment-id "+deviceID+" --auth-type login --query"),
			"[provisioningStatus, attestation.x509.clientCertificates.primary.info.sha1Thumbprint]",
			"--output", "tsv"),
		split("iot dps enrollment create --dps-name " + dpsHost +
			" --enrollment-id " + deviceID + " --auth-type login" +
			" --attestation-type x509 --certificate-path " + cert +
			" --device-id " + deviceID + " --provisioning-status enabled" +
			" --allocation-policy static --iot-hubs " + hubHost + " --output none"),
	})
}

func TestHostNamesEnrolReplacedCertificateWithoutARM(t *testing.T) {
	e := newEnv(t)
	cert, _ := e.writeCert("cert.pem", deviceID)
	_, oldThumb := e.writeCert("old.pem", deviceID)
	e.reply("iot_dps_enrollment_show", enrollmentOut("enabled", oldThumb), 0, "")
	r := e.run(enrol, nil, append([]string{"--device-id", deviceID, "--certificate", cert}, hostArgs...)...)
	assertResult(t, r, 0, "certificate replaced "+deviceID+"\n")
	assertNoARM(t, r.calls)
	assertCalls(t, writes(r.calls), [][]string{
		split("iot dps enrollment update --dps-name " + dpsHost +
			" --enrollment-id " + deviceID + " --auth-type login --certificate-path " + cert + " --output none"),
	})
}

func TestHostNamesEnrolReinstateWithoutARM(t *testing.T) {
	e := newEnv(t)
	cert, _ := e.writeCert("cert.pem", deviceID)
	e.reply("iot_dps_enrollment_show", enrollmentOut("disabled", "X"), 0, "")
	e.reply("iot_hub_device-identity_show", "disabled\n", 0, "")
	r := e.run(enrol, []string{"REINSTATE=1"}, append([]string{"--device-id", deviceID, "--certificate", cert}, hostArgs...)...)
	assertResult(t, r, 0, "reinstated "+deviceID+"\n")
	assertNoARM(t, r.calls)
	assertCalls(t, writes(r.calls), [][]string{
		split("iot dps enrollment update --dps-name " + dpsHost +
			" --enrollment-id " + deviceID + " --auth-type login --certificate-path " + cert +
			" --provisioning-status enabled --output none"),
		split("iot hub device-identity update --hub-name " + hubHost +
			" --device-id " + deviceID + " --auth-type login --status enabled --status-reason reinstated --output none"),
	})
}

func TestHostNamesRevokeWithoutARM(t *testing.T) {
	e := newEnv(t)
	e.reply("iot_dps_enrollment_show", enrollmentOut("enabled", "ABC"), 0, "")
	e.reply("iot_hub_device-identity_show", "enabled\n", 0, "")
	// As CI runs it: its identity has no Graph access (ADR 0017).
	r := e.run(revoke, nil, append([]string{"--device-id", deviceID, "--skip-telemetry"}, hostArgs...)...)
	assertResult(t, r, 0, "revoked "+deviceID+"\n")
	assertCalls(t, r.calls, [][]string{
		callExtension,
		append(split("iot dps enrollment show --dps-name "+dpsHost+
			" --enrollment-id "+deviceID+" --auth-type login --query"),
			"[provisioningStatus, attestation.x509.clientCertificates.primary.info.sha1Thumbprint]",
			"--output", "tsv"),
		split("iot hub device-identity show --hub-name " + hubHost +
			" --device-id " + deviceID + " --auth-type login --query status --output tsv"),
		split("iot dps enrollment update --dps-name " + dpsHost +
			" --enrollment-id " + deviceID + " --auth-type login --provisioning-status disabled --output none"),
		split("iot hub device-identity update --hub-name " + hubHost +
			" --device-id " + deviceID + " --auth-type login --status disabled --status-reason revoked --output none"),
	})
}

// One host name, one resource name: only the named one is looked up in ARM.
func TestHostNameForTheHubOnly(t *testing.T) {
	e := newEnv(t)
	cert, _ := e.writeCert("cert.pem", deviceID)
	e.notFound("iot_dps_enrollment_show")
	r := e.run(enrol, nil, "--device-id", deviceID, "--certificate", cert, "--hub", hubHost, "--auth-type", "login")
	assertResult(t, r, 0, "enrolled "+deviceID+"\n")
	assertCalls(t, r.calls, [][]string{
		callExtension, callListDPS, callEnrollmentShow("login"), callCreate("login", cert),
	})
}

func TestHostNameNeedsLogin(t *testing.T) {
	for _, flag := range []string{"--dps", "--hub"} {
		for _, script := range []string{enrol, revoke} {
			t.Run(script+" "+flag, func(t *testing.T) {
				e := newEnv(t)
				cert, _ := e.writeCert("cert.pem", deviceID)
				host := dpsHost
				if flag == "--hub" {
					host = hubHost
				}
				args := []string{"--device-id", deviceID, flag, host}
				if script == enrol {
					args = append(args, "--certificate", cert)
				}
				r := e.run(script, nil, args...)
				assertResult(t, r, 2, "")
				if !strings.Contains(r.stderr, flag+" "+host+" is a host name, which needs --auth-type login") {
					t.Errorf("stderr:\n%s", r.stderr)
				}
				assertCalls(t, r.calls, nil)
			})
		}
	}
}

func assertNoARM(t *testing.T, cs [][]string) {
	t.Helper()
	for _, c := range cs {
		if c[0] == "resource" {
			t.Errorf("ARM call in host-name mode: az %s", strings.Join(c, " "))
		}
		for _, a := range c {
			if a == "--resource-group" {
				t.Errorf("--resource-group in host-name mode: az %s", strings.Join(c, " "))
			}
		}
	}
}

func TestEnrolRejectsBadAuthType(t *testing.T) {
	e := newEnv(t)
	cert, _ := e.writeCert("cert.pem", deviceID)
	r := e.run(enrol, nil, "--device-id", deviceID, "--certificate", cert, "--auth-type", "token")
	assertResult(t, r, 2, "")
	assertCalls(t, r.calls, nil)
}

func TestMissingAzureIotExtension(t *testing.T) {
	for _, script := range []string{enrol, revoke} {
		t.Run(script, func(t *testing.T) {
			e := newEnv(t)
			cert, _ := e.writeCert("cert.pem", deviceID)
			e.reply("extension_show", "", 1, "ERROR: The extension azure-iot is not installed.\n")
			args := []string{"--device-id", deviceID}
			if script == enrol {
				args = append(args, "--certificate", cert)
			}
			r := e.run(script, nil, args...)
			assertResult(t, r, 1, "")
			if !strings.Contains(r.stderr, "\n  az extension add --name azure-iot\n") {
				t.Errorf("stderr does not give the install line:\n%s", r.stderr)
			}
			assertCalls(t, r.calls, [][]string{callExtension})
		})
	}
}

func TestAzFailureIsReported(t *testing.T) {
	e := newEnv(t)
	cert, _ := e.writeCert("cert.pem", deviceID)
	e.notFound("iot_dps_enrollment_show")
	e.reply("iot_dps_enrollment_create", "", 1,
		"ERROR: Forbidden; connection HostName=x;SharedAccessKeyName=owner;SharedAccessKey=c2VjcmV0a2V5\n")
	r := e.run(enrol, nil, "--device-id", deviceID, "--certificate", cert)
	assertResult(t, r, 1, "")
	if !strings.Contains(r.stderr, "az iot dps enrollment create failed (exit 1)") {
		t.Errorf("stderr does not name the az command and its exit status:\n%s", r.stderr)
	}
	if strings.Contains(r.stderr, "c2VjcmV0a2V5") {
		t.Errorf("stderr shows a key:\n%s", r.stderr)
	}
}

func TestEnrolNeverPrintsThePEM(t *testing.T) {
	// run() checks every run's stdout and stderr; this drives each path once
	// more with the PEM content known to be in the file being read.
	e := newEnv(t)
	cert, thumb := e.writeCert("cert.pem", deviceID)
	mismatch, _ := e.writeCert("other.pem", "someone-else")
	for _, setup := range []func(){
		func() { e.notFound("iot_dps_enrollment_show") },
		func() { e.reply("iot_dps_enrollment_show", enrollmentOut("enabled", thumb), 0, "") },
		func() { e.reply("iot_dps_enrollment_show", enrollmentOut("enabled", "OLD"), 0, "") },
		func() { e.reply("iot_dps_enrollment_show", enrollmentOut("disabled", "OLD"), 0, "") },
	} {
		setup()
		e.run(enrol, nil, "--device-id", deviceID, "--certificate", cert)
		e.run(enrol, []string{"REINSTATE=1"}, "--device-id", deviceID, "--certificate", cert)
	}
	e.run(enrol, nil, "--device-id", deviceID, "--certificate", mismatch)
	pemMu.Lock()
	n := len(pemBodies)
	pemMu.Unlock()
	if n == 0 {
		t.Fatal("no PEM bodies recorded to check against")
	}
}

// --- revoke-device.sh --------------------------------------------------------

// #585: revoke also removes the Device's telemetry certificate from the
// device-telemetry app (onboarding names it by the device id), after reading
// everything and before or without any other change failing.
const telemetryApp = "meatgeek-v2-dev-device-telemetry"

var callTelemetryApp = append(split("ad app list --display-name "+telemetryApp+" --query"),
	"[?displayName=='"+telemetryApp+"'].appId", "--output", "tsv")

func callTelemetryCerts() []string {
	return append(split("ad app credential list --id "+telemetryAppID+" --cert --query"),
		"[?displayName=='"+deviceID+"'].keyId", "--output", "tsv")
}

func callTelemetryDelete(keyID string) []string {
	return split("ad app credential delete --id " + telemetryAppID + " --key-id " + keyID + " --cert")
}

// telemetryReads are the two calls that find the Device's certificates.
func telemetryReads() [][]string { return [][]string{callTelemetryApp, callTelemetryCerts()} }

func TestRevokeEnabledDevice(t *testing.T) {
	e := newEnv(t)
	e.reply("iot_dps_enrollment_show", enrollmentOut("enabled", "ABC"), 0, "")
	e.reply("iot_hub_device-identity_show", "enabled\n", 0, "")
	e.reply("ad_app_credential_list", "key-1\n", 0, "")
	r := e.run(revoke, nil, "--device-id", deviceID)
	assertResult(t, r, 0, "revoked "+deviceID+"\n")
	assertCalls(t, r.calls, calls(discovery(), [][]string{
		callEnrollmentShow("key"),
		callIdentityShow("key"),
	}, telemetryReads(), [][]string{
		callDisableEnrollment("key"),
		callIdentityStatus("key", "disabled", "revoked"),
		callTelemetryDelete("key-1"),
	}))
	if !strings.Contains(r.stderr, "removed "+deviceID+"'s telemetry certificate (keyId key-1) from "+telemetryApp) {
		t.Errorf("stderr:\n%s", r.stderr)
	}
}

// A Pi set up again from scratch before it was lost can leave two
// certificates under its name; both go.
func TestRevokeRemovesEveryTelemetryCertificateOfTheDevice(t *testing.T) {
	e := newEnv(t)
	e.reply("iot_dps_enrollment_show", enrollmentOut("enabled", "ABC"), 0, "")
	e.reply("iot_hub_device-identity_show", "enabled\n", 0, "")
	e.reply("ad_app_credential_list", "key-1\nkey-2\n", 0, "")
	r := e.run(revoke, nil, "--device-id", deviceID)
	assertResult(t, r, 0, "revoked "+deviceID+"\n")
	assertCalls(t, writes(r.calls), [][]string{
		callDisableEnrollment("key"),
		callIdentityStatus("key", "disabled", "revoked"),
		callTelemetryDelete("key-1"),
		callTelemetryDelete("key-2"),
	})
}

func TestRevokeSecondRunIsAlreadyRevoked(t *testing.T) {
	e := newEnv(t)
	e.reply("iot_dps_enrollment_show", enrollmentOut("disabled", "ABC"), 0, "")
	e.reply("iot_hub_device-identity_show", "disabled\n", 0, "")
	r := e.run(revoke, nil, "--device-id", deviceID)
	assertResult(t, r, 0, "already revoked "+deviceID+"\n")
	assertCalls(t, r.calls, calls(discovery(), [][]string{
		callEnrollmentShow("key"), callIdentityShow("key"),
	}, telemetryReads()))
	if !strings.Contains(r.stderr, "no telemetry certificate for "+deviceID+" on "+telemetryApp) {
		t.Errorf("stderr:\n%s", r.stderr)
	}
}

// A device revoked before #585 keeps its certificate; revoking it again
// removes it, and says so.
func TestRevokeRemovesTheCertificateOfADeviceAlreadyRevoked(t *testing.T) {
	e := newEnv(t)
	e.reply("iot_dps_enrollment_show", enrollmentOut("disabled", "ABC"), 0, "")
	e.reply("iot_hub_device-identity_show", "disabled\n", 0, "")
	e.reply("ad_app_credential_list", "key-1\n", 0, "")
	r := e.run(revoke, nil, "--device-id", deviceID)
	assertResult(t, r, 0, "revoked "+deviceID+"\n")
	assertCalls(t, writes(r.calls), [][]string{callTelemetryDelete("key-1")})
}

// The certificate removal fails after the device is disabled: the run fails,
// and a re-run removes it and reports the revoke.
func TestRevokeTelemetryFailureThenRetry(t *testing.T) {
	e := newEnv(t)
	e.reply("iot_dps_enrollment_show", enrollmentOut("enabled", "ABC"), 0, "")
	e.reply("iot_hub_device-identity_show", "enabled\n", 0, "")
	e.reply("ad_app_credential_list", "key-1\n", 0, "")
	e.reply("ad_app_credential_delete", "", 1, "ERROR: Insufficient privileges to complete the operation.\n")
	r := e.run(revoke, nil, "--device-id", deviceID)
	assertResult(t, r, 1, "")
	if !strings.Contains(r.stderr, "az ad app credential delete failed (exit 1)") {
		t.Errorf("stderr:\n%s", r.stderr)
	}
	e.reply("iot_dps_enrollment_show", enrollmentOut("disabled", "ABC"), 0, "")
	e.reply("iot_hub_device-identity_show", "disabled\n", 0, "")
	e.reply("ad_app_credential_delete", "", 0, "")
	r = e.run(revoke, nil, "--device-id", deviceID)
	assertResult(t, r, 0, "revoked "+deviceID+"\n")
	assertCalls(t, writes(r.calls), [][]string{callTelemetryDelete("key-1")})
}

// The app cannot be read (no Graph access, the wrong tenant, no app): the
// run stops before it changes anything, and says how to go on without it.
func TestRevokeTelemetryReadFailureStopsBeforeWriting(t *testing.T) {
	cases := []struct {
		name, key, out string
		rc             int
		stderr, want   string
	}{
		{"no app", "ad_app_list", "", 0, "",
			"there is no Entra app named " + telemetryApp + "; pass --skip-telemetry if this environment has none"},
		{"two apps", "ad_app_list", telemetryAppID + "\n22222222-3333-4444-5555-666666666666\n", 0, "",
			"more than one Entra app is named " + telemetryApp},
		{"no Graph access", "ad_app_list", "", 1, "ERROR: Insufficient privileges to complete the operation.\n",
			"az ad app list (" + telemetryApp + ") failed (exit 1)"},
		{"credential list fails", "ad_app_credential_list", "", 1, "ERROR: Forbidden\n",
			"az ad app credential list failed (exit 1)"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			e := newEnv(t)
			e.reply("iot_dps_enrollment_show", enrollmentOut("enabled", "ABC"), 0, "")
			e.reply("iot_hub_device-identity_show", "enabled\n", 0, "")
			e.reply(c.key, c.out, c.rc, c.stderr)
			r := e.run(revoke, nil, "--device-id", deviceID)
			assertResult(t, r, 1, "")
			if !strings.Contains(r.stderr, c.want) {
				t.Errorf("stderr:\n%s\nwant it to contain %q", r.stderr, c.want)
			}
			assertCalls(t, writes(r.calls), nil)
		})
	}
}

// --skip-telemetry leaves the app alone: for an identity with no Graph access,
// such as CI's, whose fresh devices never get a telemetry certificate.
func TestRevokeSkipTelemetry(t *testing.T) {
	e := newEnv(t)
	e.reply("iot_dps_enrollment_show", enrollmentOut("enabled", "ABC"), 0, "")
	e.reply("iot_hub_device-identity_show", "enabled\n", 0, "")
	e.reply("ad_app_credential_list", "key-1\n", 0, "")
	r := e.run(revoke, nil, "--device-id", deviceID, "--skip-telemetry")
	assertResult(t, r, 0, "revoked "+deviceID+"\n")
	assertCalls(t, r.calls, calls(discovery(), [][]string{
		callEnrollmentShow("key"),
		callIdentityShow("key"),
		callDisableEnrollment("key"),
		callIdentityStatus("key", "disabled", "revoked"),
	}))
}

// The app's name comes from the resource group, as onboarding's does.
func TestRevokeTelemetryAppFollowsTheResourceGroup(t *testing.T) {
	e := newEnv(t)
	e.reply("iot_dps_enrollment_show", enrollmentOut("enabled", "ABC"), 0, "")
	e.reply("iot_hub_device-identity_show", "enabled\n", 0, "")
	r := e.run(revoke, nil, "--device-id", deviceID, "--resource-group", "meatgeek-v2-prod-rg")
	assertResult(t, r, 0, "revoked "+deviceID+"\n")
	app := callsOf(r.calls, "ad")
	want := append(split("ad app list --display-name meatgeek-v2-prod-device-telemetry --query"),
		"[?displayName=='meatgeek-v2-prod-device-telemetry'].appId", "--output", "tsv")
	if len(app) == 0 || !reflect.DeepEqual(app[0], want) {
		t.Errorf("app lookup:%s", formatCalls(app))
	}
	r = e.run(revoke, nil, "--device-id", deviceID, "--resource-group", "my-group")
	assertResult(t, r, 2, "")
	if !strings.Contains(r.stderr, "does not end in -rg") || !strings.Contains(r.stderr, "--skip-telemetry") {
		t.Errorf("stderr:\n%s", r.stderr)
	}
	assertCalls(t, r.calls, nil)
}

// A host name says nothing about the environment: without --resource-group,
// revoke would take dev's app (the default group) for a device in any other.
// It refuses before any call; with --resource-group it uses that group's app.
func TestRevokeHostNamesNeedTheResourceGroupForTelemetry(t *testing.T) {
	e := newEnv(t)
	e.reply("iot_dps_enrollment_show", enrollmentOut("enabled", "ABC"), 0, "")
	e.reply("iot_hub_device-identity_show", "enabled\n", 0, "")
	for _, args := range [][]string{hostArgs, {"--hub", hubHost, "--auth-type", "login"}, {"--dps", dpsHost, "--auth-type", "login"}} {
		r := e.run(revoke, nil, append([]string{"--device-id", deviceID}, args...)...)
		assertResult(t, r, 2, "")
		if !strings.Contains(r.stderr, "pass --resource-group") || !strings.Contains(r.stderr, "--skip-telemetry") {
			t.Errorf("%v: stderr:\n%s", args, r.stderr)
		}
		assertCalls(t, r.calls, nil)
	}
	r := e.run(revoke, nil, append([]string{"--device-id", deviceID, "--resource-group", "meatgeek-v2-prod-rg"}, hostArgs...)...)
	assertResult(t, r, 0, "revoked "+deviceID+"\n")
	app := callsOf(r.calls, "ad")
	want := append(split("ad app list --display-name meatgeek-v2-prod-device-telemetry --query"),
		"[?displayName=='meatgeek-v2-prod-device-telemetry'].appId", "--output", "tsv")
	if len(app) == 0 || !reflect.DeepEqual(app[0], want) {
		t.Errorf("app lookup:%s", formatCalls(app))
	}
}

// callsOf returns the calls whose first word is word.
func callsOf(cs [][]string, word string) [][]string {
	var got [][]string
	for _, c := range cs {
		if c[0] == word {
			got = append(got, c)
		}
	}
	return got
}

func TestRevokeUnknownDevice(t *testing.T) {
	e := newEnv(t)
	e.notFound("iot_dps_enrollment_show")
	e.notFound("iot_hub_device-identity_show")
	r := e.run(revoke, nil, "--device-id", deviceID)
	assertResult(t, r, 3, "")
	if !strings.Contains(r.stderr, "no such device "+deviceID) {
		t.Errorf("stderr:\n%s", r.stderr)
	}
	assertCalls(t, writes(r.calls), nil)
}

func TestRevokeOnlyHubIdentity(t *testing.T) {
	e := newEnv(t)
	e.notFound("iot_dps_enrollment_show")
	e.reply("iot_hub_device-identity_show", "enabled\n", 0, "")
	r := e.run(revoke, nil, "--device-id", deviceID)
	assertResult(t, r, 0, "revoked "+deviceID+" (no DPS enrollment)\n")
	assertCalls(t, r.calls, calls(discovery(), [][]string{
		callEnrollmentShow("key"),
		callIdentityShow("key"),
	}, telemetryReads(), [][]string{
		callIdentityStatus("key", "disabled", "revoked"),
	}))
}

func TestRevokeOnlyEnrollment(t *testing.T) {
	e := newEnv(t)
	e.reply("iot_dps_enrollment_show", enrollmentOut("enabled", "ABC"), 0, "")
	e.reply("iot_hub_device-identity_show", "", 1, "ERROR: DeviceNotFound: device meatgeek-pi-7 does not exist\n")
	r := e.run(revoke, nil, "--device-id", deviceID)
	assertResult(t, r, 0, "revoked "+deviceID+" (no IoT hub device identity)\n")
	assertCalls(t, r.calls, calls(discovery(), [][]string{
		callEnrollmentShow("key"),
		callIdentityShow("key"),
	}, telemetryReads(), [][]string{
		callDisableEnrollment("key"),
	}))
}

func TestRevokeReadFailureStopsBeforeWriting(t *testing.T) {
	e := newEnv(t)
	e.reply("iot_dps_enrollment_show", enrollmentOut("enabled", "ABC"), 0, "")
	e.reply("iot_hub_device-identity_show", "", 1, "ERROR: Unauthorized\n")
	r := e.run(revoke, nil, "--device-id", deviceID)
	assertResult(t, r, 1, "")
	if !strings.Contains(r.stderr, "az iot hub device-identity show failed (exit 1)") {
		t.Errorf("stderr:\n%s", r.stderr)
	}
	assertCalls(t, writes(r.calls), nil)
}

// Release (DELETE /devices/{id} in the API, HAR-136) keeps the Device's
// telemetry certificate (ADR 0022): only the Owner changes. The API has no
// Microsoft Graph access to remove one, and of the operator scripts only
// revoke-device.sh removes the Device's certificates (onboard-pi.sh removes
// only one it has just replaced).
func TestReleaseKeepsTheTelemetryCertificate(t *testing.T) {
	graph := []string{"graph.microsoft.com", "microsoft-graph", "keyCredentials", "removeKey", "device-telemetry"}
	err := filepath.WalkDir("../../api/src", func(path string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.HasSuffix(path, ".ts") {
			return err
		}
		src := string(mustRead(t, path))
		for _, g := range graph {
			if strings.Contains(src, g) {
				t.Errorf("%s mentions %q: the API's Release must leave the telemetry certificate alone", path, g)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, manifest := range []string{"../../../package.json", "../../api/package.json"} {
		if strings.Contains(string(mustRead(t, manifest)), "microsoft-graph") {
			t.Errorf("%s depends on a Microsoft Graph client", manifest)
		}
	}
	scripts, err := filepath.Glob("*.sh")
	if err != nil {
		t.Fatal(err)
	}
	var removers []string
	for _, s := range scripts {
		if strings.Contains(string(mustRead(t, s)), "ad app credential delete") {
			removers = append(removers, s)
		}
	}
	if !reflect.DeepEqual(removers, []string{"onboard-pi.sh", revoke}) {
		t.Errorf("scripts that remove a telemetry certificate: %v", removers)
	}
}

func TestUsageErrors(t *testing.T) {
	cases := map[string][]string{
		"revoke without --device-id":  {revoke},
		"revoke bad device id":        {revoke, "--device-id", "bad id"},
		"revoke unknown option":       {revoke, "--device-id", deviceID, "--force", "1"},
		"revoke option without value": {revoke, "--device-id"},
		"enrol without --certificate": {enrol, "--device-id", deviceID},
		"enrol without --device-id":   {enrol, "--certificate", "x.pem"},
	}
	for name, argv := range cases {
		t.Run(name, func(t *testing.T) {
			e := newEnv(t)
			r := e.run(argv[0], nil, argv[1:]...)
			assertResult(t, r, 2, "")
			assertCalls(t, r.calls, nil)
		})
	}
}

func TestHelp(t *testing.T) {
	for _, script := range []string{enrol, revoke, del} {
		e := newEnv(t)
		r := e.run(script, nil, "--help")
		if r.code != 0 || !strings.Contains(r.stdout, "usage: "+script) || !strings.Contains(r.stdout, "Exit codes") {
			t.Errorf("%s --help: exit %d\n%s", script, r.code, r.stdout)
		}
		assertCalls(t, r.calls, nil)
	}
}

// --- delete-device.sh (HAR-140) ----------------------------------------------
//
// CI's fresh acceptance devices are deleted after each run. --only-prefix is
// the catch that keeps CI from ever deleting a real device.

const (
	acceptanceID     = "acceptance-temp-20261122-abc123"
	acceptancePrefix = "acceptance-"
)

func callDeleteEnrollment(id string, svc ...string) []string {
	c := split("iot dps enrollment delete")
	c = append(c, svc...)
	return append(c, split("--enrollment-id "+id+" --auth-type login --output none")...)
}

func callDeleteIdentity(id string, svc ...string) []string {
	c := split("iot hub device-identity delete")
	c = append(c, svc...)
	return append(c, split("--device-id "+id+" --auth-type login --output none")...)
}

func deleteArgs(id string, extra ...string) []string {
	return append(append([]string{"--device-id", id, "--only-prefix", acceptancePrefix}, hostArgs...), extra...)
}

func TestDeleteRefusesAnIdOutsideThePrefix(t *testing.T) {
	for _, id := range []string{deviceID, "meatgeek-dev-simulated-smoker", "xacceptance-1", "acceptance"} {
		t.Run(id, func(t *testing.T) {
			e := newEnv(t)
			e.reply("iot_dps_enrollment_show", enrollmentOut("enabled", "ABC"), 0, "")
			e.reply("iot_hub_device-identity_show", "enabled\n", 0, "")
			r := e.run(del, nil, deleteArgs(id)...)
			assertResult(t, r, 4, "")
			if !strings.Contains(r.stderr, "does not start with --only-prefix 'acceptance-'") {
				t.Errorf("stderr:\n%s", r.stderr)
			}
			// Refused before any az call at all, so certainly no write.
			assertCalls(t, r.calls, nil)
		})
	}
}

func TestDeletePrefixIsMatchedLiterally(t *testing.T) {
	e := newEnv(t)
	r := e.run(del, nil, "--device-id", deviceID, "--only-prefix", "*", "--auth-type", "login")
	assertResult(t, r, 4, "")
	assertCalls(t, r.calls, nil)
}

func TestDeleteNeedsOnlyPrefix(t *testing.T) {
	for name, argv := range map[string][]string{
		"no --only-prefix":    {"--device-id", acceptanceID},
		"empty --only-prefix": {"--device-id", acceptanceID, "--only-prefix", ""},
		"no --device-id":      {"--only-prefix", acceptancePrefix},
	} {
		t.Run(name, func(t *testing.T) {
			e := newEnv(t)
			r := e.run(del, nil, argv...)
			assertResult(t, r, 2, "")
			assertCalls(t, r.calls, nil)
		})
	}
}

func TestDeleteDeletesEnrollmentThenIdentity(t *testing.T) {
	e := newEnv(t)
	e.reply("iot_dps_enrollment_show", enrollmentOut("enabled", "ABC"), 0, "")
	e.reply("iot_hub_device-identity_show", "enabled\n", 0, "")
	r := e.run(del, nil, deleteArgs(acceptanceID)...)
	assertResult(t, r, 0, "deleted "+acceptanceID+"\n")
	assertNoARM(t, r.calls)
	assertCalls(t, writes(r.calls), [][]string{
		callDeleteEnrollment(acceptanceID, "--dps-name", dpsHost),
		callDeleteIdentity(acceptanceID, "--hub-name", hubHost),
	})
}

func TestDeleteSecondRunIsAlreadyDeleted(t *testing.T) {
	e := newEnv(t)
	e.reply("iot_dps_enrollment_show", enrollmentOut("enabled", "ABC"), 0, "")
	e.reply("iot_hub_device-identity_show", "enabled\n", 0, "")
	first := e.run(del, nil, deleteArgs(acceptanceID)...)
	assertResult(t, first, 0, "deleted "+acceptanceID+"\n")
	// Both are gone now.
	e.notFound("iot_dps_enrollment_show")
	e.notFound("iot_hub_device-identity_show")
	second := e.run(del, nil, deleteArgs(acceptanceID)...)
	assertResult(t, second, 0, "already deleted "+acceptanceID+"\n")
	assertCalls(t, writes(second.calls), nil)
}

func TestDeleteOnlyOneExists(t *testing.T) {
	t.Run("only the enrollment", func(t *testing.T) {
		e := newEnv(t)
		e.reply("iot_dps_enrollment_show", enrollmentOut("disabled", "ABC"), 0, "")
		e.notFound("iot_hub_device-identity_show")
		r := e.run(del, nil, deleteArgs(acceptanceID)...)
		assertResult(t, r, 0, "deleted "+acceptanceID+" (no IoT hub device identity)\n")
		assertCalls(t, writes(r.calls), [][]string{callDeleteEnrollment(acceptanceID, "--dps-name", dpsHost)})
	})
	t.Run("only the hub identity", func(t *testing.T) {
		e := newEnv(t)
		e.notFound("iot_dps_enrollment_show")
		e.reply("iot_hub_device-identity_show", "enabled\n", 0, "")
		r := e.run(del, nil, deleteArgs(acceptanceID)...)
		assertResult(t, r, 0, "deleted "+acceptanceID+" (no DPS enrollment)\n")
		assertCalls(t, writes(r.calls), [][]string{callDeleteIdentity(acceptanceID, "--hub-name", hubHost)})
	})
}

func TestDeleteGoneInBetweenIsNotAFailure(t *testing.T) {
	e := newEnv(t)
	e.reply("iot_dps_enrollment_show", enrollmentOut("enabled", "ABC"), 0, "")
	e.reply("iot_hub_device-identity_show", "enabled\n", 0, "")
	e.notFound("iot_hub_device-identity_delete")
	r := e.run(del, nil, deleteArgs(acceptanceID)...)
	assertResult(t, r, 0, "deleted "+acceptanceID+"\n")
}

func TestDeleteFailureIsReported(t *testing.T) {
	e := newEnv(t)
	e.reply("iot_dps_enrollment_show", enrollmentOut("enabled", "ABC"), 0, "")
	e.reply("iot_hub_device-identity_show", "enabled\n", 0, "")
	e.reply("iot_dps_enrollment_delete", "", 1, "ERROR: Forbidden\n")
	r := e.run(del, nil, deleteArgs(acceptanceID)...)
	assertResult(t, r, 1, "")
	if !strings.Contains(r.stderr, "az iot dps enrollment delete failed (exit 1)") {
		t.Errorf("stderr:\n%s", r.stderr)
	}
	// Stopped at the enrollment: the hub identity is left for the next run.
	assertCalls(t, writes(r.calls), [][]string{callDeleteEnrollment(acceptanceID, "--dps-name", dpsHost)})
}

func TestDeletePassesAuthTypeLoginOnEveryAzIotCall(t *testing.T) {
	e := newEnv(t)
	e.reply("iot_dps_enrollment_show", enrollmentOut("enabled", "ABC"), 0, "")
	e.reply("iot_hub_device-identity_show", "enabled\n", 0, "")
	r := e.run(del, nil, "--device-id", acceptanceID, "--only-prefix", acceptancePrefix, "--auth-type", "login")
	assertResult(t, r, 0, "deleted "+acceptanceID+"\n")
	iot := 0
	for _, c := range r.calls {
		if c[0] != "iot" {
			continue
		}
		iot++
		joined := " " + strings.Join(c, " ") + " "
		if !strings.Contains(joined, " --auth-type login ") || strings.Count(joined, "--auth-type") != 1 {
			t.Errorf("az iot call without exactly --auth-type login: az %s", strings.Join(c, " "))
		}
	}
	if iot != 4 {
		t.Errorf("got %d az iot calls, want 4 (two shows, two deletes):%s", iot, formatCalls(r.calls))
	}
}

// --- static checks -----------------------------------------------------------

func TestScriptsParse(t *testing.T) {
	scripts := []string{enrol, revoke, del, "device-common.sh", onboard, remoteScript}
	for _, s := range scripts {
		if out, err := exec.Command("bash", "-n", s).CombinedOutput(); err != nil {
			t.Errorf("bash -n %s: %v\n%s", s, err, out)
		}
	}
	t.Run("shellcheck", func(t *testing.T) {
		sc, err := exec.LookPath("shellcheck")
		if err != nil {
			t.Skip("shellcheck is not installed")
		}
		if out, err := exec.Command(sc, append([]string{"-x"}, scripts...)...).CombinedOutput(); err != nil {
			t.Errorf("shellcheck: %v\n%s", err, out)
		}
	})
}
