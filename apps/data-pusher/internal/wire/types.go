// Package wire defines the V2 telemetry wire types that the
// data-pusher exchanges with the cloud side, plus the V1->V2 mappers that
// translate the device-controller's local-HTTP JSON (apps/device-controller/
// main.go:254-276) into those shapes.
//
// Source of truth for these structs is libs/api-specs/spec/components/schemas/
// {temperature,device}.yaml. They are hand-written here
// rather than codegen'd because the pusher only needs a small subset and
// owns the V1->V2 translation seam end-to-end.
package wire

import (
	"time"
)

// V1Status mirrors the JSON the device-controller serves at
// GET /api/robots/MeatGeekBot/commands/get_status. The shape lives in
// apps/device-controller/internal/deviceapi/status.go (Status); the NaN-aware MarshalJSON
// on Temps means SmokerTemp et al. arrive as `null` from the wire (not NaN),
// so the V1 unwrap uses *float64 to model both the "missing" and the
// "explicit 0.0 unplugged" cases.
type V1Status struct {
	ID          string    `json:"id"`
	TTL         int       `json:"ttl"`
	SmokerID    string    `json:"smokerid"`
	Type        string    `json:"type"`
	Temps       V1Temps   `json:"temps"`
	CurrentTime time.Time `json:"currentTime"`
}

// V1Temps mirrors the device-controller's Temps struct. The controller
// emits null for NaN/Inf via its custom MarshalJSON, so we accept pointers
// here to distinguish "absent" from a real zero reading.
type V1Temps struct {
	SmokerTemp *float64 `json:"smokerTemp"`
	Probe1Temp *float64 `json:"probe1Temp"`
	Probe2Temp *float64 `json:"probe2Temp"`
	Probe3Temp *float64 `json:"probe3Temp"`
	Probe4Temp *float64 `json:"probe4Temp"`
}

// TemperatureReading mirrors libs/api-specs/spec/components/schemas/
// temperature.yaml#/TemperatureReading. cookId and the five temperatures are
// optional: each is a pointer with omitempty, so a nil field is omitted from
// the JSON (never sent as null). The bare-getCurrent handler returns the
// object directly without wrapping.
type TemperatureReading struct {
	DeviceID   string    `json:"deviceId"`
	Timestamp  time.Time `json:"timestamp"`
	CookID     *string   `json:"cookId,omitempty"`
	SmokerTemp *float64  `json:"smokerTemp,omitempty"`
	Probe1Temp *float64  `json:"probe1Temp,omitempty"`
	Probe2Temp *float64  `json:"probe2Temp,omitempty"`
	Probe3Temp *float64  `json:"probe3Temp,omitempty"`
	Probe4Temp *float64  `json:"probe4Temp,omitempty"`
}

// V2DeviceStatus mirrors device.yaml#/DeviceStatus — the hardware
// controller status snapshot (sensor readings and system health).
type V2DeviceStatus struct {
	DeviceID     string         `json:"deviceId"`
	Timestamp    time.Time      `json:"timestamp"`
	CurrentTemps V2CurrentTemps `json:"currentTemps"`
	SystemHealth V2SystemHealth `json:"systemHealth"`
}

// V2CurrentTemps mirrors DeviceStatus.currentTemps. `smoker` is required
// per the spec; the probe fields are optional.
type V2CurrentTemps struct {
	Smoker float64  `json:"smoker"`
	Probe1 *float64 `json:"probe1,omitempty"`
	Probe2 *float64 `json:"probe2,omitempty"`
	Probe3 *float64 `json:"probe3,omitempty"`
	Probe4 *float64 `json:"probe4,omitempty"`
}

// V2SystemHealth mirrors DeviceStatus.systemHealth. The pusher does not
// have first-class host metrics yet, so the integration step will populate
// this with conservative defaults; the type is defined here so the
// downstream wire shape is locked.
type V2SystemHealth struct {
	CPUUsage      float64 `json:"cpuUsage"`
	MemoryUsage   float64 `json:"memoryUsage"`
	DiskUsage     float64 `json:"diskUsage"`
	NetworkStatus string  `json:"networkStatus"`
}

// DeviceTelemetryBatch is the optional batch envelope used when the pusher
// wants to ship multiple readings + a status snapshot in a single IoT Hub
// message. The current implementation emits TemperatureReading directly;
// this is reserved for ticket #6 / future batching needs.
type DeviceTelemetryBatch struct {
	DeviceID  string               `json:"deviceId"`
	BatchID   string               `json:"batchId"`
	Timestamp time.Time            `json:"timestamp"`
	CookID    *string              `json:"cookId,omitempty"`
	Readings  []TemperatureReading `json:"readings"`
	Status    *V2DeviceStatus      `json:"status,omitempty"`
}
