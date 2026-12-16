package deviceapi

import (
	"encoding/json"
	"log/slog"

	"gobot.io/x/gobot/v2"

	"github.com/stevebargelt/meatgeekv2/apps/device-controller/internal/logging"
	"github.com/stevebargelt/meatgeekv2/apps/device-controller/internal/tempunit"
)

// addUnitCommand adds set_temperature_unit: POST
// /api/robots/MeatGeekBot/commands/set_temperature_unit with
// {"temperatureUnit":"celsius"} (the contract's TemperatureUnit) tells the
// controller the Device's unit, which its displays show (#1009). set takes
// the unit; its error means the unit is shown but was not saved for the next
// start.
//
// gobot answers every command 200 with {"result": …}, so the result says
// what happened: {"temperatureUnit":"celsius"}, with "saved":false when set
// failed, or {"error":"…"} for a body that is not a unit (set is not called).
func addUnitCommand(robot *gobot.Robot, set func(tempunit.Unit) error) {
	robot.AddCommand("set_temperature_unit", func(params map[string]interface{}) interface{} {
		name, _ := params["temperatureUnit"].(string)
		u, ok := tempunit.ParseUnit(name)
		if !ok {
			slog.Warn("set_temperature_unit: not a temperature unit", "temperatureUnit", params["temperatureUnit"])
			return marshal(map[string]any{"error": "temperatureUnit must be fahrenheit or celsius"})
		}
		res := map[string]any{"temperatureUnit": u.String()}
		if err := set(u); err != nil {
			slog.Warn("set_temperature_unit: shown, but not saved for the next start", "temperatureUnit", u.String(), logging.Err(err))
			res["saved"] = false
		} else {
			slog.Info("set_temperature_unit: the displays show the Device's unit", "temperatureUnit", u.String())
		}
		return marshal(res)
	})
}

// marshal is v as a JSON string, the shape every command here returns.
func marshal(v map[string]any) string {
	b, _ := json.Marshal(v) // a map of strings and bools always marshals
	return string(b)
}
