package internal_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"herdr-share/internal/config"
	"herdr-share/internal/host"
	"herdr-share/internal/mux"
	"herdr-share/internal/proto"
	"herdr-share/internal/relay"
)

// TestMain lets this test binary double as a fake `hc` executable when FAKE_HC_ROLE is set.
func TestMain(m *testing.M) {
	if role := os.Getenv("FAKE_HC_ROLE"); role != "" {
		runFakeHC(role)
		os.Exit(0)
	}
	os.Exit(m.Run())
}

// runFakeHC implements a minimal framed `hc connect` server for deterministic E2E testing.
func runFakeHC(role string) {
	if len(os.Args) > 1 && os.Args[1] == "--version" {
		fmt.Println("hc 0.1.22")
		return
	}
	if len(os.Args) < 2 || os.Args[1] != "connect" {
		os.Exit(0)
	}

	logFile := os.Getenv("FAKE_HC_LOG")
	logLine := func(s string) {
		if logFile == "" {
			return
		}
		f, err := os.OpenFile(logFile, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
		if err == nil {
			_, _ = f.WriteString(s + "\n")
			_ = f.Close()
		}
	}

	reader := bufio.NewReader(os.Stdin)
	helloLine, err := reader.ReadBytes('\n')
	if err != nil {
		return
	}
	var helloReq proto.RPCRequest
	_ = json.Unmarshal(helloLine, &helloReq)
	helloResp, _ := proto.MarshalRPCResult(helloReq.ID, map[string]any{
		"generation": 1,
		"version":    "0.1.22",
		"core":       map[string]any{"id": "fake-" + role, "name": role},
		"methods":    proto.UsesMethods,
		"features":   []string{"automatic_input"},
	})
	_, _ = os.Stdout.Write(append(helloResp, '\n'))

	var writeMu sync.Mutex
	sendFrame := func(ch uint32, kind uint8, payload []byte) {
		writeMu.Lock()
		defer writeMu.Unlock()
		_ = proto.WriteFrame(os.Stdout, proto.Frame{Channel: ch, Kind: kind, Payload: payload})
	}

	var nextCh uint32 = 1
	attachedTerms := map[uint32]string{}

	for {
		f, err := proto.ReadFrame(reader)
		if err != nil {
			return
		}
		if f.Channel != 0 {
			term := attachedTerms[f.Channel]
			switch f.Kind {
			case proto.KindData:
				logLine(fmt.Sprintf("DATA:%s:%s", term, string(f.Payload)))
				// Echo back with prefix so guest verifies round-trip PTY I/O.
				sendFrame(f.Channel, proto.KindData, append([]byte("ECHO:"), f.Payload...))
			case proto.KindResize:
				logLine(fmt.Sprintf("RESIZE:%s", term))
			case proto.KindFocus:
				logLine(fmt.Sprintf("FOCUS:%s", term))
			case proto.KindAutomaticInput:
				logLine(fmt.Sprintf("AUTO_INPUT:%s", term))
			case proto.KindFacts:
				logLine(fmt.Sprintf("FACTS:%s", term))
			}
			continue
		}

		var req proto.RPCRequest
		if err := json.Unmarshal(f.Payload, &req); err != nil {
			continue
		}
		var params map[string]any
		_ = json.Unmarshal(req.Params, &params)

		reply := func(v any) {
			raw, _ := proto.MarshalRPCResult(req.ID, v)
			sendFrame(0, proto.KindData, raw)
		}
		replyErr := func(kind, msg string) {
			raw, _ := proto.MarshalRPCError(req.ID, proto.NewRPCError(-32000, kind, msg))
			sendFrame(0, proto.KindData, raw)
		}

		switch req.Method {
		case "machine.list":
			if role == "host" {
				reply(map[string]any{
					"machines": []any{
						map[string]any{"name": "dev-box", "id": "m-cpu", "host": "dev-box", "state": "connected", "since_ms": 1000},
					},
				})
			} else {
				reply(map[string]any{"machines": []any{}})
			}

		case "doc.get":
			on, _ := params["on"].(string)
			if role == "host" && on == "dev-box" {
				reply(map[string]any{
					"version": 7,
					"value": map[string]any{
						"spaces": []any{
							map[string]any{
								"id":     "sp-secret",
								"name":   "主控",
								"folder": "/srv/work/main-repo",
								"tabs": []any{
									map[string]any{
										"id":   "tab-sec",
										"name": "secret",
										"root": map[string]any{
											"id": "p-sec", "type": "block",
											"content": map[string]any{"terminal": "t99"},
										},
									},
								},
							},
							map[string]any{
								"id":     "sp-op",
								"name":   "操作",
								"folder": "/srv/work/demo-app",
								"tabs": []any{
									map[string]any{
										"id":   "tab-op",
										"name": "demo-app",
										"root": map[string]any{
											"id": "row-op", "type": "row",
											"children": []any{
												map[string]any{"id": "p1", "type": "block", "content": map[string]any{"terminal": "t1"}},
												map[string]any{"id": "p2", "type": "block", "content": map[string]any{"terminal": "t2"}},
											},
										},
									},
								},
							},
						},
					},
				})
			} else {
				reply(map[string]any{"version": 1, "value": map[string]any{"spaces": []any{}}})
			}

		case "events.subscribe":
			nextCh++
			ch := nextCh
			if role == "host" {
				reply(map[string]any{
					"channel": ch,
					"seq":     10,
					"terminals": []any{
						map[string]any{"address": "dev-box/t1", "state": "live", "title": "π - worker-1 - demo-app", "cols": 100, "rows": 30, "turn": 5, "cwd": "/srv/work/demo-app", "labels": map[string]any{}, "status": map[string]any{"app": "pi", "msg": "worker-1", "state": "done"}},
						map[string]any{"address": "dev-box/t2", "state": "live", "title": "π - worker-2 - demo-app", "cols": 100, "rows": 30, "turn": 9, "cwd": "/srv/work/demo-app", "labels": map[string]any{}, "status": map[string]any{"app": "pi", "msg": "worker-2", "state": "working"}},
						map[string]any{"address": "dev-box/t99", "state": "live", "title": "SECRET-MAIN", "cols": 100, "rows": 30, "labels": map[string]any{}, "status": map[string]any{"state": "idle"}},
						map[string]any{"address": "t50", "state": "live", "title": "LOCAL-HOST-TERM", "labels": map[string]any{}},
					},
				})
			} else {
				reply(map[string]any{
					"channel": ch,
					"seq":     500, // deliberately higher seq to test mux monotonic seq renumbering
					"terminals": []any{
						map[string]any{"address": "t1", "state": "live", "title": "guest-local-shell", "labels": map[string]any{}},
					},
				})
			}

		case "terminal.list":
			if role == "host" {
				reply(map[string]any{
					"terminals": []any{
						map[string]any{"address": "dev-box/t1", "state": "live", "title": "Pi-1"},
						map[string]any{"address": "dev-box/t2", "state": "live", "title": "Pi-2"},
						map[string]any{"address": "dev-box/t99", "state": "live", "title": "SECRET-MAIN"},
					},
				})
			} else {
				reply(map[string]any{
					"terminals": []any{
						map[string]any{"address": "t1", "state": "live", "title": "guest-local-shell"},
					},
				})
			}

		case "terminal.attach":
			nextCh++
			ch := nextCh
			term, _ := params["terminal"].(string)
			observe, _ := params["observe"].(bool)
			attachedTerms[ch] = term
			logLine(fmt.Sprintf("ATTACH:%s:observe=%v", term, observe))
			reply(map[string]any{
				"channel":         ch,
				"automatic_input": true,
				"terminal":        map[string]any{"address": term, "state": "live", "title": "Pi-1"},
			})
			sendFrame(ch, proto.KindData, []byte("WELCOME:"+term))

		case "terminal.label":
			logLine("LABEL_MUTATED")
			reply(map[string]any{"address": params["terminal"], "state": "live"})

		case "terminal.get":
			term, _ := params["terminal"].(string)
			switch term {
			case "dev-box/t1":
				reply(map[string]any{
					"address": "dev-box/t1", "state": "live", "title": "π - worker-1 - demo-app",
					"turn": 5, "cwd": "/srv/work/demo-app",
					"foreground": map[string]any{"name": "pi", "cwd": "/srv/work/demo-app"},
					"status":     map[string]any{"app": "pi", "msg": "worker-1", "state": "done"},
				})
			case "dev-box/t2":
				reply(map[string]any{
					"address": "dev-box/t2", "state": "live", "title": "π - worker-2 - demo-app",
					"turn": 9, "cwd": "/srv/work/demo-app",
					"foreground": map[string]any{"name": "pi", "cwd": "/srv/work/demo-app"},
					"status":     map[string]any{"app": "pi", "msg": "worker-2", "state": "working"},
				})
			default:
				replyErr("not_found", "unknown terminal")
			}

		case "terminal.read":
			term, _ := params["terminal"].(string)
			logLine("READ:" + term)
			reply(map[string]any{
				"text":     "LIVE SCREEN FOR " + term + "\n> ready",
				"complete": true,
				"how":      "screen",
			})

		case "terminal.send":
			term, _ := params["terminal"].(string)
			text, _ := params["text"].(string)
			logLine(fmt.Sprintf("SEND:%s:%s", term, text))
			reply(map[string]any{"turn": 6, "status": "working", "started": true})

		case "machine.exec":
			// Only host's internal Pi JSONL reader invokes machine.exec (guests are blocked by host).
			if os.Getenv("FAKE_HC_ALLOW_PI_EXEC") == "1" {
				piPayload := `{"found":true,"path":"/home/dev/.pi/agent/sessions/--srv-work-demo-app--/s1.jsonl","session_name":"worker-1","messages":[{"id":"m1","role":"user","text":"检查一下构建脚本"},{"id":"m2","role":"assistant","model":"claude-sonnet-4","thinking":"先看 build-bundle.ps1","tool_calls":[{"id":"tc1","name":"read","args":"{\"path\":\"scripts/build-bundle.ps1\"}"}],"text":"构建脚本正常，已包含 **版本号** 校验。","duration_ms":1400}]}`
				reply(map[string]any{
					"code":   0,
					"stdout": base64.StdEncoding.EncodeToString([]byte(piPayload)),
					"stderr": "",
				})
			} else {
				logLine("DANGEROUS:" + req.Method)
				replyErr("unexpected", "should never reach upstream host hc")
			}

		case "terminal.kill", "terminal.run", "file.read":
			logLine("DANGEROUS:" + req.Method)
			replyErr("unexpected", "should never reach upstream host hc")

		default:
			reply(map[string]any{})
		}
	}
}

func TestEndToEndScopedShareOverPureHTTPGetPost(t *testing.T) {
	testExe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	// 1. Start Relay wrapped with a strict HTTP-only proxy that rejects WebSocket upgrades
	// to verify automatic transparent fallback to pure HTTP GET/POST!
	srv := relay.NewServer(relay.Options{})
	defer srv.Close()

	strictHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodPost {
			t.Errorf("FORBIDDEN HTTP METHOD %s on %s (only GET/POST allowed)", r.Method, r.URL.Path)
			http.Error(w, "only GET/POST allowed", http.StatusMethodNotAllowed)
			return
		}
		if strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
			// Simulate strict corporate gateway stripping/blocking WebSocket -> client must auto-fallback!
			http.Error(w, "websocket blocked by gateway", http.StatusBadRequest)
			return
		}
		srv.Handler().ServeHTTP(w, r)
	})
	httpSrv := httptest.NewServer(strictHandler)
	defer httpSrv.Close()

	tmpDir := t.TempDir()
	hostLog := filepath.Join(tmpDir, "host-hc.log")

	// 2. Start Scoped Host sharing ONLY dev-box -> "操作" in control mode (with Escape Guard).
	t.Setenv("FAKE_HC_ROLE", "host")
	t.Setenv("FAKE_HC_LOG", hostLog)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	h, info, err := host.Start(ctx, host.Options{
		HCBin:      testExe,
		RelayURL:   httpSrv.URL,
		Machine:    "dev-box",
		SpaceQuery: "操作",
		Mode:       proto.ModeControl,
	})
	if err != nil {
		t.Fatalf("host.Start failed: %v", err)
	}
	if info.SpaceName != "操作" {
		t.Fatalf("expected space name 操作, got %q", info.SpaceName)
	}

	hostDone := make(chan error, 1)
	go func() {
		hostDone <- h.Run(ctx)
	}()

	// Verify invite round-trip encode/decode.
	invStr, err := config.EncodeInvite(config.Invite{
		Relay:   httpSrv.URL,
		ShareID: info.ShareID,
		Token:   info.GuestToken,
		Label:   info.SpaceName,
		Mode:    info.Mode,
	})
	if err != nil {
		t.Fatal(err)
	}
	decodedInv, err := config.DecodeInvite(invStr)
	if err != nil || decodedInv.ShareID != info.ShareID || decodedInv.Token != info.GuestToken {
		t.Fatalf("invite round-trip failed: %+v, err=%v", decodedInv, err)
	}

	// 3. Write colleague's joins.json and start transparent mux (connected to colleague's local fake hc).
	joinsPath := filepath.Join(tmpDir, "joins.json")
	if err := os.WriteFile(joinsPath, mustJSON(t, config.JoinsFile{
		Joins: []config.JoinEntry{{
			Alias:    "share-操作",
			RelayURL: httpSrv.URL,
			ShareID:  info.ShareID,
			Token:    info.GuestToken,
			Label:    "操作",
			Mode:     proto.ModeControl,
			Name:     "colleague-a",
			AddedAt:  time.Now().UnixMilli(),
		}},
	}), 0o600); err != nil {
		t.Fatal(err)
	}

	// Switch fake role to "guest" for mux's local hc spawn (host already spawned its hc child).
	t.Setenv("FAKE_HC_ROLE", "guest")
	t.Setenv("FAKE_HC_LOG", "")

	appToMuxR, appToMuxW := io.Pipe()
	muxToAppR, muxToAppW := io.Pipe()

	muxDone := make(chan error, 1)
	go func() {
		muxDone <- mux.Run(ctx, testExe, joinsPath, appToMuxR, muxToAppW)
	}()

	// 4. Act as official herdr-app talking framed JSON-RPC over appToMuxW / muxToAppR!
	reader := bufio.NewReader(muxToAppR)
	_, err = appToMuxW.Write([]byte("{\"jsonrpc\":\"2.0\",\"id\":0,\"method\":\"hello\",\"params\":{\"framed\":true}}\n"))
	if err != nil {
		t.Fatal(err)
	}
	helloLine, err := reader.ReadBytes('\n')
	if err != nil {
		t.Fatalf("read mux hello: %v", err)
	}
	if !strings.Contains(string(helloLine), `"generation":1`) {
		t.Fatalf("unexpected mux hello: %s", helloLine)
	}

	// Background frame demuxer simulating herdr-app's hc-reader.
	var rpcMu sync.Mutex
	rpcWaiters := map[uint64]chan proto.RPCResponse{}
	streamChans := map[uint32]chan proto.Frame{}
	earlyFrames := map[uint32][]proto.Frame{}

	go func() {
		for {
			f, err := proto.ReadFrame(reader)
			if err != nil {
				return
			}
			if f.Channel == 0 {
				var resp proto.RPCResponse
				if json.Unmarshal(f.Payload, &resp) == nil {
					var id uint64
					_ = json.Unmarshal(resp.ID, &id)
					rpcMu.Lock()
					ch := rpcWaiters[id]
					delete(rpcWaiters, id)
					rpcMu.Unlock()
					if ch != nil {
						ch <- resp
					}
				}
				continue
			}
			rpcMu.Lock()
			ch := streamChans[f.Channel]
			if ch == nil {
				earlyFrames[f.Channel] = append(earlyFrames[f.Channel], f)
			}
			rpcMu.Unlock()
			if ch != nil {
				ch <- f
			}
		}
	}()

	var nextID uint64 = 1
	callRPC := func(method string, params any) proto.RPCResponse {
		t.Helper()
		id := nextID
		nextID++
		ch := make(chan proto.RPCResponse, 1)
		rpcMu.Lock()
		rpcWaiters[id] = ch
		rpcMu.Unlock()

		raw, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": id, "method": method, "params": params})
		if err := proto.WriteFrame(appToMuxW, proto.Frame{Channel: 0, Kind: proto.KindData, Payload: raw}); err != nil {
			t.Fatal(err)
		}
		select {
		case resp := <-ch:
			return resp
		case <-time.After(10 * time.Second):
			t.Fatalf("timeout waiting for RPC %s", method)
			return proto.RPCResponse{}
		}
	}

	registerStream := func(chID uint32) chan proto.Frame {
		ch := make(chan proto.Frame, 64)
		rpcMu.Lock()
		for _, f := range earlyFrames[chID] {
			ch <- f
		}
		delete(earlyFrames, chID)
		streamChans[chID] = ch
		rpcMu.Unlock()
		return ch
	}

	// Wait until share-操作 appears connected in machine.list.
	deadline := time.Now().Add(8 * time.Second)
	connected := false
	for time.Now().Before(deadline) {
		resp := callRPC("machine.list", map[string]any{})
		if strings.Contains(string(resp.Result), `"name":"share-操作"`) && strings.Contains(string(resp.Result), `"state":"connected"`) {
			connected = true
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if !connected {
		t.Fatalf("share-操作 never became connected in machine.list")
	}

	// 5. Verify doc.get returns ONLY 操作 and completely strips 主控.
	docResp := callRPC("doc.get", map[string]any{"name": "herdr-app", "on": "share-操作"})
	if docResp.Error != nil {
		t.Fatalf("doc.get error: %+v", docResp.Error)
	}
	docStr := string(docResp.Result)
	if !strings.Contains(docStr, `"name":"操作"`) || !strings.Contains(docStr, `"terminal":"t1"`) {
		t.Fatalf("doc.get missing 操作 space: %s", docStr)
	}
	if strings.Contains(docStr, "主控") || strings.Contains(docStr, "t99") || strings.Contains(docStr, "sp-secret") {
		t.Fatalf("SECURITY LEAK: doc.get leaked secret space: %s", docStr)
	}

	// 6. Verify events.subscribe merges guest local t1 + share-操作/t1 + share-操作/t2, with ZERO t99/t50 leak.
	subResp := callRPC("events.subscribe", map[string]any{})
	if subResp.Error != nil {
		t.Fatalf("events.subscribe error: %+v", subResp.Error)
	}
	subStr := string(subResp.Result)
	if !strings.Contains(subStr, `"share-操作/t1"`) || !strings.Contains(subStr, `"share-操作/t2"`) || !strings.Contains(subStr, `"guest-local-shell"`) {
		t.Fatalf("events.subscribe missing expected merged terminals: %s", subStr)
	}
	if strings.Contains(subStr, "t99") || strings.Contains(subStr, "SECRET-MAIN") || strings.Contains(subStr, "LOCAL-HOST-TERM") {
		t.Fatalf("SECURITY LEAK: events.subscribe leaked host non-shared terminal: %s", subStr)
	}

	// 7. Verify doc.set returns conflict so herdr-app snaps layout back cleanly.
	setResp := callRPC("doc.set", map[string]any{"name": "herdr-app", "on": "share-操作", "version": 7, "value": map[string]any{}})
	if setResp.Error == nil || setResp.Error.Data["kind"] != "conflict" {
		t.Fatalf("expected conflict error on doc.set, got: %+v", setResp)
	}

	// 8. Verify forbidden operations are HARD BLOCKED.
	for _, tc := range []struct {
		method string
		params map[string]any
	}{
		{"terminal.attach", map[string]any{"terminal": "share-操作/t99", "cols": 80, "rows": 24}},
		{"terminal.run", map[string]any{"on": "share-操作", "argv": []string{"sh"}}},
		{"terminal.kill", map[string]any{"terminal": "share-操作/t1"}},
		{"file.read", map[string]any{"terminal": "share-操作/t1", "path": "/etc/passwd"}},
	} {
		r := callRPC(tc.method, tc.params)
		if r.Error == nil {
			t.Fatalf("SECURITY FAILURE: %s(%v) succeeded instead of being blocked!", tc.method, tc.params)
		}
	}

	// 9. Verify terminal.label does NOT mutate host hc.
	lblResp := callRPC("terminal.label", map[string]any{"terminal": "share-操作/t1", "labels": map[string]any{"herdr.seen": "999"}})
	if lblResp.Error != nil {
		t.Fatalf("terminal.label should be safe no-op, got error: %+v", lblResp.Error)
	}

	// 10. Verify terminal.attach live PTY round-trip + Escape Guard + RESIZE stripping!
	attResp := callRPC("terminal.attach", map[string]any{"terminal": "share-操作/t1", "cols": 80, "rows": 24, "history": 100})
	if attResp.Error != nil {
		t.Fatalf("terminal.attach failed: %+v", attResp.Error)
	}
	var att struct {
		Channel  uint32         `json:"channel"`
		Terminal map[string]any `json:"terminal"`
	}
	_ = json.Unmarshal(attResp.Result, &att)
	if att.Terminal["address"] != "share-操作/t1" {
		t.Fatalf("expected prefixed address share-操作/t1, got %v", att.Terminal["address"])
	}
	ptyStream := registerStream(att.Channel)

	// Send RESIZE + AUTOMATIC_INPUT (Mode 2048 zoom report) + FACTS (all must be dropped!) + DATA with Ctrl+C/D/Z.
	_ = proto.WriteFrame(appToMuxW, proto.Frame{Channel: att.Channel, Kind: proto.KindResize, Payload: []byte{40, 0, 10, 0}})
	_ = proto.WriteFrame(appToMuxW, proto.Frame{Channel: att.Channel, Kind: proto.KindAutomaticInput, Payload: []byte("\x1b[48;60;200;1200;1800t")})
	_ = proto.WriteFrame(appToMuxW, proto.Frame{Channel: att.Channel, Kind: proto.KindFacts, Payload: []byte(`{"cell":[12,24]}`)})
	_ = proto.WriteFrame(appToMuxW, proto.Frame{Channel: att.Channel, Kind: proto.KindData, Payload: []byte("hello\x03\x04\x1aworld")})

	var received bytes.Buffer
	waitEcho := time.After(6 * time.Second)
	for !strings.Contains(received.String(), "ECHO:helloworld") {
		select {
		case f := <-ptyStream:
			if f.Kind == proto.KindData {
				received.Write(f.Payload)
			}
		case <-waitEcho:
			t.Fatalf("did not receive expected PTY echo; got %q", received.String())
		}
	}
	if !strings.Contains(received.String(), "WELCOME:dev-box/t1") {
		t.Fatalf("missing welcome stream: %q", received.String())
	}

	// Check host hc log: NO RESIZE, NO LABEL_MUTATED, NO DANGEROUS, and DATA had Ctrl+C/D/Z stripped.
	time.Sleep(150 * time.Millisecond)
	logBytes, _ := os.ReadFile(hostLog)
	logText := string(logBytes)
	for _, bad := range []string{"RESIZE:", "AUTO_INPUT:", "FACTS:", "LABEL_MUTATED", "DANGEROUS:", "\x03", "\x04", "\x1a"} {
		if strings.Contains(logText, bad) {
			t.Fatalf("SECURITY/ISOLATION VIOLATION in host hc log (%q found):\n%s", bad, logText)
		}
	}
	if !strings.Contains(logText, "DATA:dev-box/t1:helloworld") {
		t.Fatalf("expected stripped data in host log, got:\n%s", logText)
	}

	// 11. Revoke share and confirm clean shutdown.
	rc := proto.NewRelayClient(httpSrv.URL, "")
	if err := rc.RevokeShare(ctx, info.HostSecret, proto.RevokeShareRequest{ShareID: info.ShareID}); err != nil {
		t.Fatalf("RevokeShare failed: %v", err)
	}

	select {
	case err := <-hostDone:
		if err != nil {
			t.Fatalf("host exited with unexpected error: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("host did not stop after share revocation")
	}

	cancel()
	_ = appToMuxW.Close()
	_ = muxToAppR.Close()
	<-muxDone
}

func TestViewOnlyModeBlocksAllKeystrokes(t *testing.T) {
	testExe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	srv := relay.NewServer(relay.Options{})
	defer srv.Close()
	httpSrv := httptest.NewServer(srv.Handler())
	defer httpSrv.Close()

	tmpDir := t.TempDir()
	hostLog := filepath.Join(tmpDir, "view-host.log")
	t.Setenv("FAKE_HC_ROLE", "host")
	t.Setenv("FAKE_HC_LOG", hostLog)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	h, info, err := host.Start(ctx, host.Options{
		HCBin:      testExe,
		RelayURL:   httpSrv.URL,
		Machine:    "dev-box",
		SpaceQuery: "操作",
		Mode:       proto.ModeView,
	})
	if err != nil {
		t.Fatalf("host.Start view mode failed: %v", err)
	}
	go func() { _ = h.Run(ctx) }()

	// Join directly via Relay HTTP API to verify observe=true and DATA drop.
	rc := proto.NewRelayClient(httpSrv.URL, "")
	joined, err := rc.GuestJoin(ctx, proto.GuestJoinRequest{
		ShareID: info.ShareID,
		Token:   info.GuestToken,
		Name:    "viewer",
	})
	if err != nil {
		t.Fatal(err)
	}
	attReq, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "terminal.attach",
		"params":  map[string]any{"terminal": "t1", "cols": 80, "rows": 24},
	})
	_ = rc.GuestPush(ctx, joined.GuestSecret, proto.GuestPushRequest{
		ShareID: info.ShareID,
		GuestID: joined.GuestID,
		Frames:  []proto.WireFrame{proto.ToWireFrame(proto.Frame{Channel: 0, Kind: proto.KindData, Payload: attReq})},
	})

	// Poll for attach reply to get channel ID.
	var chID uint32
	var after uint64
	deadline := time.Now().Add(5 * time.Second)
	for chID == 0 && time.Now().Before(deadline) {
		pr, err := rc.GuestPoll(ctx, joined.GuestSecret, info.ShareID, joined.GuestID, after, 2)
		if err != nil {
			t.Fatal(err)
		}
		after = pr.Seq
		for _, b := range pr.Batches {
			for _, wf := range b.Frames {
				f, _ := wf.ToFrame()
				if f.Channel == 0 {
					var resp proto.RPCResponse
					if json.Unmarshal(f.Payload, &resp) == nil {
						var r struct {
							Channel uint32 `json:"channel"`
						}
						_ = json.Unmarshal(resp.Result, &r)
						chID = r.Channel
					}
				}
			}
		}
	}
	if chID == 0 {
		t.Fatal("did not receive attach reply in view mode")
	}

	// Attempt to type into view-only terminal.
	_ = rc.GuestPush(ctx, joined.GuestSecret, proto.GuestPushRequest{
		ShareID: info.ShareID,
		GuestID: joined.GuestID,
		Frames:  []proto.WireFrame{proto.ToWireFrame(proto.Frame{Channel: chID, Kind: proto.KindData, Payload: []byte("rm -rf /")})},
	})

	time.Sleep(300 * time.Millisecond)
	logBytes, _ := os.ReadFile(hostLog)
	logText := string(logBytes)
	if !strings.Contains(logText, "ATTACH:dev-box/t1:observe=true") {
		t.Fatalf("view mode must attach with observe=true; got:\n%s", logText)
	}
	if strings.Contains(logText, "DATA:") {
		t.Fatalf("SECURITY FAILURE: view mode forwarded keystrokes:\n%s", logText)
	}
}

func mustJSON(t *testing.T, v any) []byte {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestEndToEndBinaryWebSocketWithPathPrefix(t *testing.T) {
	testExe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	srv := relay.NewServer(relay.Options{})
	defer srv.Close()

	var wsMu sync.Mutex
	wsUpgrades := 0
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
			wsMu.Lock()
			wsUpgrades++
			wsMu.Unlock()
		}
		srv.Handler().ServeHTTP(w, r)
	})
	httpSrv := httptest.NewServer(handler)
	defer httpSrv.Close()

	prefixedRelay := httpSrv.URL + "/proxy/team/workspace/v1/8097"
	tmpDir := t.TempDir()
	hostLog := filepath.Join(tmpDir, "ws-host.log")
	t.Setenv("FAKE_HC_ROLE", "host")
	t.Setenv("FAKE_HC_LOG", hostLog)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	h, info, err := host.Start(ctx, host.Options{
		HCBin:      testExe,
		RelayURL:   prefixedRelay,
		Machine:    "dev-box",
		SpaceQuery: "操作",
		Mode:       proto.ModeControl,
	})
	if err != nil {
		t.Fatalf("host.Start failed: %v", err)
	}
	go func() { _ = h.Run(ctx) }()

	joinsPath := filepath.Join(tmpDir, "joins.json")
	if err := os.WriteFile(joinsPath, mustJSON(t, config.JoinsFile{
		Joins: []config.JoinEntry{{
			Alias:    "share-ws",
			RelayURL: prefixedRelay,
			ShareID:  info.ShareID,
			Token:    info.GuestToken,
			Label:    "操作",
			Mode:     proto.ModeControl,
			Name:     "ws-colleague",
			AddedAt:  time.Now().UnixMilli(),
		}},
	}), 0o600); err != nil {
		t.Fatal(err)
	}

	t.Setenv("FAKE_HC_ROLE", "guest")
	t.Setenv("FAKE_HC_LOG", "")

	appToMuxR, appToMuxW := io.Pipe()
	muxToAppR, muxToAppW := io.Pipe()
	go func() { _ = mux.Run(ctx, testExe, joinsPath, appToMuxR, muxToAppW) }()

	reader := bufio.NewReader(muxToAppR)
	_, _ = appToMuxW.Write([]byte("{\"jsonrpc\":\"2.0\",\"id\":0,\"method\":\"hello\",\"params\":{\"framed\":true}}\n"))
	if _, err := reader.ReadBytes('\n'); err != nil {
		t.Fatal(err)
	}

	var rpcMu sync.Mutex
	rpcWaiters := map[uint64]chan proto.RPCResponse{}
	streamChans := map[uint32]chan proto.Frame{}
	earlyFrames := map[uint32][]proto.Frame{}
	go func() {
		for {
			f, err := proto.ReadFrame(reader)
			if err != nil {
				return
			}
			if f.Channel == 0 {
				var resp proto.RPCResponse
				if json.Unmarshal(f.Payload, &resp) == nil {
					var id uint64
					_ = json.Unmarshal(resp.ID, &id)
					rpcMu.Lock()
					ch := rpcWaiters[id]
					delete(rpcWaiters, id)
					rpcMu.Unlock()
					if ch != nil {
						ch <- resp
					}
				}
				continue
			}
			rpcMu.Lock()
			ch := streamChans[f.Channel]
			if ch == nil {
				earlyFrames[f.Channel] = append(earlyFrames[f.Channel], f)
			}
			rpcMu.Unlock()
			if ch != nil {
				ch <- f
			}
		}
	}()

	var nextID uint64 = 1
	callRPC := func(method string, params any) proto.RPCResponse {
		id := nextID
		nextID++
		ch := make(chan proto.RPCResponse, 1)
		rpcMu.Lock()
		rpcWaiters[id] = ch
		rpcMu.Unlock()
		raw, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": id, "method": method, "params": params})
		_ = proto.WriteFrame(appToMuxW, proto.Frame{Channel: 0, Kind: proto.KindData, Payload: raw})
		select {
		case resp := <-ch:
			return resp
		case <-time.After(8 * time.Second):
			t.Fatalf("timeout waiting for %s", method)
			return proto.RPCResponse{}
		}
	}

	// Wait for WS connection.
	deadline := time.Now().Add(6 * time.Second)
	for time.Now().Before(deadline) {
		if strings.Contains(string(callRPC("machine.list", map[string]any{}).Result), `"state":"connected"`) {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}

	// Attach and stream rapid bursts over binary WS.
	attResp := callRPC("terminal.attach", map[string]any{"terminal": "share-ws/t1", "cols": 100, "rows": 30})
	if attResp.Error != nil {
		t.Fatalf("attach failed: %+v", attResp.Error)
	}
	var att struct {
		Channel uint32 `json:"channel"`
	}
	_ = json.Unmarshal(attResp.Result, &att)

	ptyCh := make(chan proto.Frame, 64)
	rpcMu.Lock()
	for _, f := range earlyFrames[att.Channel] {
		ptyCh <- f
	}
	delete(earlyFrames, att.Channel)
	streamChans[att.Channel] = ptyCh
	rpcMu.Unlock()

	start := time.Now()
	_ = proto.WriteFrame(appToMuxW, proto.Frame{Channel: att.Channel, Kind: proto.KindData, Payload: []byte("fast-ws-ping")})
	var buf bytes.Buffer
	timeout := time.After(5 * time.Second)
	for !strings.Contains(buf.String(), "ECHO:fast-ws-ping") {
		select {
		case f := <-ptyCh:
			if f.Kind == proto.KindData {
				buf.Write(f.Payload)
			}
		case <-timeout:
			t.Fatalf("WS PTY echo timeout; got %q", buf.String())
		}
	}
	elapsed := time.Since(start)
	t.Logf("Binary WebSocket PTY round-trip latency: %v", elapsed)

	wsMu.Lock()
	gotWS := wsUpgrades
	wsMu.Unlock()
	if gotWS < 2 {
		t.Fatalf("expected >= 2 WebSocket upgrades (host + guest), got %d", gotWS)
	}

	cancel()
	_ = appToMuxW.Close()
	_ = muxToAppR.Close()
}

func TestWebWorkbenchPerSessionIsolationAndSend(t *testing.T) {
	testExe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	srv := relay.NewServer(relay.Options{})
	defer srv.Close()
	httpSrv := httptest.NewServer(srv.Handler())
	defer httpSrv.Close()

	prefixed := httpSrv.URL + "/proxy/team/workspace/v1/8097"
	tmpDir := t.TempDir()
	hostLog := filepath.Join(tmpDir, "web-host.log")

	t.Setenv("FAKE_HC_ROLE", "host")
	t.Setenv("FAKE_HC_LOG", hostLog)
	t.Setenv("FAKE_HC_ALLOW_PI_EXEC", "1")

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// Share ONLY dev-box/t1 inside Space "操作" (t2 in the same Space AND t99 in 主控 must be hidden!).
	h, info, err := host.Start(ctx, host.Options{
		HCBin:      testExe,
		RelayURL:   prefixed,
		Machine:    "dev-box",
		SpaceQuery: "操作",
		Terminals:  []string{"dev-box/t1"},
		Mode:       proto.ModeControl,
	})
	if err != nil {
		t.Fatalf("host.Start failed: %v", err)
	}
	if len(info.Terminals) != 1 || info.Terminals[0] != "t1" {
		t.Fatalf("expected pinned Terminals=[t1], got %v", info.Terminals)
	}
	go func() { _ = h.Run(ctx) }()

	// 1. Verify /ui AND /?share=... serve embedded HTML, while bare / serves JSON health.
	for _, u := range []string{
		prefixed + "/ui?share=" + info.ShareID + "&token=" + info.GuestToken,
		prefixed + "?share=" + info.ShareID + "&token=" + info.GuestToken,
	} {
		resp, err := http.Get(u)
		if err != nil {
			t.Fatalf("GET %s failed: %v", u, err)
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != 200 || !strings.Contains(string(body), "Herdr Share") {
			t.Fatalf("expected Web Workbench HTML at %s, got HTTP %d len=%d", u, resp.StatusCode, len(body))
		}
	}
	rootResp, err := http.Get(prefixed)
	if err != nil {
		t.Fatal(err)
	}
	rootBody, _ := io.ReadAll(rootResp.Body)
	rootResp.Body.Close()
	if !strings.Contains(string(rootBody), `"ui":true`) {
		t.Fatalf("expected JSON health with ui:true at bare root, got: %s", rootBody)
	}

	// 2. Join via POST /api/web/join.
	doWeb := func(method, path, secret string, payload any) (*http.Response, []byte) {
		t.Helper()
		var rdr io.Reader
		if payload != nil {
			b, _ := json.Marshal(payload)
			rdr = bytes.NewReader(b)
		}
		req, err := http.NewRequest(method, prefixed+path, rdr)
		if err != nil {
			t.Fatal(err)
		}
		if payload != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		if secret != "" {
			req.Header.Set("X-Guest-Secret", secret)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		return resp, b
	}

	joinResp, joinBody := doWeb(http.MethodPost, "/api/web/join", "", map[string]any{
		"share_id": info.ShareID,
		"token":    info.GuestToken,
		"name":     "Alice",
	})
	if joinResp.StatusCode != 200 {
		t.Fatalf("web join failed: HTTP %d: %s", joinResp.StatusCode, joinBody)
	}
	var joined proto.GuestJoinResponse
	_ = json.Unmarshal(joinBody, &joined)

	// Confirm Host sees "Alice (Web)" in ShareStatus.
	rc := proto.NewRelayClient(prefixed, "")
	st, err := rc.ShareStatus(ctx, info.HostSecret, info.ShareID)
	if err != nil || len(st.Guests) != 1 || st.Guests[0].Name != "Alice (Web)" {
		t.Fatalf("expected Alice (Web) in ShareStatus, got %+v (err=%v)", st, err)
	}

	// 3. GET /api/web/sessions -> must ONLY contain t1 (not t2 or t99!).
	sessResp, sessBody := doWeb(http.MethodGet, fmt.Sprintf("/api/web/sessions?share_id=%s&guest_id=%s", info.ShareID, joined.GuestID), joined.GuestSecret, nil)
	if sessResp.StatusCode != 200 {
		t.Fatalf("web sessions failed: HTTP %d: %s", sessResp.StatusCode, sessBody)
	}
	var sessData struct {
		SpaceName string           `json:"space_name"`
		Sessions  []map[string]any `json:"sessions"`
	}
	_ = json.Unmarshal(sessBody, &sessData)
	if len(sessData.Sessions) != 1 || sessData.Sessions[0]["id"] != "t1" {
		t.Fatalf("PER-SESSION ISOLATION FAILED: expected only [t1], got: %s", sessBody)
	}

	// 4. GET /api/web/history for t1 -> structured Pi JSONL + optional live_screen (ZERO attach/resize!).
	histResp, histBody := doWeb(http.MethodGet, fmt.Sprintf("/api/web/history?share_id=%s&guest_id=%s&terminal=t1&screen=1", info.ShareID, joined.GuestID), joined.GuestSecret, nil)
	if histResp.StatusCode != 200 {
		t.Fatalf("web history failed: HTTP %d: %s", histResp.StatusCode, histBody)
	}
	var hist host.SessionHistoryResult
	_ = json.Unmarshal(histBody, &hist)
	if !hist.Structured || len(hist.Messages) != 2 || hist.Messages[1].Thinking == "" || len(hist.Messages[1].ToolCalls) != 1 {
		t.Fatalf("unexpected structured Pi history: %s", histBody)
	}
	if !strings.Contains(hist.LiveScreen, "LIVE SCREEN FOR dev-box/t1") {
		t.Fatalf("expected live_screen via terminal.read, got: %q", hist.LiveScreen)
	}

	// 5. GET /api/web/history for sibling t2 (unshared) -> must be 403 Forbidden!
	forbResp, _ := doWeb(http.MethodGet, fmt.Sprintf("/api/web/history?share_id=%s&guest_id=%s&terminal=t2", info.ShareID, joined.GuestID), joined.GuestSecret, nil)
	if forbResp.StatusCode != http.StatusForbidden {
		t.Fatalf("SECURITY FAILURE: unshared t2 history returned HTTP %d instead of 403", forbResp.StatusCode)
	}

	// 6. POST /api/web/send to t1 -> sanitizes control chars & delivers "[Alice]: 跑一下测试" via terminal.send!
	sendResp, sendBody := doWeb(http.MethodPost, "/api/web/send", joined.GuestSecret, map[string]any{
		"share_id": info.ShareID,
		"guest_id": joined.GuestID,
		"terminal": "t1",
		"text":     "跑一下\x03测试",
		"sender":   "Alice",
	})
	if sendResp.StatusCode != 200 {
		t.Fatalf("web send failed: HTTP %d: %s", sendResp.StatusCode, sendBody)
	}

	// Verify unshared t2 send is blocked with 403.
	badSendResp, _ := doWeb(http.MethodPost, "/api/web/send", joined.GuestSecret, map[string]any{
		"share_id": info.ShareID,
		"guest_id": joined.GuestID,
		"terminal": "t2",
		"text":     "hi",
		"sender":   "Alice",
	})
	if badSendResp.StatusCode != http.StatusForbidden {
		t.Fatalf("SECURITY FAILURE: unshared t2 send returned HTTP %d instead of 403", badSendResp.StatusCode)
	}

	logBytes, _ := os.ReadFile(hostLog)
	logText := string(logBytes)
	if !strings.Contains(logText, "SEND:dev-box/t1:[Alice]: 跑一下测试") {
		t.Fatalf("expected sanitized attributed terminal.send in log, got:\n%s", logText)
	}
	if strings.Contains(logText, "ATTACH:") || strings.Contains(logText, "RESIZE:") {
		t.Fatalf("Web Workbench must never attach/resize PTY; got:\n%s", logText)
	}

	// 7. Kick Web guest -> subsequent /api/web/sessions returns 410 Gone immediately.
	if err := rc.RevokeShare(ctx, info.HostSecret, proto.RevokeShareRequest{ShareID: info.ShareID, GuestID: joined.GuestID}); err != nil {
		t.Fatal(err)
	}
	goneResp, _ := doWeb(http.MethodGet, fmt.Sprintf("/api/web/sessions?share_id=%s&guest_id=%s", info.ShareID, joined.GuestID), joined.GuestSecret, nil)
	if goneResp.StatusCode != http.StatusGone {
		t.Fatalf("expected HTTP 410 Gone after kicking Web guest, got %d", goneResp.StatusCode)
	}

	// 8. Verify View-Only mode blocks POST /api/web/send with HTTP 403!
	hView, infoView, err := host.Start(ctx, host.Options{
		HCBin:      testExe,
		RelayURL:   prefixed,
		Machine:    "dev-box",
		SpaceQuery: "操作",
		Mode:       proto.ModeView,
	})
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = hView.Run(ctx) }()
	_, vJoinBody := doWeb(http.MethodPost, "/api/web/join", "", map[string]any{
		"share_id": infoView.ShareID,
		"token":    infoView.GuestToken,
		"name":     "Viewer",
	})
	var vJoined proto.GuestJoinResponse
	_ = json.Unmarshal(vJoinBody, &vJoined)
	vSendResp, _ := doWeb(http.MethodPost, "/api/web/send", vJoined.GuestSecret, map[string]any{
		"share_id": infoView.ShareID,
		"guest_id": vJoined.GuestID,
		"terminal": "t1",
		"text":     "should fail",
		"sender":   "Viewer",
	})
	if vSendResp.StatusCode != http.StatusForbidden {
		t.Fatalf("SECURITY FAILURE: view-only web send returned HTTP %d instead of 403", vSendResp.StatusCode)
	}
}
