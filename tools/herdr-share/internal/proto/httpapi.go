package proto

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"
)

const Version = "0.3.3"

// ShareMode controls what guests are allowed to send to shared terminals.
const (
	ModeView    = "view"    // Read-only: all keyboard DATA frames dropped, attach uses observe=true
	ModeControl = "control" // Interactive: keyboard DATA forwarded with Ctrl+C/D/Z Escape Guard
	ModeFull    = "full"    // Interactive without Ctrl+C/D/Z stripping (still blocks run/kill/exec/file/doc.set)
)

// ErrGone is returned by relay when a share was revoked or a guest was kicked/expired.
var ErrGone = errors.New("share ended or guest disconnected")

// --- Pure HTTP GET/POST Relay Wire Types ---

type CreateShareRequest struct {
	Label     string `json:"label"`
	SpaceName string `json:"space_name"`
	Mode      string `json:"mode"`
	Machine   string `json:"machine,omitempty"`
}

type CreateShareResponse struct {
	ShareID    string `json:"share_id"`
	HostSecret string `json:"host_secret"`
	GuestToken string `json:"guest_token"`
}

type RevokeShareRequest struct {
	ShareID string `json:"share_id"`
	GuestID string `json:"guest_id,omitempty"` // empty => revoke entire share
}

type GuestSummary struct {
	GuestID     string `json:"guest_id"`
	Name        string `json:"name"`
	ConnectedAt int64  `json:"connected_at"`
	LastSeen    int64  `json:"last_seen"`
}

type ShareStatusResponse struct {
	ShareID   string         `json:"share_id"`
	Label     string         `json:"label"`
	SpaceName string         `json:"space_name"`
	Mode      string         `json:"mode"`
	Active    bool           `json:"active"`
	Guests    []GuestSummary `json:"guests"`
}

type HostOutboundBatch struct {
	GuestID string      `json:"guest_id"`
	Frames  []WireFrame `json:"frames"`
}

type HostPushRequest struct {
	ShareID  string              `json:"share_id"`
	Messages []HostOutboundBatch `json:"messages"`
}

type HostInboundEvent struct {
	Seq     uint64      `json:"seq"`
	Type    string      `json:"type"` // "guest_join", "guest_leave", "guest_frames"
	GuestID string      `json:"guest_id"`
	Name    string      `json:"name,omitempty"`
	Frames  []WireFrame `json:"frames,omitempty"`
}

type HostPollResponse struct {
	Seq    uint64             `json:"seq"`
	Events []HostInboundEvent `json:"events"`
}

type GuestJoinRequest struct {
	ShareID string `json:"share_id"`
	Token   string `json:"token"`
	Name    string `json:"name,omitempty"`
}

type GuestJoinResponse struct {
	GuestID     string `json:"guest_id"`
	GuestSecret string `json:"guest_secret"`
	Label       string `json:"label"`
	SpaceName   string `json:"space_name"`
	Mode        string `json:"mode"`
}

type GuestLeaveRequest struct {
	ShareID string `json:"share_id"`
	GuestID string `json:"guest_id"`
}

type GuestPushRequest struct {
	ShareID string      `json:"share_id"`
	GuestID string      `json:"guest_id"`
	Frames  []WireFrame `json:"frames"`
}

type GuestOutboundBatch struct {
	Seq    uint64      `json:"seq"`
	Frames []WireFrame `json:"frames"`
}

type GuestPollResponse struct {
	Seq     uint64               `json:"seq"`
	Batches []GuestOutboundBatch `json:"batches"`
}

// --- Pure HTTP GET/POST Client ---

type RelayClient struct {
	BaseURL     string
	AdminSecret string
	HTTP        *http.Client
	PollHTTP    *http.Client
}

func NewRelayClient(baseURL, adminSecret string) *RelayClient {
	baseURL = strings.TrimRight(strings.TrimSpace(baseURL), "/")
	transport := &http.Transport{
		MaxIdleConns:        16,
		MaxIdleConnsPerHost: 16,
		IdleConnTimeout:     60 * time.Second,
	}
	if os.Getenv("HERDR_INSECURE_TLS") == "1" {
		transport.TLSClientConfig = &tls.Config{InsecureSkipVerify: true}
	}
	return &RelayClient{
		BaseURL:     baseURL,
		AdminSecret: adminSecret,
		HTTP: &http.Client{
			Transport: transport,
			Timeout:   15 * time.Second,
		},
		PollHTTP: &http.Client{
			Transport: transport,
			Timeout:   40 * time.Second,
		},
	}
}

func (c *RelayClient) doJSON(ctx context.Context, client *http.Client, method, path string, headers map[string]string, body any, out any) error {
	var bodyReader io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return err
		}
		bodyReader = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.BaseURL+path, bodyReader)
	if err != nil {
		return err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if c.AdminSecret != "" {
		req.Header.Set("X-Relay-Secret", c.AdminSecret)
	}
	for k, v := range headers {
		if v != "" {
			req.Header.Set(k, v)
		}
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	respBytes, err := io.ReadAll(io.LimitReader(resp.Body, 16*1024*1024))
	if err != nil {
		return err
	}
	if resp.StatusCode == http.StatusGone {
		return fmt.Errorf("%w: %s", ErrGone, strings.TrimSpace(string(respBytes)))
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("relay %s %s -> HTTP %d: %s", method, path, resp.StatusCode, strings.TrimSpace(string(respBytes)))
	}
	if out != nil && len(respBytes) > 0 {
		if err := json.Unmarshal(respBytes, out); err != nil {
			return fmt.Errorf("decode %s: %w", path, err)
		}
	}
	return nil
}

func (c *RelayClient) Health(ctx context.Context) error {
	return c.doJSON(ctx, c.HTTP, http.MethodGet, "/health", nil, nil, nil)
}

func (c *RelayClient) CreateShare(ctx context.Context, req CreateShareRequest) (CreateShareResponse, error) {
	var resp CreateShareResponse
	err := c.doJSON(ctx, c.HTTP, http.MethodPost, "/api/shares/create", nil, req, &resp)
	return resp, err
}

func (c *RelayClient) RevokeShare(ctx context.Context, hostSecret string, req RevokeShareRequest) error {
	return c.doJSON(ctx, c.HTTP, http.MethodPost, "/api/shares/revoke", map[string]string{
		"X-Host-Secret": hostSecret,
	}, req, nil)
}

func (c *RelayClient) ShareStatus(ctx context.Context, hostSecret, shareID string) (ShareStatusResponse, error) {
	var resp ShareStatusResponse
	q := url.Values{"share_id": {shareID}}
	err := c.doJSON(ctx, c.HTTP, http.MethodGet, "/api/shares/status?"+q.Encode(), map[string]string{
		"X-Host-Secret": hostSecret,
	}, nil, &resp)
	return resp, err
}

func (c *RelayClient) HostPush(ctx context.Context, hostSecret string, req HostPushRequest) error {
	return c.doJSON(ctx, c.HTTP, http.MethodPost, "/api/host/push", map[string]string{
		"X-Host-Secret": hostSecret,
	}, req, nil)
}

func (c *RelayClient) HostPoll(ctx context.Context, hostSecret, shareID string, after uint64, waitSec int) (HostPollResponse, error) {
	var resp HostPollResponse
	q := url.Values{
		"share_id": {shareID},
		"after":    {fmt.Sprintf("%d", after)},
		"wait":     {fmt.Sprintf("%d", waitSec)},
	}
	err := c.doJSON(ctx, c.PollHTTP, http.MethodGet, "/api/host/poll?"+q.Encode(), map[string]string{
		"X-Host-Secret": hostSecret,
	}, nil, &resp)
	return resp, err
}

func (c *RelayClient) GuestJoin(ctx context.Context, req GuestJoinRequest) (GuestJoinResponse, error) {
	var resp GuestJoinResponse
	err := c.doJSON(ctx, c.HTTP, http.MethodPost, "/api/guest/join", nil, req, &resp)
	return resp, err
}

func (c *RelayClient) GuestLeave(ctx context.Context, guestSecret string, req GuestLeaveRequest) error {
	return c.doJSON(ctx, c.HTTP, http.MethodPost, "/api/guest/leave", map[string]string{
		"X-Guest-Secret": guestSecret,
	}, req, nil)
}

func (c *RelayClient) GuestPush(ctx context.Context, guestSecret string, req GuestPushRequest) error {
	return c.doJSON(ctx, c.HTTP, http.MethodPost, "/api/guest/push", map[string]string{
		"X-Guest-Secret": guestSecret,
	}, req, nil)
}

func (c *RelayClient) GuestPoll(ctx context.Context, guestSecret, shareID, guestID string, after uint64, waitSec int) (GuestPollResponse, error) {
	var resp GuestPollResponse
	q := url.Values{
		"share_id": {shareID},
		"guest_id": {guestID},
		"after":    {fmt.Sprintf("%d", after)},
		"wait":     {fmt.Sprintf("%d", waitSec)},
	}
	err := c.doJSON(ctx, c.PollHTTP, http.MethodGet, "/api/guest/poll?"+q.Encode(), map[string]string{
		"X-Guest-Secret": guestSecret,
	}, nil, &resp)
	return resp, err
}
