package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"
)

const (
	workerChecksPath    = "/internal/worker/checks"
	maxDefinitionsBytes = 1 << 20
	serverTimeout       = 5 * time.Second
)

type checkDefinition struct {
	ID                string           `json:"id"`
	Type              string           `json:"type"`
	Target            string           `json:"target"`
	AlternateTargets  []string         `json:"alternate_targets"`
	IntervalSeconds   int              `json:"interval_seconds"`
	TimeoutSeconds    int              `json:"timeout_seconds"`
	ExpectedStatuses  []int            `json:"expected_statuses"`
	ExpectedText      *string          `json:"expected_text"`
	ExpectedJSON      *jsonExpectation `json:"expected_json"`
	ExpectedJSONArray bool             `json:"expected_json_array"`
	SSHHostKey        string           `json:"ssh_host_key"`
	SSHUser           string           `json:"ssh_user"`
	LastRunAt         time.Time        `json:"last_run_at"`
}

type jsonExpectation struct {
	Path  []string `json:"path"`
	Value string   `json:"value"`
}

type canaryVerdict struct {
	CheckID string    `json:"check_id"`
	Status  string    `json:"status"`
	Summary string    `json:"summary"`
	RanAt   time.Time `json:"ran_at"`
}

type result struct {
	Status     string         `json:"status"`
	Summary    string         `json:"summary"`
	Evidence   map[string]any `json:"evidence"`
	DurationMS int64          `json:"duration_ms"`
	RanAt      time.Time      `json:"ran_at"`
	Canary     *canaryVerdict `json:"canary,omitempty"`
}

type checksAPI struct {
	baseURL string
	token   string
	client  *http.Client
}

func refuseRedirect(*http.Request, []*http.Request) error {
	return http.ErrUseLastResponse
}

func newChecksAPI(baseURL, token string) (*checksAPI, error) {
	base, err := url.Parse(baseURL)
	if err != nil || (base.Scheme != "http" && base.Scheme != "https") || base.Hostname() == "" || base.User != nil || base.ForceQuery || base.RawQuery != "" || base.Fragment != "" {
		return nil, errors.New("POCKET_SERVER_BASE_URL must be an HTTP(S) base URL without credentials, query, or fragment")
	}
	if token == "" {
		return nil, errors.New("POCKET_WORKER_TOKEN is required")
	}
	return &checksAPI{
		baseURL: strings.TrimRight(base.String(), "/"),
		token:   token,
		client: &http.Client{
			Transport:     &http.Transport{},
			Timeout:       serverTimeout,
			CheckRedirect: refuseRedirect,
		},
	}, nil
}

func (api *checksAPI) request(ctx context.Context, method, path string, body []byte) (*http.Response, error) {
	var req *http.Request
	var err error
	if body == nil {
		req, err = http.NewRequestWithContext(ctx, method, api.baseURL+path, nil)
	} else {
		req, err = http.NewRequestWithContext(ctx, method, api.baseURL+path, bytes.NewReader(body))
	}
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+api.token)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	return api.client.Do(req)
}

func (api *checksAPI) definitions(ctx context.Context) ([]checkDefinition, error) {
	resp, err := api.request(ctx, http.MethodGet, workerChecksPath, nil)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("server returned HTTP %d", resp.StatusCode)
	}
	body, err := readBounded(resp.Body, maxDefinitionsBytes)
	if err != nil {
		return nil, err
	}
	var checks []checkDefinition
	if err := json.Unmarshal(body, &checks); err != nil {
		return nil, fmt.Errorf("decoding checks: %w", err)
	}
	return checks, nil
}

func (api *checksAPI) submit(ctx context.Context, id string, outcome result) error {
	body, err := json.Marshal(outcome)
	if err != nil {
		return err
	}
	resp, err := api.request(ctx, http.MethodPost, workerChecksPath+"/"+url.PathEscape(id)+"/results", body)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated && resp.StatusCode != http.StatusNoContent {
		return fmt.Errorf("server returned HTTP %d", resp.StatusCode)
	}
	return nil
}

func main() {
	api, err := newChecksAPI(os.Getenv("POCKET_SERVER_BASE_URL"), os.Getenv("POCKET_WORKER_TOKEN"))
	if err != nil {
		log.Fatal(err)
	}
	defer api.client.CloseIdleConnections()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	p := newProber(nil)
	p.collectorKeyFile = os.Getenv("POCKET_COLLECTOR_KEY_FILE")
	runScheduler(ctx, api, p, 5*time.Second)
}
