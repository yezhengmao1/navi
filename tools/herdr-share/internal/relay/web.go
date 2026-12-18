package relay

import (
	"context"
	_ "embed"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"time"

	"herdr-share/internal/proto"
)

//go:embed webui/index.html
var webUIHTML []byte

func (s *Server) handleWebUI(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(webUIHTML)
}

func (g *guestMailbox) closeRPCWaitersLocked() {
	for id, ch := range g.rpcWaiters {
		close(ch)
		delete(g.rpcWaiters, id)
	}
}

func (sh *shareState) dispatchWebRPCRepliesLocked(g *guestMailbox, rawBin []byte, wireFrames []proto.WireFrame) {
	if len(g.rpcWaiters) == 0 {
		return
	}
	var frames []proto.Frame
	if len(rawBin) > 0 {
		if decoded, err := proto.DecodeBinaryFrames(rawBin); err == nil {
			frames = decoded
		}
	} else if len(wireFrames) > 0 {
		frames = make([]proto.Frame, 0, len(wireFrames))
		for _, wf := range wireFrames {
			if f, err := wf.ToFrame(); err == nil {
				frames = append(frames, f)
			}
		}
	}
	for _, f := range frames {
		if f.Channel != 0 || f.Kind != proto.KindData {
			continue
		}
		var resp proto.RPCResponse
		if json.Unmarshal(f.Payload, &resp) != nil {
			continue
		}
		var id uint64
		if json.Unmarshal(resp.ID, &id) != nil {
			continue
		}
		if ch, ok := g.rpcWaiters[id]; ok {
			delete(g.rpcWaiters, id)
			ch <- resp
		}
	}
}

func (s *Server) handleWebJoin(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req proto.GuestJoinRequest
	if err := readJSONBody(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid json"})
		return
	}
	sh := s.getShare(strings.TrimSpace(req.ShareID))
	if sh == nil {
		writeJSON(w, http.StatusGone, map[string]any{"error": "分享不存在或已结束"})
		return
	}
	if strings.TrimSpace(req.Token) != sh.guestToken {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "访问令牌无效"})
		return
	}
	name := strings.TrimSpace(req.Name)
	if name == "" {
		name = "Web访客"
	}
	hostDisplayName := name
	if !strings.HasSuffix(hostDisplayName, "(Web)") {
		hostDisplayName = name + " (Web)"
	}

	now := time.Now()
	g := &guestMailbox{
		id:          randomID("w_", 6),
		secret:      randomID("ws_", 16),
		name:        hostDisplayName,
		isWeb:       true,
		connectedAt: now,
		lastSeen:    now,
		notify:      make(chan struct{}),
		rpcWaiters:  make(map[uint64]chan proto.RPCResponse),
	}

	sh.mu.Lock()
	if sh.closed {
		sh.mu.Unlock()
		writeJSON(w, http.StatusGone, map[string]any{"error": "分享已关闭"})
		return
	}
	sh.guests[g.id] = g
	sh.deliverHostEventLocked(proto.HostInboundEvent{
		Type:    "guest_join",
		GuestID: g.id,
		Name:    g.name,
	}, nil, s.opts.MaxHostBytes)
	resp := proto.GuestJoinResponse{
		GuestID:     g.id,
		GuestSecret: g.secret,
		Label:       sh.label,
		SpaceName:   sh.spaceName,
		Mode:        sh.mode,
	}
	sh.mu.Unlock()

	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleWebLeave(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req struct {
		ShareID     string `json:"share_id"`
		GuestID     string `json:"guest_id"`
		GuestSecret string `json:"guest_secret"`
	}
	if err := readJSONBody(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid json"})
		return
	}
	secret := r.Header.Get("X-Guest-Secret")
	if secret == "" {
		secret = req.GuestSecret
	}
	sh := s.getShare(req.ShareID)
	if sh == nil {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		return
	}
	sh.mu.Lock()
	if g, ok := sh.guests[req.GuestID]; ok && g.secret == secret {
		sh.evictGuestLocked(g, s.opts.MaxHostBytes)
	}
	sh.mu.Unlock()
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleWebSessions(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	q := r.URL.Query()
	s.bridgeWebRPC(w, r, q.Get("share_id"), q.Get("guest_id"), r.Header.Get("X-Guest-Secret"), "share.sessions", map[string]any{}, 12*time.Second)
}

func (s *Server) handleWebHistory(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	q := r.URL.Query()
	term := strings.TrimSpace(q.Get("terminal"))
	if term == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "missing terminal parameter"})
		return
	}
	limit, _ := strconv.Atoi(q.Get("limit"))
	screenLines, _ := strconv.Atoi(q.Get("screen_lines"))
	includeScreen := q.Get("screen") == "1" || q.Get("screen") == "true"

	params := map[string]any{
		"terminal":       term,
		"limit":          limit,
		"include_screen": includeScreen,
		"screen_lines":   screenLines,
	}
	s.bridgeWebRPC(w, r, q.Get("share_id"), q.Get("guest_id"), r.Header.Get("X-Guest-Secret"), "share.history", params, 15*time.Second)
}

func (s *Server) handleWebSend(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req struct {
		ShareID  string `json:"share_id"`
		GuestID  string `json:"guest_id"`
		Terminal string `json:"terminal"`
		Text     string `json:"text"`
		Sender   string `json:"sender"`
		Force    bool   `json:"force"`
	}
	if err := readJSONBody(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid json"})
		return
	}
	params := map[string]any{
		"terminal": req.Terminal,
		"text":     req.Text,
		"sender":   req.Sender,
		"force":    req.Force,
	}
	s.bridgeWebRPC(w, r, req.ShareID, req.GuestID, r.Header.Get("X-Guest-Secret"), "share.send", params, 25*time.Second)
}

func (s *Server) bridgeWebRPC(w http.ResponseWriter, r *http.Request, shareID, guestID, guestSecret, method string, params any, timeout time.Duration) {
	sh := s.getShare(shareID)
	if sh == nil {
		writeJSON(w, http.StatusGone, map[string]any{"error": "分享不存在或已结束"})
		return
	}

	sh.mu.Lock()
	if sh.closed {
		sh.mu.Unlock()
		writeJSON(w, http.StatusGone, map[string]any{"error": "分享已关闭"})
		return
	}
	g, ok := sh.guests[guestID]
	if !ok || g.closed {
		sh.mu.Unlock()
		writeJSON(w, http.StatusGone, map[string]any{"error": "会话已断开或已被主持人移出"})
		return
	}
	if g.secret != guestSecret {
		sh.mu.Unlock()
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "unauthorized"})
		return
	}
	g.lastSeen = time.Now()
	g.nextRPCID++
	reqID := g.nextRPCID
	replyCh := make(chan proto.RPCResponse, 1)
	if g.rpcWaiters == nil {
		g.rpcWaiters = make(map[uint64]chan proto.RPCResponse)
	}
	g.rpcWaiters[reqID] = replyCh

	rpcRaw, err := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      reqID,
		"method":  method,
		"params":  params,
	})
	if err != nil {
		delete(g.rpcWaiters, reqID)
		sh.mu.Unlock()
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}

	frame := proto.Frame{Channel: 0, Kind: proto.KindData, Payload: rpcRaw}
	binPayload := proto.EncodeBinaryFrames([]proto.Frame{frame})
	sh.deliverHostEventLocked(proto.HostInboundEvent{
		Type:    "guest_frames",
		GuestID: g.id,
		Frames:  []proto.WireFrame{proto.ToWireFrame(frame)},
	}, binPayload, s.opts.MaxHostBytes)
	sh.mu.Unlock()

	ctx, cancel := context.WithTimeout(r.Context(), timeout)
	defer cancel()

	select {
	case resp, ok := <-replyCh:
		if !ok {
			writeJSON(w, http.StatusGone, map[string]any{"error": "分享已结束或连接断开"})
			return
		}
		if resp.Error != nil {
			status := http.StatusBadGateway
			if kind, _ := resp.Error.Data["kind"].(string); kind != "" {
				switch kind {
				case "forbidden":
					status = http.StatusForbidden
				case "invalid_params":
					status = http.StatusBadRequest
				case "not_found":
					status = http.StatusNotFound
				case "conflict":
					status = http.StatusConflict
				}
			}
			writeJSON(w, status, map[string]any{
				"error": resp.Error.Message,
				"kind":  resp.Error.Data["kind"],
			})
			return
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		if len(resp.Result) > 0 {
			_, _ = w.Write(resp.Result)
		} else {
			_, _ = w.Write([]byte("{}"))
		}

	case <-ctx.Done():
		sh.mu.Lock()
		delete(g.rpcWaiters, reqID)
		sh.mu.Unlock()
		if r.Context().Err() != nil {
			return
		}
		writeJSON(w, http.StatusGatewayTimeout, map[string]any{"error": "等待主持端响应超时，请稍后重试"})

	case <-s.stopCh:
		writeJSON(w, http.StatusGone, map[string]any{"error": "relay stopping"})
	}
}
