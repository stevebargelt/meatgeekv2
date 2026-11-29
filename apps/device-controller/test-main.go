//go:build testserver

package main

import (
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"time"
)

// Mock temperature data for testing
type TemperatureResponse struct {
	Temps struct {
		SmokerTemp  *float64 `json:"smokerTemp"`
		Food1Temp *float64 `json:"food1Temp"`
		Food2Temp *float64 `json:"food2Temp"`
		Food3Temp *float64 `json:"food3Temp"`
		Food4Temp *float64 `json:"food4Temp"`
	} `json:"temps"`
	Status struct {
		SmokerID    string `json:"smokerid"`
		CurrentTime string `json:"currentTime"`
	} `json:"status"`
}

func main() {
	fmt.Println("🚀 MeatGeek Device Controller Test Build")
	fmt.Printf("Version: %s\n", getVersion())
	fmt.Printf("Build Time: %s\n", getBuildTime())
	
	// Start mock API server
	http.HandleFunc("/api/robots/MeatGeekBot/commands/get_status", getStatusHandler)
	http.HandleFunc("/api/robots/MeatGeekBot/commands/get_temps", getTempsHandler)
	http.HandleFunc("/health", healthHandler)
	
	fmt.Println("🌡️  Mock temperature API started on http://localhost:3000")
	fmt.Println("   Available endpoints:")
	fmt.Println("   - GET /api/robots/MeatGeekBot/commands/get_status")
	fmt.Println("   - GET /api/robots/MeatGeekBot/commands/get_temps") 
	fmt.Println("   - GET /health")
	
	log.Fatal(http.ListenAndServe(":3000", nil))
}

func getStatusHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	
	// Generate mock temperature data
	smokerTemp := 225.0 + (float64(time.Now().Unix()%20) - 10) // 215-235°F
	food1Temp := 165.0 + (float64(time.Now().Unix()%10) - 5) // 160-170°F
	food2Temp := 145.0 + (float64(time.Now().Unix()%8) - 4)  // 141-149°F
	
	response := TemperatureResponse{}
	response.Temps.SmokerTemp = &smokerTemp
	response.Temps.Food1Temp = &food1Temp
	response.Temps.Food2Temp = &food2Temp
	response.Temps.Food3Temp = nil // Food Port 3 empty
	response.Temps.Food4Temp = nil // Food Port 4 empty
	
	response.Status.SmokerID = "meatgeek3"
	response.Status.CurrentTime = time.Now().UTC().Format(time.RFC3339)
	
	if err := json.NewEncoder(w).Encode(response); err != nil {
		http.Error(w, "Failed to encode response", http.StatusInternalServerError)
	}
}

func getTempsHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	
	// Generate mock temperature data (temps only)
	smokerTemp := 225.0 + (float64(time.Now().Unix()%20) - 10)
	food1Temp := 165.0 + (float64(time.Now().Unix()%10) - 5)
	food2Temp := 145.0 + (float64(time.Now().Unix()%8) - 4)
	
	temps := struct {
		Temps struct {
			SmokerTemp  *float64 `json:"smokerTemp"`
			Food1Temp *float64 `json:"food1Temp"`
			Food2Temp *float64 `json:"food2Temp"`
			Food3Temp *float64 `json:"food3Temp"`
			Food4Temp *float64 `json:"food4Temp"`
		} `json:"temps"`
	}{}
	
	temps.Temps.SmokerTemp = &smokerTemp
	temps.Temps.Food1Temp = &food1Temp
	temps.Temps.Food2Temp = &food2Temp
	temps.Temps.Food3Temp = nil
	temps.Temps.Food4Temp = nil
	
	if err := json.NewEncoder(w).Encode(temps); err != nil {
		http.Error(w, "Failed to encode response", http.StatusInternalServerError)
	}
}

func healthHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	
	health := map[string]interface{}{
		"status":    "healthy",
		"timestamp": time.Now().UTC().Format(time.RFC3339),
		"version":   getVersion(),
		"uptime":    time.Since(time.Now()).Seconds(),
		"service":   "device-controller-test",
	}
	
	if err := json.NewEncoder(w).Encode(health); err != nil {
		http.Error(w, "Failed to encode response", http.StatusInternalServerError)
	}
}

func getVersion() string {
	return "test-build"
}

func getBuildTime() string {
	return time.Now().Format("2006-01-02_15:04:05")
}