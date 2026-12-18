package relay_test

import (
	"context"
	"errors"
	"net/http/httptest"
	"testing"
	"time"

	"herdr-share/internal/proto"
	"herdr-share/internal/relay"
)

func TestRelayAdminSecretAndGuestKick(t *testing.T) {
	srv := relay.NewServer(relay.Options{
		AdminSecret: "top-secret",
		HostTTL:     5 * time.Second,
		GuestTTL:    5 * time.Second,
	})
	defer srv.Close()
	httpSrv := httptest.NewServer(srv.Handler())
	defer httpSrv.Close()

	ctx := context.Background()

	// Creating share without secret must fail.
	noAuth := proto.NewRelayClient(httpSrv.URL, "")
	if _, err := noAuth.CreateShare(ctx, proto.CreateShareRequest{Label: "op"}); err == nil {
		t.Fatalf("expected unauthorized error without relay admin secret")
	}

	// Creating share with correct secret succeeds.
	authed := proto.NewRelayClient(httpSrv.URL, "top-secret")
	sh, err := authed.CreateShare(ctx, proto.CreateShareRequest{Label: "操作", SpaceName: "操作", Mode: proto.ModeControl})
	if err != nil {
		t.Fatalf("CreateShare failed: %v", err)
	}

	// Wrong guest token fails.
	if _, err := noAuth.GuestJoin(ctx, proto.GuestJoinRequest{ShareID: sh.ShareID, Token: "wrong"}); err == nil {
		t.Fatalf("expected unauthorized with wrong guest token")
	}

	// Two guests join cleanly.
	g1, err := noAuth.GuestJoin(ctx, proto.GuestJoinRequest{ShareID: sh.ShareID, Token: sh.GuestToken, Name: "alice"})
	if err != nil {
		t.Fatal(err)
	}
	g2, err := noAuth.GuestJoin(ctx, proto.GuestJoinRequest{ShareID: sh.ShareID, Token: sh.GuestToken, Name: "bob"})
	if err != nil {
		t.Fatal(err)
	}

	st, err := authed.ShareStatus(ctx, sh.HostSecret, sh.ShareID)
	if err != nil || len(st.Guests) != 2 {
		t.Fatalf("expected 2 online guests, got %+v (err=%v)", st, err)
	}

	// Kick alice only: alice gets ErrGone, bob keeps receiving frames.
	if err := authed.RevokeShare(ctx, sh.HostSecret, proto.RevokeShareRequest{ShareID: sh.ShareID, GuestID: g1.GuestID}); err != nil {
		t.Fatal(err)
	}
	if _, err := noAuth.GuestPoll(ctx, g1.GuestSecret, sh.ShareID, g1.GuestID, 0, 1); !errors.Is(err, proto.ErrGone) {
		t.Fatalf("expected ErrGone for kicked guest, got %v", err)
	}

	// Push a frame to bob and confirm bob gets it immediately.
	if err := authed.HostPush(ctx, sh.HostSecret, proto.HostPushRequest{
		ShareID: sh.ShareID,
		Messages: []proto.HostOutboundBatch{{
			GuestID: g2.GuestID,
			Frames:  []proto.WireFrame{proto.ToWireFrame(proto.Frame{Channel: 2, Kind: proto.KindData, Payload: []byte("hi bob")})},
		}},
	}); err != nil {
		t.Fatal(err)
	}
	pollResp, err := noAuth.GuestPoll(ctx, g2.GuestSecret, sh.ShareID, g2.GuestID, 0, 2)
	if err != nil || len(pollResp.Batches) != 1 {
		t.Fatalf("expected 1 batch for bob, got %+v (err=%v)", pollResp, err)
	}
	f, err := pollResp.Batches[0].Frames[0].ToFrame()
	if err != nil || string(f.Payload) != "hi bob" {
		t.Fatalf("unexpected payload for bob: %q (err=%v)", string(f.Payload), err)
	}
}

func TestRelayBehindPathPrefixedReverseProxy(t *testing.T) {
	// Simulates reverse proxy forwarding unstripped path prefix like:
	// https://relay.example.com/proxy/team/workspace/v1/8097
	srv := relay.NewServer(relay.Options{MaxPollWaitSec: 1})
	defer srv.Close()
	httpSrv := httptest.NewServer(srv.Handler())
	defer httpSrv.Close()

	prefixedURL := httpSrv.URL + "/proxy/team/workspace/v1/8097"
	client := proto.NewRelayClient(prefixedURL, "")
	ctx := context.Background()

	if err := client.Health(ctx); err != nil {
		t.Fatalf("prefixed /health failed: %v", err)
	}
	sh, err := client.CreateShare(ctx, proto.CreateShareRequest{Label: "操作", SpaceName: "操作", Mode: proto.ModeControl})
	if err != nil {
		t.Fatalf("prefixed CreateShare failed: %v", err)
	}
	g, err := client.GuestJoin(ctx, proto.GuestJoinRequest{ShareID: sh.ShareID, Token: sh.GuestToken, Name: "peer"})
	if err != nil {
		t.Fatalf("prefixed GuestJoin failed: %v", err)
	}
	// Verify MaxPollWaitSec caps long-poll duration cleanly even when client asks for wait=20.
	start := time.Now()
	resp, err := client.GuestPoll(ctx, g.GuestSecret, sh.ShareID, g.GuestID, 0, 20)
	if err != nil {
		t.Fatalf("prefixed GuestPoll failed: %v", err)
	}
	if len(resp.Batches) != 0 || time.Since(start) > 3*time.Second {
		t.Fatalf("expected capped empty poll in ~1s, took %v, batches=%d", time.Since(start), len(resp.Batches))
	}
}
