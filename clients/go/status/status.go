// Package status is the Wraith client for indexer status endpoints.
package status

import (
	"context"
	"net/url"

	"github.com/Miracle656/wraith/clients/go/wraith"
)

// Client accesses the /status endpoint.
type Client struct {
	c *wraith.Client
}

// New returns a status client backed by a shared *wraith.Client.
func New(c *wraith.Client) *Client { return &Client{c: c} }

// Status reports the indexer's progress and lag.
type Status struct {
	OK                bool   `json:"ok"`
	LastIndexedLedger int64  `json:"lastIndexedLedger"`
	LatestLedger      int64  `json:"latestLedger"`
	LagLedgers        int64  `json:"lagLedgers"`
	StartedAt         string `json:"startedAt"`
	UptimeSeconds     int64  `json:"uptimeSeconds"`
	TotalIndexed      int64  `json:"totalIndexed"`
}

// GetParams holds optional filters for the status endpoint.
type GetParams struct {
	Network string
}

func (p *GetParams) query() url.Values {
	q := url.Values{}
	if p == nil {
		return q
	}
	wraith.AddString(q, "network", p.Network)
	return q
}

// Get returns the current indexer status (GET /status).
// Pass nil params to use the client's default network.
func (s *Client) Get(ctx context.Context, params *GetParams) (*Status, error) {
	var st Status
	if err := s.c.Get(ctx, "/status", params.query(), &st); err != nil {
		return nil, err
	}
	return &st, nil
}
