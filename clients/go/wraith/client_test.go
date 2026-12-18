package wraith_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/Miracle656/wraith/clients/go/wraith"
)

func TestGetDecodesJSON(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/thing" {
			t.Errorf("path = %q, want /thing", r.URL.Path)
		}
		if got := r.URL.Query().Get("a"); got != "1" {
			t.Errorf("query a = %q, want 1", got)
		}
		if r.Header.Get("X-Api-Key") != "secret" {
			t.Errorf("missing custom header")
		}
		w.Header().Set("content-type", "application/json")
		_, _ = w.Write([]byte(`{"name":"ok"}`))
	}))
	defer srv.Close()

	c := wraith.New(srv.URL, wraith.WithHeader("X-Api-Key", "secret"))
	var out struct {
		Name string `json:"name"`
	}
	q := url.Values{}
	q.Set("a", "1")
	if err := c.Get(context.Background(), "/thing", q, &out); err != nil {
		t.Fatalf("Get: %v", err)
	}
	if out.Name != "ok" {
		t.Errorf("name = %q, want ok", out.Name)
	}
}

func TestGetReturnsAPIError(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "application/json")
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(`{"error":"boom"}`))
	}))
	defer srv.Close()

	c := wraith.New(srv.URL)
	err := c.Get(context.Background(), "/x", nil, nil)
	if err == nil {
		t.Fatal("expected error, got nil")
	}
	apiErr, ok := err.(*wraith.APIError)
	if !ok {
		t.Fatalf("error type = %T, want *wraith.APIError", err)
	}
	if apiErr.StatusCode != 500 {
		t.Errorf("status = %d, want 500", apiErr.StatusCode)
	}
	if apiErr.Message != "boom" {
		t.Errorf("message = %q, want boom", apiErr.Message)
	}
	if apiErr.Code != "" {
		t.Errorf("code = %q, want empty", apiErr.Code)
	}
	if apiErr.RetryAfter != 0 {
		t.Errorf("retryAfter = %v, want 0", apiErr.RetryAfter)
	}
}

func TestAPIErrorWithCode(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "application/json")
		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte(`{"error":"invalid network","code":"invalid_network"}`))
	}))
	defer srv.Close()

	c := wraith.New(srv.URL)
	err := c.Get(context.Background(), "/test", nil, nil)
	if err == nil {
		t.Fatal("expected error, got nil")
	}
	apiErr, ok := err.(*wraith.APIError)
	if !ok {
		t.Fatalf("error type = %T, want *wraith.APIError", err)
	}
	if apiErr.StatusCode != 400 {
		t.Errorf("status = %d, want 400", apiErr.StatusCode)
	}
	if apiErr.Message != "invalid network" {
		t.Errorf("message = %q, want invalid network", apiErr.Message)
	}
	if apiErr.Code != "invalid_network" {
		t.Errorf("code = %q, want invalid_network", apiErr.Code)
	}
	if apiErr.RetryAfter != 0 {
		t.Errorf("retryAfter = %v, want 0", apiErr.RetryAfter)
	}
	if !strings.Contains(apiErr.Error(), "invalid_network") {
		t.Errorf("Error() %q does not contain code", apiErr.Error())
	}
}

func TestAPIErrorWithoutCode(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "application/json")
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(`{"error":"resource missing"}`))
	}))
	defer srv.Close()

	c := wraith.New(srv.URL)
	err := c.Get(context.Background(), "/test", nil, nil)
	if err == nil {
		t.Fatal("expected error, got nil")
	}
	apiErr, ok := err.(*wraith.APIError)
	if !ok {
		t.Fatalf("error type = %T, want *wraith.APIError", err)
	}
	if apiErr.StatusCode != 404 {
		t.Errorf("status = %d, want 404", apiErr.StatusCode)
	}
	if apiErr.Message != "resource missing" {
		t.Errorf("message = %q, want resource missing", apiErr.Message)
	}
	if apiErr.Code != "" {
		t.Errorf("code = %q, want empty string", apiErr.Code)
	}
}

func TestAPIError429WithRetryAfter(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "application/json")
		w.Header().Set("Retry-After", "120")
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = w.Write([]byte(`{"error":"rate limited","code":"veil_rate_limited"}`))
	}))
	defer srv.Close()

	c := wraith.New(srv.URL)
	err := c.Get(context.Background(), "/limited", nil, nil)
	if err == nil {
		t.Fatal("expected error, got nil")
	}
	apiErr, ok := err.(*wraith.APIError)
	if !ok {
		t.Fatalf("error type = %T, want *wraith.APIError", err)
	}
	if apiErr.StatusCode != 429 {
		t.Errorf("status = %d, want 429", apiErr.StatusCode)
	}
	if apiErr.Code != "veil_rate_limited" {
		t.Errorf("code = %q, want veil_rate_limited", apiErr.Code)
	}
	if apiErr.Message != "rate limited" {
		t.Errorf("message = %q, want rate limited", apiErr.Message)
	}
	if apiErr.RetryAfter != 120*time.Second {
		t.Errorf("retryAfter = %v, want 120s", apiErr.RetryAfter)
	}
}

func TestAPIErrorHTMLProxy(t *testing.T) {
	html := "<html><body>502 Bad Gateway</body></html>"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "text/html")
		w.WriteHeader(http.StatusBadGateway)
		_, _ = w.Write([]byte(html))
	}))
	defer srv.Close()

	c := wraith.New(srv.URL)
	err := c.Get(context.Background(), "/proxy-fail", nil, nil)
	if err == nil {
		t.Fatal("expected error, got nil")
	}
	apiErr, ok := err.(*wraith.APIError)
	if !ok {
		t.Fatalf("error type = %T, want *wraith.APIError", err)
	}
	if apiErr.StatusCode != 502 {
		t.Errorf("status = %d, want 502", apiErr.StatusCode)
	}
	if apiErr.Message != html {
		t.Errorf("message = %q, want %q", apiErr.Message, html)
	}
	if apiErr.Code != "" {
		t.Errorf("code = %q, want empty", apiErr.Code)
	}
	if apiErr.RetryAfter != 0 {
		t.Errorf("retryAfter = %v, want 0", apiErr.RetryAfter)
	}
}

func TestAPIErrorJSONArrayBody(t *testing.T) {
	jsonArr := `["error one", "error two"]`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "application/json")
		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte(jsonArr))
	}))
	defer srv.Close()

	c := wraith.New(srv.URL)
	err := c.Get(context.Background(), "/array-err", nil, nil)
	if err == nil {
		t.Fatal("expected error, got nil")
	}
	apiErr, ok := err.(*wraith.APIError)
	if !ok {
		t.Fatalf("error type = %T, want *wraith.APIError", err)
	}
	if apiErr.StatusCode != 400 {
		t.Errorf("status = %d, want 400", apiErr.StatusCode)
	}
	if apiErr.Message != jsonArr {
		t.Errorf("message = %q, want %q", apiErr.Message, jsonArr)
	}
	if apiErr.Code != "" {
		t.Errorf("code = %q, want empty", apiErr.Code)
	}
	if apiErr.RetryAfter != 0 {
		t.Errorf("retryAfter = %v, want 0", apiErr.RetryAfter)
	}
}

func TestBaseURLTrailingSlashTrimmed(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Assert inside the handler so there is no cross-goroutine shared state
		// for the race detector to flag.
		if r.URL.Path != "/status" {
			t.Errorf("path = %q, want /status (no double slash)", r.URL.Path)
		}
		w.Header().Set("content-type", "application/json")
		_, _ = w.Write([]byte(`{}`))
	}))
	defer srv.Close()

	c := wraith.New(srv.URL+"/", wraith.WithHTTPClient(&http.Client{}))
	if err := c.Get(context.Background(), "/status", nil, nil); err != nil {
		t.Fatalf("Get: %v", err)
	}
}
