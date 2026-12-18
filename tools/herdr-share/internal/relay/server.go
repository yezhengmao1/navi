package relay

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"herdr-share/internal/proto"
)

const (
	defaultHostTTL       = 75 * time.Second
	defaultGuestTTL      = 55 * time.Second
	defaultMaxHostBytes  = 4 * 1024 * 1024
	defaultMaxGuestBytes = 8 * 1024 * 1024
	defaultMaxPollWait   = 15
	maxBodyBytes         = 8 * 1024 * 1024
	wsPingInterval       = 15 * time.Second
	wsSendQueueCap       = 512
)

type Options struct {
	AdminSecret    string
	BasePath       string // Optional explicit path prefix, e.g. /proxy/.../v1/8097 (also auto-detected)
	MaxPollWaitSec int    // Max long-poll wait seconds (default 15; lower if reverse proxy timeout is shorter)
	HostTTL        time.Duration
	GuestTTL       time.Duration
	MaxHostBytes   int
	MaxGuestBytes  int
}

// Server is a dual-mode Relay supporting ultra-low-latency binary WebSocket (preferred)
// AND pure HTTP GET/POST long-polling (automatic fallback), even mixing modes between Host and Guests.
type Server struct {
	opts Options

	mu     sync.Mutex
	shares map[string]*shareState
	stopCh chan struct{}
}

type shareState struct {
	id         string
	label      string
	spaceName  string
	mode       string
	hostSecret string
	guestToken string

	mu           sync.Mutex
	closed       bool
	lastHostSeen time.Time
	hostSeq      uint64
	hostQueue    []hostQueueItem
	hostBytes    int
	hostNotify   chan struct{}
	hostWS       *proto.WSConn
	hostWSSend   chan []byte

	guests map[string]*guestMailbox
}

type hostQueueItem struct {
	ev    proto.HostInboundEvent
	bytes int
}

type guestMailbox struct {
	id          string
	secret      string
	name        string
	isWeb       bool
	connectedAt time.Time
	lastSeen    time.Time
	closed      bool

	seq    uint64
	queue  []guestQueueItem
	bytes  int
	notify chan struct{}
	ws     *proto.WSConn
	wsSend chan []byte

	nextRPCID  uint64
	rpcWaiters map[uint64]chan proto.RPCResponse
}

type guestQueueItem struct {
	batch proto.GuestOutboundBatch
	bytes int
}

func NewServer(opts Options) *Server {
	if opts.HostTTL <= 0 {
		opts.HostTTL = defaultHostTTL
	}
	if opts.GuestTTL <= 0 {
		opts.GuestTTL = defaultGuestTTL
	}
	if opts.MaxHostBytes <= 0 {
		opts.MaxHostBytes = defaultMaxHostBytes
	}
	if opts.MaxGuestBytes <= 0 {
		opts.MaxGuestBytes = defaultMaxGuestBytes
	}
	if opts.MaxPollWaitSec <= 0 {
		opts.MaxPollWaitSec = defaultMaxPollWait
	}
	s := &Server{
		opts:   opts,
		shares: make(map[string]*shareState),
		stopCh: make(chan struct{}),
	}
	go s.gcLoop()
	return s
}

func (s *Server) Close() {
	select {
	case <-s.stopCh:
	default:
		close(s.stopCh)
	}
	s.mu.Lock()
	for _, sh := range s.shares {
		sh.mu.Lock()
		sh.closeAllLocked()
		sh.mu.Unlock()
	}
	s.shares = map[string]*shareState{}
	s.mu.Unlock()
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/", s.handleRoot)
	mux.HandleFunc("/health", s.handleHealth)
	mux.HandleFunc("/ui", s.handleWebUI)
	mux.HandleFunc("/api/shares/create", s.handleCreateShare)
	mux.HandleFunc("/api/shares/revoke", s.handleRevokeShare)
	mux.HandleFunc("/api/shares/status", s.handleShareStatus)
	mux.HandleFunc("/api/host/push", s.handleHostPush)
	mux.HandleFunc("/api/host/poll", s.handleHostPoll)
	mux.HandleFunc("/api/host/ws", s.handleHostWS)
	mux.HandleFunc("/api/guest/join", s.handleGuestJoin)
	mux.HandleFunc("/api/guest/leave", s.handleGuestLeave)
	mux.HandleFunc("/api/guest/push", s.handleGuestPush)
	mux.HandleFunc("/api/guest/poll", s.handleGuestPoll)
	mux.HandleFunc("/api/guest/ws", s.handleGuestWS)
	mux.HandleFunc("/api/web/join", s.handleWebJoin)
	mux.HandleFunc("/api/web/leave", s.handleWebLeave)
	mux.HandleFunc("/api/web/sessions", s.handleWebSessions)
	mux.HandleFunc("/api/web/history", s.handleWebHistory)
	mux.HandleFunc("/api/web/send", s.handleWebSend)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
			w.Header().Set("Cache-Control", "no-store")
			w.Header().Set("X-Accel-Buffering", "no")
		}
		norm := normalizePath(r.URL.Path, s.opts.BasePath)
		if norm != r.URL.Path {
			r2 := r.Clone(r.Context())
			r2.URL.Path = norm
			r2.URL.RawPath = ""
			r = r2
		}
		mux.ServeHTTP(w, r)
	})
}

// normalizePath supports both reverse proxies that strip path prefixes (e.g. /api/host/ws)
// and reverse proxies that preserve them (e.g. /proxy/.../v1/8097/api/host/ws).
func normalizePath(rawPath, basePath string) string {
	p := rawPath
	if basePath != "" {
		bp := "/" + strings.Trim(basePath, "/")
		if p == bp || p == bp+"/" {
			return "/"
		}
		if strings.HasPrefix(p, bp+"/") {
			return strings.TrimPrefix(p, bp)
		}
	}
	if idx := strings.LastIndex(p, "/api/"); idx >= 0 {
		return p[idx:]
	}
	if p == "/health" || strings.HasSuffix(p, "/health") {
		return "/health"
	}
	if p == "/ui" || p == "/ui/" || strings.HasSuffix(p, "/ui") || strings.HasSuffix(p, "/ui/") {
		return "/ui"
	}
	return p
}

func (s *Server) handleRoot(w http.ResponseWriter, r *http.Request) {
	if strings.HasPrefix(r.URL.Path, "/api/") {
		http.NotFound(w, r)
		return
	}
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if r.URL.Query().Get("share") != "" || r.URL.Query().Get("ui") != "" {
		s.handleWebUI(w, r)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"service": "herdr-share-relay",
		"version": proto.Version,
		"ws":      true,
		"ui":      true,
	})
}

func randomID(prefix string, nBytes int) string {
	b := make([]byte, nBytes)
	_, _ = rand.Read(b)
	return prefix + hex.EncodeToString(b)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func readJSONBody(r *http.Request, out any) error {
	defer r.Body.Close()
	data, err := io.ReadAll(io.LimitReader(r.Body, maxBodyBytes))
	if err != nil {
		return err
	}
	return json.Unmarshal(data, out)
}

func estimateWireFramesBytes(frames []proto.WireFrame) int {
	total := 32
	for _, f := range frames {
		total += 24 + len(f.B64)
	}
	return total
}

func (s *Server) checkAdmin(r *http.Request) bool {
	if s.opts.AdminSecret == "" {
		return true
	}
	return r.Header.Get("X-Relay-Secret") == s.opts.AdminSecret
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "version": proto.Version, "ws": true})
}

func (s *Server) handleCreateShare(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !s.checkAdmin(r) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	var req proto.CreateShareRequest
	if err := readJSONBody(r, &req); err != nil {
		http.Error(w, "invalid json: "+err.Error(), http.StatusBadRequest)
		return
	}
	if req.Mode == "" {
		req.Mode = proto.ModeControl
	}
	sh := &shareState{
		id:           randomID("s_", 8),
		label:        req.Label,
		spaceName:    req.SpaceName,
		mode:         req.Mode,
		hostSecret:   randomID("hs_", 16),
		guestToken:   randomID("gt_", 16),
		lastHostSeen: time.Now(),
		hostNotify:   make(chan struct{}),
		guests:       make(map[string]*guestMailbox),
	}
	s.mu.Lock()
	s.shares[sh.id] = sh
	s.mu.Unlock()

	writeJSON(w, http.StatusOK, proto.CreateShareResponse{
		ShareID:    sh.id,
		HostSecret: sh.hostSecret,
		GuestToken: sh.guestToken,
	})
}

func (s *Server) getShare(id string) *shareState {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.shares[id]
}

// deliverToHostLocked delivers a binary HostWSPacket directly over Host WS if attached,
// or falls back to the HTTP long-poll mailbox.
func (sh *shareState) deliverHostEventLocked(ev proto.HostInboundEvent, rawBinPayload []byte, maxBytes int) {
	if sh.closed {
		return
	}
	if sh.hostWSSend != nil {
		var pkt []byte
		switch ev.Type {
		case "guest_join":
			pkt = proto.EncodeHostWSPacket(proto.WSPktGuestJoin, ev.GuestID, []byte(ev.Name))
		case "guest_leave":
			pkt = proto.EncodeHostWSPacket(proto.WSPktGuestLeave, ev.GuestID, nil)
		case "guest_frames":
			if len(rawBinPayload) == 0 && len(ev.Frames) > 0 {
				frames := make([]proto.Frame, 0, len(ev.Frames))
				for _, wf := range ev.Frames {
					if f, err := wf.ToFrame(); err == nil {
						frames = append(frames, f)
					}
				}
				rawBinPayload = proto.EncodeBinaryFrames(frames)
			}
			pkt = proto.EncodeHostWSPacket(proto.WSPktFrames, ev.GuestID, rawBinPayload)
		}
		if len(pkt) > 0 {
			select {
			case sh.hostWSSend <- pkt:
				return
			default:
				// If WS queue is full, fall through to HTTP queue / drop.
			}
		}
	}

	if ev.Type == "guest_frames" && len(ev.Frames) == 0 && len(rawBinPayload) > 0 {
		if frames, err := proto.DecodeBinaryFrames(rawBinPayload); err == nil {
			wf := make([]proto.WireFrame, 0, len(frames))
			for _, f := range frames {
				wf = append(wf, proto.ToWireFrame(f))
			}
			ev.Frames = wf
		}
	}

	sh.hostSeq++
	ev.Seq = sh.hostSeq
	sz := 64 + estimateWireFramesBytes(ev.Frames)
	sh.hostQueue = append(sh.hostQueue, hostQueueItem{ev: ev, bytes: sz})
	sh.hostBytes += sz
	for sh.hostBytes > maxBytes && len(sh.hostQueue) > 1 {
		sh.hostBytes -= sh.hostQueue[0].bytes
		sh.hostQueue = sh.hostQueue[1:]
	}
	close(sh.hostNotify)
	sh.hostNotify = make(chan struct{})
}

// deliverToGuestLocked delivers frames directly over Guest WS if attached,
// or falls back to the HTTP long-poll mailbox. Returns false if guest was evicted due to overflow.
func (sh *shareState) deliverToGuestLocked(g *guestMailbox, rawBin []byte, wireFrames []proto.WireFrame, maxGuestBytes, maxHostBytes int) bool {
	if g.closed {
		return false
	}
	if g.isWeb {
		sh.dispatchWebRPCRepliesLocked(g, rawBin, wireFrames)
		return true
	}
	if g.wsSend != nil {
		if len(rawBin) == 0 && len(wireFrames) > 0 {
			frames := make([]proto.Frame, 0, len(wireFrames))
			for _, wf := range wireFrames {
				if f, err := wf.ToFrame(); err == nil {
					frames = append(frames, f)
				}
			}
			rawBin = proto.EncodeBinaryFrames(frames)
		}
		if len(rawBin) > 0 {
			select {
			case g.wsSend <- rawBin:
				return true
			default:
				// Slow WS guest overflow: evict guest so host never stalls.
				sh.evictGuestLocked(g, maxHostBytes)
				return false
			}
		}
		return true
	}

	if len(wireFrames) == 0 && len(rawBin) > 0 {
		frames, err := proto.DecodeBinaryFrames(rawBin)
		if err != nil || len(frames) == 0 {
			return true
		}
		wireFrames = make([]proto.WireFrame, 0, len(frames))
		for _, f := range frames {
			wireFrames = append(wireFrames, proto.ToWireFrame(f))
		}
	}
	if len(wireFrames) == 0 {
		return true
	}

	g.seq++
	sz := estimateWireFramesBytes(wireFrames)
	g.queue = append(g.queue, guestQueueItem{
		batch: proto.GuestOutboundBatch{Seq: g.seq, Frames: wireFrames},
		bytes: sz,
	})
	g.bytes += sz
	if g.bytes > maxGuestBytes {
		sh.evictGuestLocked(g, maxHostBytes)
		return false
	}
	close(g.notify)
	g.notify = make(chan struct{})
	return true
}

func (sh *shareState) evictGuestLocked(g *guestMailbox, maxHostBytes int) {
	if g.closed {
		return
	}
	g.closed = true
	close(g.notify)
	g.closeRPCWaitersLocked()
	if g.ws != nil {
		_ = g.ws.Close()
		g.ws = nil
	}
	if g.wsSend != nil {
		close(g.wsSend)
		g.wsSend = nil
	}
	delete(sh.guests, g.id)
	sh.deliverHostEventLocked(proto.HostInboundEvent{
		Type:    "guest_leave",
		GuestID: g.id,
	}, nil, maxHostBytes)
}

func (sh *shareState) closeAllLocked() {
	if sh.closed {
		return
	}
	sh.closed = true
	close(sh.hostNotify)
	if sh.hostWS != nil {
		_ = sh.hostWS.Close()
		sh.hostWS = nil
	}
	if sh.hostWSSend != nil {
		close(sh.hostWSSend)
		sh.hostWSSend = nil
	}
	for _, g := range sh.guests {
		if !g.closed {
			g.closed = true
			close(g.notify)
			g.closeRPCWaitersLocked()
			if g.ws != nil {
				_ = g.ws.Close()
				g.ws = nil
			}
			if g.wsSend != nil {
				close(g.wsSend)
				g.wsSend = nil
			}
		}
	}
	sh.guests = map[string]*guestMailbox{}
}

// --- WebSocket Endpoints (Preferred Low-Latency Binary Path) ---

func (s *Server) handleHostWS(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	shareID := r.URL.Query().Get("share_id")
	sh := s.getShare(shareID)
	if sh == nil {
		http.Error(w, "share gone", http.StatusGone)
		return
	}
	if r.Header.Get("X-Host-Secret") != sh.hostSecret {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}

	ws, err := proto.UpgradeWS(w, r)
	if err != nil {
		return
	}

	sendCh := make(chan []byte, wsSendQueueCap)

	sh.mu.Lock()
	if sh.closed {
		sh.mu.Unlock()
		_ = ws.Close()
		return
	}
	// Replace any previous host WS cleanly.
	if sh.hostWS != nil {
		_ = sh.hostWS.Close()
	}
	if sh.hostWSSend != nil {
		close(sh.hostWSSend)
	}
	sh.hostWS = ws
	sh.hostWSSend = sendCh
	sh.lastHostSeen = time.Now()

	// Drain any queued HTTP host events immediately into the new WS channel.
	var backlog [][]byte
	for _, item := range sh.hostQueue {
		ev := item.ev
		switch ev.Type {
		case "guest_join":
			backlog = append(backlog, proto.EncodeHostWSPacket(proto.WSPktGuestJoin, ev.GuestID, []byte(ev.Name)))
		case "guest_leave":
			backlog = append(backlog, proto.EncodeHostWSPacket(proto.WSPktGuestLeave, ev.GuestID, nil))
		case "guest_frames":
			frames := make([]proto.Frame, 0, len(ev.Frames))
			for _, wf := range ev.Frames {
				if f, err := wf.ToFrame(); err == nil {
					frames = append(frames, f)
				}
			}
			if len(frames) > 0 {
				backlog = append(backlog, proto.EncodeHostWSPacket(proto.WSPktFrames, ev.GuestID, proto.EncodeBinaryFrames(frames)))
			}
		}
	}
	sh.hostQueue = nil
	sh.hostBytes = 0
	sh.mu.Unlock()

	defer func() {
		sh.mu.Lock()
		if sh.hostWS == ws {
			sh.hostWS = nil
			if sh.hostWSSend == sendCh {
				close(sendCh)
				sh.hostWSSend = nil
			}
		}
		sh.mu.Unlock()
		_ = ws.Close()
	}()

	// Writer + Ping keepalive goroutine.
	go func() {
		for _, pkt := range backlog {
			if err := ws.WriteBinary(pkt); err != nil {
				_ = ws.Close()
				return
			}
		}
		ping := time.NewTicker(wsPingInterval)
		defer ping.Stop()
		for {
			select {
			case pkt, ok := <-sendCh:
				if !ok {
					return
				}
				if err := ws.WriteBinary(pkt); err != nil {
					_ = ws.Close()
					return
				}
			case <-ping.C:
				if err := ws.WritePing(nil); err != nil {
					_ = ws.Close()
					return
				}
				sh.mu.Lock()
				sh.lastHostSeen = time.Now()
				sh.mu.Unlock()
			case <-s.stopCh:
				_ = ws.Close()
				return
			}
		}
	}()

	// Reader loop: Host -> Guest binary frames.
	for {
		_ = ws.SetReadDeadline(time.Now().Add(45 * time.Second))
		_, payload, err := ws.ReadMessage()
		if err != nil {
			return
		}
		pktType, guestID, data, err := proto.DecodeHostWSPacket(payload)
		if err != nil || pktType != proto.WSPktFrames {
			continue
		}
		sh.mu.Lock()
		sh.lastHostSeen = time.Now()
		if g, ok := sh.guests[guestID]; ok && !g.closed {
			sh.deliverToGuestLocked(g, data, nil, s.opts.MaxGuestBytes, s.opts.MaxHostBytes)
		}
		sh.mu.Unlock()
	}
}

func (s *Server) handleGuestWS(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	q := r.URL.Query()
	sh := s.getShare(q.Get("share_id"))
	if sh == nil {
		http.Error(w, "share gone", http.StatusGone)
		return
	}
	guestID := q.Get("guest_id")
	guestSecret := r.Header.Get("X-Guest-Secret")

	sh.mu.Lock()
	if sh.closed {
		sh.mu.Unlock()
		http.Error(w, "share closed", http.StatusGone)
		return
	}
	g, ok := sh.guests[guestID]
	if !ok || g.closed {
		sh.mu.Unlock()
		http.Error(w, "guest disconnected", http.StatusGone)
		return
	}
	if g.secret != guestSecret {
		sh.mu.Unlock()
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	sh.mu.Unlock()

	ws, err := proto.UpgradeWS(w, r)
	if err != nil {
		return
	}

	sendCh := make(chan []byte, wsSendQueueCap)

	sh.mu.Lock()
	if sh.closed || g.closed {
		sh.mu.Unlock()
		_ = ws.Close()
		return
	}
	if g.ws != nil {
		_ = g.ws.Close()
	}
	if g.wsSend != nil {
		close(g.wsSend)
	}
	g.ws = ws
	g.wsSend = sendCh
	g.lastSeen = time.Now()

	var backlog [][]byte
	for _, item := range g.queue {
		frames := make([]proto.Frame, 0, len(item.batch.Frames))
		for _, wf := range item.batch.Frames {
			if f, err := wf.ToFrame(); err == nil {
				frames = append(frames, f)
			}
		}
		if len(frames) > 0 {
			backlog = append(backlog, proto.EncodeBinaryFrames(frames))
		}
	}
	g.queue = nil
	g.bytes = 0
	sh.mu.Unlock()

	defer func() {
		sh.mu.Lock()
		if g.ws == ws {
			g.ws = nil
			if g.wsSend == sendCh {
				close(sendCh)
				g.wsSend = nil
			}
		}
		sh.mu.Unlock()
		_ = ws.Close()
	}()

	// Writer + Ping keepalive goroutine.
	go func() {
		for _, pkt := range backlog {
			if err := ws.WriteBinary(pkt); err != nil {
				_ = ws.Close()
				return
			}
		}
		ping := time.NewTicker(wsPingInterval)
		defer ping.Stop()
		for {
			select {
			case pkt, ok := <-sendCh:
				if !ok {
					return
				}
				if err := ws.WriteBinary(pkt); err != nil {
					_ = ws.Close()
					return
				}
			case <-ping.C:
				if err := ws.WritePing(nil); err != nil {
					_ = ws.Close()
					return
				}
				sh.mu.Lock()
				g.lastSeen = time.Now()
				sh.mu.Unlock()
			case <-s.stopCh:
				_ = ws.Close()
				return
			}
		}
	}()

	// Reader loop: Guest -> Host binary frames.
	for {
		_ = ws.SetReadDeadline(time.Now().Add(45 * time.Second))
		_, payload, err := ws.ReadMessage()
		if err != nil {
			return
		}
		if len(payload) == 0 {
			continue
		}
		sh.mu.Lock()
		if sh.closed || g.closed {
			sh.mu.Unlock()
			return
		}
		g.lastSeen = time.Now()
		sh.deliverHostEventLocked(proto.HostInboundEvent{
			Type:    "guest_frames",
			GuestID: g.id,
		}, payload, s.opts.MaxHostBytes)
		sh.mu.Unlock()
	}
}

// --- Pure HTTP GET / POST Endpoints (Management + Universal Fallback) ---

func (s *Server) handleRevokeShare(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req proto.RevokeShareRequest
	if err := readJSONBody(r, &req); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	sh := s.getShare(req.ShareID)
	if sh == nil {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		return
	}
	if r.Header.Get("X-Host-Secret") != sh.hostSecret {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}

	sh.mu.Lock()
	if req.GuestID == "" {
		sh.closeAllLocked()
		sh.mu.Unlock()
		s.mu.Lock()
		delete(s.shares, sh.id)
		s.mu.Unlock()
	} else {
		if g, ok := sh.guests[req.GuestID]; ok {
			sh.evictGuestLocked(g, s.opts.MaxHostBytes)
		}
		sh.mu.Unlock()
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleShareStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	shareID := r.URL.Query().Get("share_id")
	sh := s.getShare(shareID)
	if sh == nil {
		http.Error(w, "share not found", http.StatusGone)
		return
	}
	if r.Header.Get("X-Host-Secret") != sh.hostSecret {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}

	sh.mu.Lock()
	guests := make([]proto.GuestSummary, 0, len(sh.guests))
	for _, g := range sh.guests {
		guests = append(guests, proto.GuestSummary{
			GuestID:     g.id,
			Name:        g.name,
			ConnectedAt: g.connectedAt.UnixMilli(),
			LastSeen:    g.lastSeen.UnixMilli(),
		})
	}
	resp := proto.ShareStatusResponse{
		ShareID:   sh.id,
		Label:     sh.label,
		SpaceName: sh.spaceName,
		Mode:      sh.mode,
		Active:    !sh.closed,
		Guests:    guests,
	}
	sh.mu.Unlock()
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleHostPush(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req proto.HostPushRequest
	if err := readJSONBody(r, &req); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	sh := s.getShare(req.ShareID)
	if sh == nil {
		http.Error(w, "share gone", http.StatusGone)
		return
	}
	if r.Header.Get("X-Host-Secret") != sh.hostSecret {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}

	now := time.Now()
	sh.mu.Lock()
	if sh.closed {
		sh.mu.Unlock()
		http.Error(w, "share closed", http.StatusGone)
		return
	}
	sh.lastHostSeen = now
	for _, msg := range req.Messages {
		if len(msg.Frames) == 0 {
			continue
		}
		g, ok := sh.guests[msg.GuestID]
		if !ok || g.closed {
			continue
		}
		sh.deliverToGuestLocked(g, nil, msg.Frames, s.opts.MaxGuestBytes, s.opts.MaxHostBytes)
	}
	sh.mu.Unlock()
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleHostPoll(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	q := r.URL.Query()
	sh := s.getShare(q.Get("share_id"))
	if sh == nil {
		http.Error(w, "share gone", http.StatusGone)
		return
	}
	if r.Header.Get("X-Host-Secret") != sh.hostSecret {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	after, _ := strconv.ParseUint(q.Get("after"), 10, 64)
	waitSec := s.clampWait(q.Get("wait"))

	deadline := time.NewTimer(time.Duration(waitSec) * time.Second)
	defer deadline.Stop()

	for {
		sh.mu.Lock()
		sh.lastHostSeen = time.Now()
		if sh.closed {
			sh.mu.Unlock()
			http.Error(w, "share closed", http.StatusGone)
			return
		}
		sh.pruneHostLocked(after)
		events := make([]proto.HostInboundEvent, 0, len(sh.hostQueue))
		for _, item := range sh.hostQueue {
			if item.ev.Seq > after {
				events = append(events, item.ev)
			}
		}
		curSeq := sh.hostSeq
		notify := sh.hostNotify
		sh.mu.Unlock()

		if len(events) > 0 {
			writeJSON(w, http.StatusOK, proto.HostPollResponse{Seq: curSeq, Events: events})
			return
		}

		select {
		case <-notify:
		case <-deadline.C:
			writeJSON(w, http.StatusOK, proto.HostPollResponse{Seq: curSeq, Events: []proto.HostInboundEvent{}})
			return
		case <-r.Context().Done():
			return
		case <-s.stopCh:
			http.Error(w, "relay stopping", http.StatusGone)
			return
		}
	}
}

func (sh *shareState) pruneHostLocked(acked uint64) {
	drop := 0
	for drop < len(sh.hostQueue) && sh.hostQueue[drop].ev.Seq <= acked {
		sh.hostBytes -= sh.hostQueue[drop].bytes
		drop++
	}
	if drop > 0 {
		sh.hostQueue = append([]hostQueueItem(nil), sh.hostQueue[drop:]...)
	}
}

func (g *guestMailbox) pruneLocked(acked uint64) {
	drop := 0
	for drop < len(g.queue) && g.queue[drop].batch.Seq <= acked {
		g.bytes -= g.queue[drop].bytes
		drop++
	}
	if drop > 0 {
		g.queue = append([]guestQueueItem(nil), g.queue[drop:]...)
	}
}

func (s *Server) handleGuestJoin(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req proto.GuestJoinRequest
	if err := readJSONBody(r, &req); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	sh := s.getShare(req.ShareID)
	if sh == nil {
		http.Error(w, "share not found", http.StatusGone)
		return
	}
	if req.Token != sh.guestToken {
		http.Error(w, "invalid token", http.StatusUnauthorized)
		return
	}
	name := strings.TrimSpace(req.Name)
	if name == "" {
		name = "guest"
	}

	now := time.Now()
	g := &guestMailbox{
		id:          randomID("g_", 6),
		secret:      randomID("gs_", 16),
		name:        name,
		connectedAt: now,
		lastSeen:    now,
		notify:      make(chan struct{}),
	}

	sh.mu.Lock()
	if sh.closed {
		sh.mu.Unlock()
		http.Error(w, "share closed", http.StatusGone)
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

func (s *Server) handleGuestLeave(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req proto.GuestLeaveRequest
	if err := readJSONBody(r, &req); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	sh := s.getShare(req.ShareID)
	if sh == nil {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		return
	}
	sh.mu.Lock()
	if g, ok := sh.guests[req.GuestID]; ok && r.Header.Get("X-Guest-Secret") == g.secret {
		sh.evictGuestLocked(g, s.opts.MaxHostBytes)
	}
	sh.mu.Unlock()
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleGuestPush(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req proto.GuestPushRequest
	if err := readJSONBody(r, &req); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	sh := s.getShare(req.ShareID)
	if sh == nil {
		http.Error(w, "share gone", http.StatusGone)
		return
	}
	sh.mu.Lock()
	if sh.closed {
		sh.mu.Unlock()
		http.Error(w, "share closed", http.StatusGone)
		return
	}
	g, ok := sh.guests[req.GuestID]
	if !ok || g.closed {
		sh.mu.Unlock()
		http.Error(w, "guest disconnected", http.StatusGone)
		return
	}
	if r.Header.Get("X-Guest-Secret") != g.secret {
		sh.mu.Unlock()
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	g.lastSeen = time.Now()
	if len(req.Frames) > 0 {
		sh.deliverHostEventLocked(proto.HostInboundEvent{
			Type:    "guest_frames",
			GuestID: g.id,
			Frames:  req.Frames,
		}, nil, s.opts.MaxHostBytes)
	}
	sh.mu.Unlock()
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleGuestPoll(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	q := r.URL.Query()
	sh := s.getShare(q.Get("share_id"))
	if sh == nil {
		http.Error(w, "share gone", http.StatusGone)
		return
	}
	guestID := q.Get("guest_id")
	guestSecret := r.Header.Get("X-Guest-Secret")
	after, _ := strconv.ParseUint(q.Get("after"), 10, 64)
	waitSec := s.clampWait(q.Get("wait"))

	deadline := time.NewTimer(time.Duration(waitSec) * time.Second)
	defer deadline.Stop()

	for {
		sh.mu.Lock()
		if sh.closed {
			sh.mu.Unlock()
			http.Error(w, "share closed", http.StatusGone)
			return
		}
		g, ok := sh.guests[guestID]
		if !ok || g.closed {
			sh.mu.Unlock()
			http.Error(w, "guest disconnected", http.StatusGone)
			return
		}
		if g.secret != guestSecret {
			sh.mu.Unlock()
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		g.lastSeen = time.Now()
		g.pruneLocked(after)
		batches := make([]proto.GuestOutboundBatch, 0, len(g.queue))
		for _, item := range g.queue {
			if item.batch.Seq > after {
				batches = append(batches, item.batch)
			}
		}
		curSeq := g.seq
		notify := g.notify
		sh.mu.Unlock()

		if len(batches) > 0 {
			writeJSON(w, http.StatusOK, proto.GuestPollResponse{Seq: curSeq, Batches: batches})
			return
		}

		select {
		case <-notify:
		case <-deadline.C:
			writeJSON(w, http.StatusOK, proto.GuestPollResponse{Seq: curSeq, Batches: []proto.GuestOutboundBatch{}})
			return
		case <-r.Context().Done():
			return
		case <-s.stopCh:
			http.Error(w, "relay stopping", http.StatusGone)
			return
		}
	}
}

func (s *Server) gcLoop() {
	ticker := time.NewTicker(10 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ticker.C:
			s.sweep()
		case <-s.stopCh:
			return
		}
	}
}

func (s *Server) sweep() {
	now := time.Now()
	s.mu.Lock()
	shares := make([]*shareState, 0, len(s.shares))
	for _, sh := range s.shares {
		shares = append(shares, sh)
	}
	s.mu.Unlock()

	var expired []string
	for _, sh := range shares {
		sh.mu.Lock()
		if sh.closed || (sh.hostWS == nil && now.Sub(sh.lastHostSeen) > s.opts.HostTTL) {
			sh.closeAllLocked()
			expired = append(expired, sh.id)
			sh.mu.Unlock()
			continue
		}
		for _, g := range sh.guests {
			ttl := s.opts.GuestTTL
			if g.isWeb && ttl < 3*time.Minute {
				ttl = 3 * time.Minute
			}
			if g.closed || (g.ws == nil && now.Sub(g.lastSeen) > ttl) {
				sh.evictGuestLocked(g, s.opts.MaxHostBytes)
			}
		}
		sh.mu.Unlock()
	}

	if len(expired) > 0 {
		s.mu.Lock()
		for _, id := range expired {
			delete(s.shares, id)
		}
		s.mu.Unlock()
	}
}

func (s *Server) clampWait(raw string) int {
	maxWait := s.opts.MaxPollWaitSec
	if maxWait <= 0 {
		maxWait = defaultMaxPollWait
	}
	n, err := strconv.Atoi(raw)
	if err != nil || n <= 0 {
		return maxWait
	}
	if n > maxWait {
		return maxWait
	}
	return n
}

func DescribeAddr(listen string) string {
	if strings.HasPrefix(listen, ":") {
		return fmt.Sprintf("http://127.0.0.1%s", listen)
	}
	if strings.HasPrefix(listen, "0.0.0.0:") {
		return fmt.Sprintf("http://127.0.0.1:%s", strings.TrimPrefix(listen, "0.0.0.0:"))
	}
	return "http://" + listen
}
