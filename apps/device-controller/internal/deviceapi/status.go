package deviceapi

import (
	"encoding/json"
	"math"
	"sync"
	"time"
)

// Temps is the five RTD readings, in Fahrenheit. A probe with no reading
// (unplugged, faulty, or not yet sampled) is NaN, served as JSON null (see
// MarshalJSON); internal/rtd decides what is a reading (HAR-151). 0 is a real
// 0 °F reading, not "unplugged".
type Temps struct {
	SmokerTemp float64 `json:"smokerTemp"`
	Food1Temp  float64 `json:"food1Temp"`
	Food2Temp  float64 `json:"food2Temp"`
	Food3Temp  float64 `json:"food3Temp"`
	Food4Temp  float64 `json:"food4Temp"`
}

// Status is the smoker state get_status serves. Its JSON shape is the
// contract the data-pusher parses (apps/data-pusher/internal/wire.V1Status):
// do not change a field or a tag without changing the pusher and the golden
// file libs/api-interfaces/test-vectors/controller-get-status.json.
type Status struct {
	ID          string    `json:"id"`
	TTL         int       `json:"ttl"`
	SmokerID    string    `json:"smokerid"`
	Type        string    `json:"type"`
	Temps       Temps     `json:"temps"`
	CurrentTime time.Time `json:"currentTime"`
}

// MarshalJSON serves NaN and Inf readings as null, which encoding/json
// cannot encode on its own.
func (t Temps) MarshalJSON() ([]byte, error) {
	type Alias Temps
	temp := struct {
		SmokerTemp interface{} `json:"smokerTemp"`
		Food1Temp  interface{} `json:"food1Temp"`
		Food2Temp  interface{} `json:"food2Temp"`
		Food3Temp  interface{} `json:"food3Temp"`
		Food4Temp  interface{} `json:"food4Temp"`
		Alias
	}{
		Alias: Alias(t),
	}

	temp.SmokerTemp = handleNaN(t.SmokerTemp)
	temp.Food1Temp = handleNaN(t.Food1Temp)
	temp.Food2Temp = handleNaN(t.Food2Temp)
	temp.Food3Temp = handleNaN(t.Food3Temp)
	temp.Food4Temp = handleNaN(t.Food4Temp)

	return json.Marshal(temp)
}

// handleNaN converts NaN and Inf to nil, which serializes as null.
func handleNaN(val float64) interface{} {
	if math.IsNaN(val) || math.IsInf(val, 0) {
		return nil
	}
	return val
}

// StatusSource is where the commands read the smoker state. main passes the
// hardware-backed Store; tests pass fixed temperatures.
type StatusSource interface {
	Status() Status
}

// Store is a StatusSource safe for one writer (the hardware loop) and many
// readers (the HTTP commands).
type Store struct {
	mu sync.RWMutex
	s  Status
}

// NewStore returns a Store holding initial.
func NewStore(initial Status) *Store {
	return &Store{s: initial}
}

// Status returns a copy of the current state.
func (st *Store) Status() Status {
	st.mu.RLock()
	defer st.mu.RUnlock()
	return st.s
}

// Update changes the state under the lock.
func (st *Store) Update(fn func(*Status)) {
	st.mu.Lock()
	defer st.mu.Unlock()
	fn(&st.s)
}
