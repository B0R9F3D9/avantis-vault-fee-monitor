package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"time"
)

const apiURL = "https://api.avantisfi.com/v1/cached/history/analytics/collateral-ratio/0"

type HistoryEntry struct {
	Date             string  `json:"date"`
	VaultBufferRatio float64 `json:"vaultBufferRatio"`
}

type RatioResponse struct {
	History []HistoryEntry `json:"history"`
	Success bool           `json:"success"`
}

var httpClient = &http.Client{
	Timeout: 5 * time.Second,
}

func FetchRatio() (float64, error) {
	req, err := http.NewRequest(http.MethodGet, apiURL, nil)
	if err != nil {
		return 0, fmt.Errorf("create request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := httpClient.Do(req)
	if err != nil {
		return 0, fmt.Errorf("do request: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return 0, fmt.Errorf("unexpected status: %d", resp.StatusCode)
	}

	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return 0, fmt.Errorf("read body: %w", err)
	}

	var data RatioResponse
	if err := json.Unmarshal(body, &data); err != nil {
		return 0, fmt.Errorf("unmarshal: %w", err)
	}

	if !data.Success || len(data.History) == 0 {
		return 0, fmt.Errorf("empty or unsuccessful response")
	}

	latest := data.History[len(data.History)-1]
	return latest.VaultBufferRatio, nil
}
