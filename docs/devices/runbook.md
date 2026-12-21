# Device runbook: onboard, claim, release, revoke

This runbook covers a MeatGeek device's life:

1. Onboard a fresh Raspberry Pi with one command from your laptop.
2. Claim it in the web app.
3. Release it.
4. Revoke it if it is lost.

The commands run against the dev environment (`meatgeek-v2-dev-rg`).

## The device

- A Raspberry Pi 4 with an MCP3008 ADC on SPI (1 Smoker Probe RTD and 4 food probe RTDs)
  and a display on I2C bus 1: the 2.42" SSD1309 OLED on the HAT's J8 (`0x3C` or `0x3D`), the
  20 × 4 LCD at `0x27`, or both. The controller runs with none; it logs `display found` or
  `display not found` for each at start.
- Raspberry Pi OS Lite (64-bit, `aarch64`), Raspberry Pi's port of Debian
  Trixie: the image the enrolled Pi runs. Onboarding also handles plain 64-bit
  Debian, which needs the udev rules and I2C overlay it installs. SPI must be
  on (`/dev/spidev0.0` exists). The command turns I2C on itself.
- You can reach it as `pi@<lan ip>` over ssh with a key, with no password.
  `pi` may need a password for `sudo`.

It runs three services as the system user `meatgeek`:

| Service               | Binary                               | What it does                                                                                                                                                                                                                               |
| --------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `meatgeek-controller` | `/usr/local/bin/meatgeek-controller` | Reads the sensors, drives the displays, and serves the local API on port 3000                                                                                                                                                              |
| `meatgeek-pusher`     | `/usr/local/bin/meatgeek-pusher`     | Sends readings to Azure IoT Hub. It authenticates with the device's own certificate (DPS mode)                                                                                                                                             |
| `meatgeek-otelcol`    | `/usr/local/bin/meatgeek-otelcol`    | The telemetry collector ([apps/collector](../../apps/collector/README.md)). It receives OTLP from the other two on `127.0.0.1:4317`/`4318`, reads their journald logs, queues on disk, and sends traces, logs and metrics to Azure Monitor |

The pusher keeps its state in `/var/lib/meatgeek-pusher` (mode `0700`). That
holds the device's private key, which never leaves the Pi, its certificate,
the cached DPS assignment, the claim code, the queue and the cook session.
Its settings are in `/etc/meatgeek-pusher/env` (mode `0640`, `root:meatgeek`):
the DPS ID scope, the device id, the state directory and the controller's URL.
That file holds no secret, and no connection string.

The controller keeps the Device's last known temperature unit, for its displays, in
`/var/lib/meatgeek-controller` (mode `0700`, owned by `meatgeek`; its unit's
`StateDirectory=`, passed to it as `STATE_DIRECTORY`).

The controller and the pusher have `OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318`
in their units, so their traces go to the collector on the same Pi. The controller's
metrics go there too, and it reads the device id from `/etc/meatgeek-controller/env`
(`MEATGEEK_DEVICE_ID`, mode `0644`, written by onboarding's install phase) to tag both.

The collector signs in to Azure Monitor as the Entra app
`meatgeek-v2-dev-device-telemetry` (bootstrap creates it) with the Device's
second key: an RSA key the Pi makes for itself, because Entra refuses the
DPS key (ECDSA) as an app credential (#433, decision 4). What onboarding
installs for it:

| Path                                               | Mode, owner             | What it is                                                                                                                                |
| -------------------------------------------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `/usr/local/bin/meatgeek-otelcol`                  | `0755`                  | The arm64 binary of the release `collector-v<version>` (`BUILDER_VERSION` in `apps/collector/build.sh`), checked against its `SHA256SUMS` |
| `/etc/meatgeek-otelcol/config.yaml`                | `0644`                  | `apps/collector/config.sample.yaml`: OTLP on loopback only, journald for the two units, a disk-backed queue                               |
| `/etc/meatgeek-otelcol/env`                        | `0640`, `root:meatgeek` | The tenant, the app's client id, the key's path, the three ingestion URLs and the queue's directory. No secret                            |
| `/etc/systemd/system/meatgeek-otelcol.service`     | `0644`                  | Runs as `meatgeek`, in group `systemd-journal` so it can read the journal                                                                 |
| `/var/lib/meatgeek-otelcol/identity/telemetry.pem` | `0600`, `meatgeek`      | The RSA key, then its self-signed certificate (CN = device id, 10 years), in one file as `azure_auth` wants. The key never leaves the Pi  |
| `/var/lib/meatgeek-otelcol/queue/`                 | `meatgeek`              | The queue: telemetry waits here while Azure Monitor is out of reach                                                                       |

The certificate (never the key) is added to the app as a credential named by
the device id. One per Device; the app holds about 1,200.

### The hand-wired Device: divider probe-high

The controller has to know which side of its divider each **Probe** is on
(`--divider`, see the [controller README](../../apps/device-controller/README.md#configuration)).
The default, `probe-low`, is the HAT: a **Device** built on the board needs
nothing here. The one hand-wired **Device** has its **Probes** on the 3.3V side,
so it needs `--divider=probe-high`. That flag also applies its hand-tuned
per-**Port** corrections. Without it, that **Device** reads wildly wrong
temperatures or none at all.

Set it with a systemd drop-in. Onboarding replaces only
`/etc/systemd/system/meatgeek-controller.service`, never the drop-in directory,
so the setting survives running onboarding again.

**Add the drop-in before you deploy a controller build that has `--divider`
(onboarding from a `main` at or after #384) to that Device.** A build from before
it does not parse flags, so it ignores the argument and keeps reading as it
does today: adding the drop-in first is safe. The new build then starts with
the right divider. Deployed the other way round, the new build runs as
`probe-low` until the drop-in is added.

On the hand-wired Pi:

```sh
sudo mkdir -p /etc/systemd/system/meatgeek-controller.service.d
sudo tee /etc/systemd/system/meatgeek-controller.service.d/divider.conf >/dev/null <<'EOF'
[Service]
ExecStart=
ExecStart=/usr/local/bin/meatgeek-controller --divider=probe-high
EOF
sudo systemctl daemon-reload
sudo systemctl restart meatgeek-controller
```

The empty `ExecStart=` clears the unit's own line; without it systemd refuses
a second `ExecStart` for a `Type=simple` service. Check it took:

```sh
systemctl cat meatgeek-controller            # shows divider.conf after the unit
journalctl -u meatgeek-controller -n 50 --no-pager | grep divider
# {"time":"…","level":"info","msg":"Starting MeatGeek controller","divider":"probe-high"}
```

The second line appears once the new build runs. Then the probes read what
they did before. To undo it, delete `divider.conf`, then run `daemon-reload`
and restart again.

## Prerequisites (laptop, once)

On macOS:

```sh
brew install go azure-cli
az login
az extension add --name azure-iot
git clone https://github.com/stevebargelt/meatgeekv2.git   # or: git checkout main && git pull
cd meatgeekv2
```

Run the command from a checkout of `main`: it builds both binaries from that
checkout, and downloads the collector release it names. Your Azure account
needs Owner (or Contributor) on the resource group, because `--auth-type key`
reads the DPS and hub keys through ARM. It also needs to be an owner of the
Entra app `meatgeek-v2-dev-device-telemetry` (bootstrap's `az ad app create`
makes the account that ran it one), to add the Device's telemetry certificate
to it. The laptop needs `curl` and
`openssl` (macOS has both). If
ssh to the Pi asks for a password, install your key first with
`ssh-copy-id pi@<lan ip>`.

## Onboard

```sh
apps/data-pusher/deploy/onboard-pi.sh pi@<lan ip>
```

Options:

| Option                         | Default                                                                                                                                   |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `--device-id <id>`             | `meatgeek-` and the last 8 hex digits of the Pi's serial number (`/proc/device-tree/serial-number`, or `Serial` in `/proc/cpuinfo`)       |
| `--resource-group <name>`      | `meatgeek-v2-dev-rg`                                                                                                                      |
| `--web-origin <url>`           | `https://meatgeekv2-web.vercel.app`                                                                                                       |
| `--dps <name>`, `--hub <name>` | the only DPS and the only IoT hub in the resource group                                                                                   |
| `--auth-type key\|login`       | `key`; passed to `enrol-device.sh`                                                                                                        |
| `--collector <path>`           | the arm64 binary of the release `collector-v<version>`; pass a local build (`bash apps/collector/build.sh arm64`) to install that instead |

The command runs these steps in order:

1. **Preflight.** It changes nothing. It checks Go (at least the version in
   `go.mod`), `az` and its sign-in, the azure-iot extension, and that the
   resource group has exactly one DPS and one hub. It reads the DPS ID scope.
   It finds the device-telemetry app (`<group without -rg>-device-telemetry`)
   and reads the ingestion URLs from the resources Terraform made
   (`…-otlp-dce`, `…-otlp-dcr`, `…-otlp-metrics-dce`, `…-otlp-metrics-dcr`);
   a missing app says `fix: bash apps/infrastructure/bootstrap/bootstrap.sh`.
   Then it checks ssh to the Pi, that the Pi is `aarch64`, and that
   `/dev/spidev0.0` exists. A failed check prints the command that fixes it,
   such as `fix: brew install go`, `fix: az login` or
   `fix: az extension add --name azure-iot`.
2. **Build.** It builds `meatgeek-controller` and `meatgeek-pusher` on the
   laptop for `linux/arm64` with `CGO_ENABLED=0`. It downloads the collector
   release and stops if the binary does not match the release's `SHA256SUMS`.
   It copies them, the collector's config, the systemd units, the udev rule,
   the Wi-Fi watchdog and `remote-install.sh` to `/tmp/meatgeek-onboard/` on
   the Pi.
3. **Install.** This is the first sudo prompt. It creates the `meatgeek`
   user and installs the binaries. It installs a udev rule that gives group
   `meatgeek` the SPI and I2C device nodes. It turns I2C on and installs the
   units, the collector's binary, config and unit among them. It creates the
   device's key and certificate, then the telemetry key and certificate (an
   existing one is kept). It starts the controller. It sets every NetworkManager Wi-Fi connection to retry
   forever (`connection.autoconnect-retries 0`), so a short Wi-Fi drop never
   leaves the Device offline; a Pi without NetworkManager or without a Wi-Fi
   connection is left alone, and the output says so. It installs and starts
   the Wi-Fi watchdog, which resets a stuck Wi-Fi chip (see "Device offline
   but its displays show temperatures" below).
4. **Enrol.** It copies both certificates (never a key) back to the laptop and
   enrols the device certificate in DPS with `enrol-device.sh`. It adds the
   telemetry certificate to the device-telemetry app, named by the device id,
   unless the app already holds it; a credential with that name and another
   certificate (the Pi was set up from scratch) is removed after the new one
   is in.
5. **Start.** This is the second sudo prompt. It writes the collector's env
   file and (re)starts the collector, then writes the pusher's env file and
   (re)starts the pusher. It waits up to 120 s for the pusher to register
   with DPS and hold a claim code, then removes `/tmp/meatgeek-onboard`.

Both sudo prompts come from `sudo` on the Pi: type the Pi's password for
`pi`. That is the only time anything needs root. No sudoers change is made.

The command ends by printing the device id and one of two results.

If the device is not claimed yet:

```
Device id:   meatgeek-abcdef12
Claim code:  7K3M-9QXR-2HTV
Expires:     2026-11-24T12:00:00Z
Claim it at: https://meatgeekv2-web.vercel.app/devices/claim?deviceId=meatgeek-abcdef12
```

If someone has already claimed it:

```
Device id:   meatgeek-abcdef12
already claimed: release it in the web app to claim it again
```

The claim code is shown only in your terminal. It is not in the URL, in a
file on the laptop, or in any log. It is valid for 24 hours. To get a fresh
one, run the command again.

**It is safe to run again.** On a Pi that is already set up, a second run
changes nothing except restarting the collector and the pusher, which
replaces an expired code. On a Pi onboarded before #584, it installs the
collector and turns telemetry on.
It prints the same device id and a valid code. Run it again after you pull a
newer `main`: it replaces only the binaries and units that changed, and
restarts the services that use them.

### If I2C was off

The first run on a fresh Pi may stop after the install with:

```
I2C was off; reboot the Pi (`sudo reboot`) and run the same command again
```

It exits with code 4. It has added `dtparam=i2c_arm=on` to
`/boot/firmware/config.txt`, once. On Debian's `raspi-firmware` it also adds
the line to `/etc/default/raspi-firmware-custom`, so a kernel upgrade keeps
it. It has also set the `i2c-dev` module to load at boot
(`/etc/modules-load.d/meatgeek.conf`). Reboot the Pi (`ssh pi@<lan ip> sudo
reboot`), wait for it to come back, and run the same command. It carries on
from where it stopped.

### Exit codes

| Code | Meaning                                                                                                            |
| ---- | ------------------------------------------------------------------------------------------------------------------ |
| 0    | Done. The claim code, or "already claimed", is printed                                                             |
| 2    | A usage error, or the Pi's serial number could not be read: pass `--device-id`                                     |
| 4    | Either the Pi must reboot (I2C was just turned on), or the device is revoked (see [Revoke](#revoke-a-lost-device)) |
| 5    | The pusher did not register with DPS within 120 s. The Pi's last 30 pusher log lines are printed                   |
| 1    | Anything else, including a failed preflight check (with its fix)                                                   |

## Claim

Open the URL the command printed. It goes to the web app's claim screen with
the device id filled in. Sign in, type the claim code, and claim the device.
The device then belongs to your account and appears under **Devices**.

A code works once. After a claim, running the command again prints
"already claimed".

The claim, and every later change to the Device in the app, also writes the
Device's temperature unit (`fahrenheit` or `celsius`) to the twin's desired
`temperatureUnit` (#1009). The API logs `deviceUnitTwin patched (celsius)`,
`unchanged` or `noTwin`, or `deviceUnitTwin failed: <code>` as a warning; a
failure never fails the claim or the change, and the next change writes the
unit again. The data-pusher reads it from the twin and tells the controller,
whose displays then show it; `journalctl -u meatgeek-pusher` logs
`unitsync: the controller shows the Device's temperature unit`. Until then the
displays show the last unit they were told (`last known`), else °F (`default`).

## Release

In the web app, go to **Devices**. Press **Release** on the device's row and
confirm. The device leaves your account, and on its next twin update it mints
a new claim code, so it can be claimed again. Run the onboarding command to
see the new code.

The release is refused while a cook is active on the device. Stop the cook
first.

## Revoke a lost device

If a device is lost or stolen, revoke it, then release it:

```sh
apps/data-pusher/deploy/revoke-device.sh --device-id meatgeek-abcdef12
```

This disables the device's DPS enrollment and its IoT Hub identity. The hub
then refuses it, and it cannot register again. It also removes the Device's
telemetry certificate from the `meatgeek-v2-dev-device-telemetry` app, so the
Pi's collector can no longer send telemetry. Your `az` login needs to be able
to change that app, as for onboarding. Nothing in DPS or IoT Hub is deleted,
and running it again changes nothing (`already revoked`). Then release the
device in the web app. The script does not change who owns it.

**Release keeps the certificate.** Release deletes only the device document, bumps
the twin's desired `claimGeneration` and clears its `claimClaimantHash`. The consumed
code's hash is kept, so the old claim code never works again, and the device mints a
new one. Its cooks stay in the owner's history. Nothing in DPS, IoT Hub or the
telemetry app changes, so its collector keeps sending telemetry. Only revoke removes it.

The onboarding command refuses a revoked device with exit 4:

```
this device was revoked; re-run with REINSTATE=1 if you mean to bring it back
```

To bring a revoked Pi back (it was found, or it was revoked by mistake), run
the onboarding command with `REINSTATE=1`:

```sh
REINSTATE=1 apps/data-pusher/deploy/onboard-pi.sh pi@<lan ip>
```

It adds the Pi's telemetry certificate to the app again
(`telemetry certificate added` in its output).

A re-imaged Pi with the same serial number has the same device id and a new
key. The command replaces the certificate in its enrollment (`certificate
replaced` in its output) without being asked.

See [`apps/data-pusher/deploy/README.md`](../../apps/data-pusher/deploy/README.md)
for `enrol-device.sh` and `revoke-device.sh` in detail.

## Measuring latency

Two round trips can be read from data that is always there (HAR-150). Neither
depends on App Insights sampling.

**A cook started in the web app reaching the Pi.** When the pusher applies a
cook change it logs the time the API wrote it to the twin and how long it took
to arrive:

```sh
journalctl -u meatgeek-pusher --no-pager | grep applyLagMs
```

```text
... msg="iothub twin: applied and reported desired properties" appliedDesiredVersion=7 applyLagMs=840 cookId=… desiredUpdatedAt="2026-11-23T18:02:11.123Z" source=patch
```

- `desiredUpdatedAt` is the twin's desired `cookUpdatedAt`: the API's clock
  just before it sent the PATCH that set or cleared the cook (HAR-152). Every
  cook start and stop stamps it, in the same PATCH as `activeCookId` and
  `correlationId`.
- Why not IoT Hub's own `$metadata.<property>.$lastUpdated` (HAR-150's first
  source)? A desired patch IoT Hub delivers over MQTT carries only the changed
  properties and `$version`, never `$metadata`; only a full twin GET does. So
  a live cook change had no write time and logged no lag. The pusher still
  falls back to `$metadata` when a twin has no `cookUpdatedAt` (one the API
  wrote before HAR-152), which only helps on `source=get`.
- `applyLagMs` is the Pi's clock when the change arrived, minus
  `desiredUpdatedAt`. It compares two clocks, the API's and the Pi's, so it
  assumes both are right (NTP); a few ms of skew either way is noise.
- `source=patch`: the change arrived while connected. `source=get`: the Pi read
  it from the whole twin on connect, so the lag includes any time it was
  offline.
- No `applyLagMs` on the line means the twin carried no write time for the
  change (no `cookUpdatedAt` and, on a patch, never any `$metadata`), or no
  cook property changed (a claim-only change, or a reconnect with the same
  cook).
- The live `device twin` proof checks this on every deploy: its simulated
  device prints the same measurement on its twin line, and the proof's PASS
  line for the cook start ends `— applyLagMs <n>` (also
  `METRIC twin-device-apply-lag-ms`). That run is a reconnect (`source=get`),
  so it includes the seconds between the start and simdevice connecting.

**A reading on the Pi reaching the owner.** The API records two histograms for
every reading it pushes to an owner, in Application Insights `customMetrics`:

- `meatgeek.reading.hub_lag_ms`: IoT Hub's enqueued time minus the reading's
  own timestamp (device → hub);
- `meatgeek.reading.push_lag_ms`: the push time minus the reading's timestamp
  (device → hub → API → SignalR).

```sh
az monitor app-insights query -g meatgeek-v2-dev-rg --app meatgeek-v2-dev-appinsights \
  --analytics-query "customMetrics
| where name startswith 'meatgeek.reading'
| summarize readings = sum(valueCount), avgMs = sum(valueSum) / sum(valueCount),
            minMs = min(valueMin), maxMs = max(valueMax)
    by name, bin(timestamp, 1m)
| order by timestamp desc"
```

The exporter sends one aggregate per metric per minute (count, sum, min, max),
not one row per reading, so there are no true per-reading percentiles: read the
mean and the worst case per minute. Rows with `customDimensions.negative ==
true` are readings stamped ahead of the API's clock (device clock skew),
recorded as 0. Push-lag rows with `customDimensions.late == true` are readings
pushed more than 10 s after their timestamp; the
[`reading-to-screen` alert](../monitoring/observability.md#reading-to-screen-severity-2)
counts them. The metrics carry no device or user, so this is every device's
readings together; run it while only the Pi is cooking.

## Troubleshooting

On the Pi:

```sh
systemctl status meatgeek-controller meatgeek-pusher meatgeek-otelcol
journalctl -u meatgeek-pusher -n 100 --no-pager     # registration, twin, publishing
journalctl -u meatgeek-controller -n 100 --no-pager # sensors, displays, the local API
journalctl -u meatgeek-otelcol -n 100 --no-pager    # the collector: what it sends to Azure Monitor
curl -s http://localhost:3000/api/robots/MeatGeekBot/commands/get_status   # the controller's local API (sudo apt install curl)
sudo -u meatgeek meatgeek-pusher claim-code --state-dir /var/lib/meatgeek-pusher
```

- **The pusher logs that DPS refused the registration.** The enrollment is
  missing or disabled. Run the onboarding command again. If it says the
  device is revoked, see [Revoke](#revoke-a-lost-device).
- **The pusher cannot reach the controller.** Check `journalctl -u
meatgeek-controller` and the local API above. The pusher reads
  `DEVICE_URL=http://localhost:3000`.
- **The controller cannot open `/dev/spidev0.0` or `/dev/i2c-1`.** Check
  `ls -l /dev/spidev0.0 /dev/i2c-1`. Both should be group `meatgeek`, mode
  `crw-rw----`. If they are not, run `sudo udevadm trigger` or reboot.
- **The start step times out (exit 5).** The printed log lines say why. The
  usual causes are the Pi having no internet access, or a clock so wrong that
  TLS fails. Run the command again once that is fixed.
- **Device offline but its displays show temperatures.** The controller is
  reading the probes; the Pi has no network, so nothing reaches IoT Hub and
  the app shows no new Reading. First, from the laptop, confirm the hub sees
  it disconnected:

  ```sh
  az iot hub device-identity show --hub-name <hub> --device-id <id> \
    --query '{state:connectionState, lastActivity:lastActivityTime}'
  ```

  `Disconnected` with a `lastActivity` that stopped when the Readings did
  points at the Pi's network. On the Pi (attach a keyboard and screen, or
  wired Ethernet, if ssh cannot reach it), read NetworkManager's journal
  around that time:

  ```sh
  journalctl -u NetworkManager -u wpa_supplicant --since '-2h' --no-pager | grep -iE 'wlan0|assoc|fail|secrets'
  nmcli -f NAME,TYPE,DEVICE,STATE connection show
  nmcli -g connection.autoconnect-retries connection show '<wifi connection>'
  ```

  A line such as `ASSOC-REJECT`, then `no-secrets` or `association took too
long`, then no more attempts, means NetworkManager gave up after its few
  default retries (`-1`). On 1 Dec 2026 that kept meatgeek-proto1 offline for
  55 minutes after a 25-second drop (#531). Set the connection to retry
  forever and bring it up now:

  ```sh
  sudo nmcli connection modify '<wifi connection>' connection.autoconnect-retries 0
  sudo nmcli connection up '<wifi connection>'
  ```

  The setting is kept in the connection's profile, so it survives a reboot.
  Running the onboarding command again sets it on every Wi-Fi connection;
  a Pi onboarded after #531 has it already. data-pusher needs nothing: it
  reconnects on its own and replays its disk queue.

  Retrying forever is not always enough: a Pi 4's Wi-Fi chip can stay stuck
  after a rejection, so every retry fails until the chip is reset. On 1 Dec
  2026 meatgeek-proto1 failed 155 attempts over 70 minutes, then connected at
  once after a reboot (#554). Onboarding installs a Wi-Fi watchdog for this
  (`meatgeek-wifi-watchdog.timer`, once a minute). While the Pi has no
  default route, or its gateway does not answer a ping, it restarts NetworkManager after 3 minutes,
  reloads the Wi-Fi driver (`brcmfmac`) after 6, and reboots after 15, at
  most once an hour. Read what it did:

  ```sh
  journalctl -t wifi-watchdog --since '-1d' --no-pager
  systemctl status meatgeek-wifi-watchdog.timer
  ```

  `offline: gateway … does not answer` or `offline: no default route` starts an outage; `restarting
  NetworkManager`, `reloading the Wi-Fi driver` and `rebooting` are its
  steps; `online again: … after 7m 0s offline` ends it. The step before
  `online again` is the last one the watchdog took, which may or may not be
  what fixed it: the access point can come back on its own. A reboot starts
  afresh (the outage lives in `/run`), so no `online again` follows
  `rebooting`; `journalctl -b -1 -t wifi-watchdog` shows the boot before.
  `not rebooting, the watchdog rebooted … ago` means
  the Pi was rebooted by the watchdog within the hour; it reboots once that
  hour has passed. A Pi that goes through every step and still stays offline
  has a problem a reset does not fix: the access point, the password, or the
  signal. The timer is missing on a Pi onboarded before #554; run the
  onboarding command again to install it.
