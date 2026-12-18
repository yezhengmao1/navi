package host

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/url"
	"os"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"herdr-share/internal/hcclient"
	"herdr-share/internal/proto"
)

// Options configures a Scoped Share Host.
type Options struct {
	HCBin       string
	RelayURL    string
	RelaySecret string
	Machine     string   // "" for local machine, or SSH machine name e.g. "dev-box"
	SpaceQuery  string   // space ID (with or without machine/ prefix) or exact space name e.g. "操作"
	Terminals   []string // optional subset of terminal IDs to expose (with or without machine/ prefix); empty => whole Space
	Label       string
	Mode        string // "view", "control", "full"
	EscapeGuard bool   // strip Ctrl+C (0x03), Ctrl+D (0x04), Ctrl+Z (0x1a) in control mode
}

// StartedInfo describes the live share returned once registered on the relay.
type StartedInfo struct {
	ShareID    string
	HostSecret string
	GuestToken string
	SpaceID    string
	SpaceName  string
	Machine    string
	Terminals  []string
	Mode       string
}

// Host connects to local `hc connect`, enforces strict Space-scoped isolation,
// and bridges virtual guest sessions over pure HTTP GET/POST to the Relay.
type Host struct {
	opts  Options
	relay *proto.RelayClient
	hc    *hcclient.Client

	info StartedInfo

	mu               sync.RWMutex
	spaceID          string
	spaceName        string
	filteredDoc      json.RawMessage
	docVersion       uint64
	allowedTerminals map[string]struct{}       // unqualified terminal IDs (e.g. "t12")
	pinnedTerminals  map[string]struct{}       // if non-empty, restricts share to this explicit subset
	terminals        map[string]map[string]any // unqualified ID -> sanitized terminal record
	piSessionPath    map[string]string         // unqualified ID -> resolved Pi JSONL path

	sendMu sync.Mutex // serializes terminal.send calls across concurrent guests

	guestsMu sync.Mutex
	guests   map[string]*guestSession

	eventSeq atomic.Uint64

	outMu    sync.Mutex
	outQueue map[string][]proto.Frame
	outBytes int
	outWake  chan struct{}
	activeWS *proto.WSConn
}

type guestSession struct {
	id         string
	name       string
	nextChanID atomic.Uint32

	mu         sync.Mutex
	closed     bool
	eventCh    uint32
	subscribed bool
	attached   map[uint32]*attachedBridge // guestCh -> upstream attach
}

type attachedBridge struct {
	guestCh    uint32
	upstreamCh uint32
	termID     string
	stop       chan struct{}
}

// Start connects to hc, resolves the target space, creates the share on the relay,
// and starts background sync loops. Call Run(ctx) to keep serving until ctx is cancelled.
func Start(ctx context.Context, opts Options) (*Host, StartedInfo, error) {
	if opts.Mode == "" {
		opts.Mode = proto.ModeControl
	}
	if opts.Mode == proto.ModeControl {
		// Default escape guard on in control mode unless explicitly turned off by ModeFull.
		opts.EscapeGuard = true
	}
	if opts.Mode == proto.ModeFull {
		opts.EscapeGuard = false
	}

	client, err := hcclient.Connect(opts.HCBin)
	if err != nil {
		return nil, StartedInfo{}, fmt.Errorf("connect local hc: %w", err)
	}

	pinned := make(map[string]struct{})
	for _, rawT := range opts.Terminals {
		t := strings.TrimSpace(rawT)
		if t == "" {
			continue
		}
		if opts.Machine != "" {
			t = strings.TrimPrefix(t, opts.Machine+"/")
		}
		pinned[t] = struct{}{}
	}

	h := &Host{
		opts:             opts,
		relay:            proto.NewRelayClient(opts.RelayURL, opts.RelaySecret),
		hc:               client,
		allowedTerminals: make(map[string]struct{}),
		pinnedTerminals:  pinned,
		terminals:        make(map[string]map[string]any),
		piSessionPath:    make(map[string]string),
		guests:           make(map[string]*guestSession),
		outQueue:         make(map[string][]proto.Frame),
		outWake:          make(chan struct{}, 1),
	}

	if err := h.refreshDocument(ctx); err != nil {
		_ = client.Close()
		return nil, StartedInfo{}, err
	}

	label := strings.TrimSpace(opts.Label)
	if label == "" {
		label = h.spaceName
		if label == "" {
			label = h.spaceID
		}
	}

	created, err := h.relay.CreateShare(ctx, proto.CreateShareRequest{
		Label:     label,
		SpaceName: h.spaceName,
		Mode:      opts.Mode,
		Machine:   opts.Machine,
	})
	if err != nil {
		_ = client.Close()
		return nil, StartedInfo{}, fmt.Errorf("create share on relay: %w", err)
	}

	var pinnedList []string
	for id := range h.pinnedTerminals {
		pinnedList = append(pinnedList, id)
	}
	sort.Strings(pinnedList)

	h.info = StartedInfo{
		ShareID:    created.ShareID,
		HostSecret: created.HostSecret,
		GuestToken: created.GuestToken,
		SpaceID:    h.spaceID,
		SpaceName:  h.spaceName,
		Machine:    opts.Machine,
		Terminals:  pinnedList,
		Mode:       opts.Mode,
	}

	if err := h.startUpstreamEvents(ctx); err != nil {
		_ = h.relay.RevokeShare(context.Background(), created.HostSecret, proto.RevokeShareRequest{ShareID: created.ShareID})
		_ = client.Close()
		return nil, StartedInfo{}, err
	}

	return h, h.info, nil
}

// Run serves guests over binary WebSocket (preferred) with automatic fallback to
// pure HTTP GET/POST long-polling if the relay/proxy blocks WebSocket upgrades.
func (h *Host) Run(ctx context.Context) error {
	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	defer func() {
		h.cleanupAllGuests()
		revokeCtx, revokeCancel := context.WithTimeout(context.Background(), 3*time.Second)
		_ = h.relay.RevokeShare(revokeCtx, h.info.HostSecret, proto.RevokeShareRequest{ShareID: h.info.ShareID})
		revokeCancel()
		_ = h.hc.Close()
	}()

	go h.pushLoop(runCtx)

	if os.Getenv("HERDR_FORCE_HTTP") != "1" {
		if gone, err := h.tryWSLoop(runCtx); gone || runCtx.Err() != nil {
			return nil
		} else if err != nil {
			log.Printf("[host] WebSocket unavailable (%v), falling back to HTTP GET/POST", err)
		}
	}

	return h.runHTTPPollLoop(runCtx)
}

func (h *Host) tryWSLoop(ctx context.Context) (bool, error) {
	q := url.Values{"share_id": {h.info.ShareID}}
	wsURL := h.relay.WSURL("/api/host/ws?" + q.Encode())
	headers := map[string]string{"X-Host-Secret": h.info.HostSecret}

	everConnected := false
	backoff := 300 * time.Millisecond
	for {
		select {
		case <-ctx.Done():
			return false, nil
		case <-h.hc.Done():
			return false, errors.New("lost connection to local hc")
		default:
		}

		ws, err := proto.DialWS(ctx, wsURL, headers)
		if err != nil {
			if errors.Is(err, proto.ErrGone) {
				return true, nil
			}
			if !everConnected {
				// First handshake rejected (e.g. proxy blocks WS) -> fall back cleanly to HTTP!
				return false, err
			}
			log.Printf("[host] WS reconnect error: %v (retrying in %v)", err, backoff)
			select {
			case <-time.After(backoff):
			case <-ctx.Done():
				return false, nil
			}
			if backoff < 5*time.Second {
				backoff *= 2
			}
			continue
		}

		everConnected = true
		backoff = 300 * time.Millisecond
		log.Printf("[host] connected to relay via binary WebSocket")

		h.outMu.Lock()
		h.activeWS = ws
		h.outMu.Unlock()
		// Flush anything waiting in outQueue immediately over WS.
		select {
		case h.outWake <- struct{}{}:
		default:
		}

		pingDone := make(chan struct{})
		go func() {
			ticker := time.NewTicker(15 * time.Second)
			defer ticker.Stop()
			for {
				select {
				case <-ticker.C:
					if err := ws.WritePing(nil); err != nil {
						_ = ws.Close()
						return
					}
				case <-pingDone:
					return
				case <-ctx.Done():
					_ = ws.Close()
					return
				case <-h.hc.Done():
					_ = ws.Close()
					return
				}
			}
		}()

		for {
			_ = ws.SetReadDeadline(time.Now().Add(45 * time.Second))
			_, payload, rerr := ws.ReadMessage()
			if rerr != nil {
				break
			}
			pktType, guestID, data, derr := proto.DecodeHostWSPacket(payload)
			if derr != nil {
				continue
			}
			switch pktType {
			case proto.WSPktGuestJoin:
				h.handleRelayEvent(ctx, proto.HostInboundEvent{Type: "guest_join", GuestID: guestID, Name: string(data)})
			case proto.WSPktGuestLeave:
				h.handleRelayEvent(ctx, proto.HostInboundEvent{Type: "guest_leave", GuestID: guestID})
			case proto.WSPktFrames:
				frames, ferr := proto.DecodeBinaryFrames(data)
				if ferr != nil {
					continue
				}
				h.handleGuestBinaryFrames(ctx, guestID, frames)
			}
		}

		close(pingDone)
		h.outMu.Lock()
		if h.activeWS == ws {
			h.activeWS = nil
		}
		h.outMu.Unlock()
		_ = ws.Close()

		// Quick status check: if share was revoked, exit cleanly instead of reconnecting.
		stCtx, stCancel := context.WithTimeout(ctx, 3*time.Second)
		_, stErr := h.relay.ShareStatus(stCtx, h.info.HostSecret, h.info.ShareID)
		stCancel()
		if errors.Is(stErr, proto.ErrGone) {
			return true, nil
		}
	}
}

func (h *Host) runHTTPPollLoop(ctx context.Context) error {
	var after uint64
	backoff := 300 * time.Millisecond
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-h.hc.Done():
			return errors.New("lost connection to local hc")
		default:
		}

		resp, err := h.relay.HostPoll(ctx, h.info.HostSecret, h.info.ShareID, after, 15)
		if err != nil {
			if errors.Is(err, proto.ErrGone) {
				return nil
			}
			if ctx.Err() != nil {
				return nil
			}
			log.Printf("[host] poll error: %v (retrying in %v)", err, backoff)
			select {
			case <-time.After(backoff):
			case <-ctx.Done():
				return nil
			}
			if backoff < 5*time.Second {
				backoff *= 2
			}
			continue
		}
		backoff = 300 * time.Millisecond
		if resp.Seq > after {
			after = resp.Seq
		}
		for _, ev := range resp.Events {
			h.handleRelayEvent(ctx, ev)
		}
	}
}

func (h *Host) qualify(localID string) string {
	if h.opts.Machine == "" {
		return localID
	}
	return h.opts.Machine + "/" + localID
}

func (h *Host) unqualify(addr string) (string, bool) {
	if h.opts.Machine == "" {
		if strings.Contains(addr, "/") {
			return "", false
		}
		return addr, true
	}
	prefix := h.opts.Machine + "/"
	if !strings.HasPrefix(addr, prefix) {
		return "", false
	}
	return strings.TrimPrefix(addr, prefix), true
}

func (h *Host) refreshDocument(ctx context.Context) error {
	params := map[string]any{"name": "herdr-app"}
	if h.opts.Machine != "" {
		params["on"] = h.opts.Machine
	}
	raw, rpcErr, err := h.hc.Call(ctx, "doc.get", params)
	if err != nil {
		return fmt.Errorf("doc.get: %w", err)
	}
	if rpcErr != nil {
		return fmt.Errorf("doc.get rpc error: %s", rpcErr.Message)
	}

	var docResp struct {
		Version uint64          `json:"version"`
		Value   json.RawMessage `json:"value"`
	}
	if err := json.Unmarshal(raw, &docResp); err != nil {
		return fmt.Errorf("decode doc.get: %w", err)
	}
	if len(docResp.Value) == 0 || string(docResp.Value) == "null" {
		return fmt.Errorf("no herdr-app layout document found on machine %q", h.opts.Machine)
	}

	var doc struct {
		Spaces []map[string]any `json:"spaces"`
	}
	if err := json.Unmarshal(docResp.Value, &doc); err != nil {
		return fmt.Errorf("decode layout document: %w", err)
	}

	query := strings.TrimSpace(h.opts.SpaceQuery)
	if h.opts.Machine != "" {
		query = strings.TrimPrefix(query, h.opts.Machine+"/")
	}

	var matched map[string]any
	for _, sp := range doc.Spaces {
		id, _ := sp["id"].(string)
		name, _ := sp["name"].(string)
		if h.spaceID != "" && id == h.spaceID {
			matched = sp
			break
		}
		if query != "" && (id == query || name == query) {
			matched = sp
			break
		}
	}
	if matched == nil && query == "" && len(doc.Spaces) > 0 {
		matched = doc.Spaces[0]
	}
	if matched == nil {
		var available []string
		for _, sp := range doc.Spaces {
			id, _ := sp["id"].(string)
			name, _ := sp["name"].(string)
			available = append(available, fmt.Sprintf("%s(%s)", name, id))
		}
		return fmt.Errorf("space %q not found on machine %q; available: %s", h.opts.SpaceQuery, h.opts.Machine, strings.Join(available, ", "))
	}

	allowed := make(map[string]struct{})
	collectTerminals(matched, allowed)
	docSpace := matched
	if len(h.pinnedTerminals) > 0 {
		// Restrict strictly to the explicit session subset selected by the host.
		subset := make(map[string]struct{}, len(h.pinnedTerminals))
		for id := range h.pinnedTerminals {
			subset[id] = struct{}{}
		}
		allowed = subset
		docSpace = pruneSpaceToAllowed(matched, allowed)
	}

	filtered, err := json.Marshal(map[string]any{"spaces": []any{docSpace}})
	if err != nil {
		return err
	}

	spID, _ := matched["id"].(string)
	spName, _ := matched["name"].(string)
	if spName == "" {
		if folder, _ := matched["folder"].(string); folder != "" {
			parts := strings.Split(strings.TrimRight(folder, "/\\"), "/")
			spName = parts[len(parts)-1]
		}
		if spName == "" {
			spName = spID
		}
	}

	h.mu.Lock()
	h.spaceID = spID
	h.spaceName = spName
	h.filteredDoc = filtered
	h.docVersion = docResp.Version
	h.allowedTerminals = allowed
	// Prune cached terminals no longer in the allowed set.
	for id := range h.terminals {
		if _, ok := allowed[id]; !ok {
			delete(h.terminals, id)
		}
	}
	h.mu.Unlock()
	return nil
}

// collectTerminals recursively walks a SharedSpace JSON tree to find every terminal address.
func collectTerminals(v any, out map[string]struct{}) {
	switch x := v.(type) {
	case map[string]any:
		if t, ok := x["terminal"].(string); ok && t != "" {
			out[t] = struct{}{}
		}
		for _, child := range x {
			collectTerminals(child, out)
		}
	case []any:
		for _, item := range x {
			collectTerminals(item, out)
		}
	}
}

// pruneSpaceToAllowed filters a Space layout tree so only explicitly allowed terminals remain visible.
func pruneSpaceToAllowed(space map[string]any, allowed map[string]struct{}) map[string]any {
	cp := cloneMap(space)
	tabs, _ := cp["tabs"].([]any)
	var keptTabs []any
	for _, rawTab := range tabs {
		tab, ok := rawTab.(map[string]any)
		if !ok {
			continue
		}
		prunedRoot := pruneLayoutNode(tab["root"], allowed)
		if prunedRoot == nil {
			continue
		}
		tab["root"] = prunedRoot
		keptTabs = append(keptTabs, tab)
	}
	if len(keptTabs) > 0 {
		cp["tabs"] = keptTabs
	}
	return cp
}

func pruneLayoutNode(node any, allowed map[string]struct{}) any {
	m, ok := node.(map[string]any)
	if !ok {
		return nil
	}
	if content, ok := m["content"].(map[string]any); ok {
		if t, ok := content["terminal"].(string); ok && t != "" {
			if _, keep := allowed[t]; keep {
				return m
			}
			return nil
		}
		return nil
	}
	children, ok := m["children"].([]any)
	if !ok {
		return nil
	}
	var kept []any
	for _, c := range children {
		if p := pruneLayoutNode(c, allowed); p != nil {
			kept = append(kept, p)
		}
	}
	if len(kept) == 0 {
		return nil
	}
	if len(kept) == 1 {
		return kept[0]
	}
	m["children"] = kept
	return m
}

func (h *Host) sanitizeTerminal(raw map[string]any, allowed map[string]struct{}) (string, map[string]any, bool) {
	addr, _ := raw["address"].(string)
	localID, ok := h.unqualify(addr)
	if !ok {
		return "", nil, false
	}
	if _, ok := allowed[localID]; !ok {
		return "", nil, false
	}
	cp := make(map[string]any, len(raw))
	for k, v := range raw {
		cp[k] = v
	}
	cp["address"] = localID
	// Sanitize parent so non-allowed terminals are never referenced.
	if p, ok := cp["parent"].(string); ok && p != "" {
		if pLocal, ok := h.unqualify(p); ok {
			if _, ok := allowed[pLocal]; ok {
				cp["parent"] = pLocal
			} else {
				cp["parent"] = nil
			}
		} else {
			cp["parent"] = nil
		}
	}
	return localID, cp, true
}

func (h *Host) startUpstreamEvents(ctx context.Context) error {
	raw, rpcErr, err := h.hc.Call(ctx, "events.subscribe", map[string]any{})
	if err != nil {
		return fmt.Errorf("upstream events.subscribe: %w", err)
	}
	if rpcErr != nil {
		return fmt.Errorf("upstream events.subscribe rpc error: %s", rpcErr.Message)
	}
	var snap struct {
		Channel   uint32           `json:"channel"`
		Seq       uint64           `json:"seq"`
		Terminals []map[string]any `json:"terminals"`
	}
	if err := json.Unmarshal(raw, &snap); err != nil {
		return fmt.Errorf("decode events.subscribe: %w", err)
	}

	h.mu.Lock()
	h.terminals = make(map[string]map[string]any)
	for _, t := range snap.Terminals {
		if id, cleaned, ok := h.sanitizeTerminal(t, h.allowedTerminals); ok {
			h.terminals[id] = cleaned
		}
	}
	h.mu.Unlock()

	stream := h.hc.RegisterStream(snap.Channel)
	_ = h.hc.SendCredit(snap.Channel, 1024*1024)

	go h.consumeUpstreamEvents(snap.Channel, stream)
	return nil
}

func (h *Host) consumeUpstreamEvents(channel uint32, stream <-chan hcclient.StreamEvent) {
	var pending []byte
	for ev := range stream {
		if ev.Closed || ev.Lost {
			return
		}
		if len(ev.Payload) == 0 {
			continue
		}
		_ = h.hc.SendCredit(channel, uint32(len(ev.Payload)))
		pending = append(pending, ev.Payload...)
		for {
			idx := bytes.IndexByte(pending, '\n')
			if idx < 0 {
				break
			}
			line := append([]byte(nil), pending[:idx]...)
			pending = pending[idx+1:]
			h.processUpstreamEventLine(line)
		}
	}
}

func (h *Host) processUpstreamEventLine(line []byte) {
	var msg struct {
		Method string         `json:"method"`
		Params map[string]any `json:"params"`
	}
	if err := json.Unmarshal(line, &msg); err != nil {
		return
	}

	switch msg.Method {
	case "missed":
		rawTerms, _ := msg.Params["terminals"].([]any)
		h.mu.Lock()
		h.terminals = make(map[string]map[string]any)
		for _, item := range rawTerms {
			if m, ok := item.(map[string]any); ok {
				if id, cleaned, ok := h.sanitizeTerminal(m, h.allowedTerminals); ok {
					h.terminals[id] = cleaned
				}
			}
		}
		snapshot := h.snapshotTerminalsLocked()
		h.mu.Unlock()
		h.broadcastMissed(snapshot)

	case "event":
		kind, _ := msg.Params["type"].(string)
		if kind == "doc" {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			err := h.refreshDocument(ctx)
			cancel()
			if err == nil {
				// Re-fetch live terminal list so newly added panes inside the shared space appear immediately.
				h.syncTerminalsFromList()
				h.mu.RLock()
				snapshot := h.snapshotTerminalsLocked()
				h.mu.RUnlock()
				h.broadcastMissed(snapshot)
			}
			return
		}
		termAddr, _ := msg.Params["terminal"].(string)
		localID, ok := h.unqualify(termAddr)
		if !ok {
			return
		}
		h.mu.Lock()
		_, allowed := h.allowedTerminals[localID]
		if !allowed {
			h.mu.Unlock()
			return
		}
		data, _ := msg.Params["data"].(map[string]any)
		h.applyTerminalEventLocked(kind, localID, data)
		outData := cloneMap(data)
		var syncCols, syncRows uint16
		var needSizeSync bool
		if kind == "size" && data != nil {
			c, okC := asUint16(data["cols"])
			r, okR := asUint16(data["rows"])
			if okC && okR && c > 0 && r > 0 {
				syncCols, syncRows, needSizeSync = c, r, true
			}
		} else if kind == "created" || kind == "restarted" {
			if _, cleaned, ok := h.sanitizeTerminal(outData, h.allowedTerminals); ok {
				outData = cleaned
			}
		} else if kind == "labels" {
			if rec, ok := outData["record"].(map[string]any); ok {
				if _, cleaned, ok := h.sanitizeTerminal(rec, h.allowedTerminals); ok {
					outData["record"] = cleaned
				}
			}
		}
		h.mu.Unlock()

		if needSizeSync {
			// Keep every guest's upstream attach channel aligned to the host's latest size
			// (e.g. after host zooms/unzooms a pane) so guest typing never snaps host back.
			h.syncGuestChannelSizes(localID, syncCols, syncRows)
		}

		seq := h.eventSeq.Add(1)
		outLine, err := json.Marshal(map[string]any{
			"method": "event",
			"params": map[string]any{
				"seq":      seq,
				"type":     kind,
				"terminal": localID,
				"data":     outData,
			},
		})
		if err == nil {
			outLine = append(outLine, '\n')
			h.broadcastEventBytes(outLine)
		}
	}
}

func (h *Host) syncTerminalsFromList() {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	raw, rpcErr, err := h.hc.Call(ctx, "terminal.list", map[string]any{})
	if err != nil || rpcErr != nil {
		return
	}
	var res struct {
		Terminals []map[string]any `json:"terminals"`
	}
	if err := json.Unmarshal(raw, &res); err != nil {
		return
	}
	h.mu.Lock()
	h.terminals = make(map[string]map[string]any)
	for _, t := range res.Terminals {
		if id, cleaned, ok := h.sanitizeTerminal(t, h.allowedTerminals); ok {
			h.terminals[id] = cleaned
		}
	}
	h.mu.Unlock()
}

func (h *Host) applyTerminalEventLocked(kind, localID string, data map[string]any) {
	switch kind {
	case "created", "restarted":
		if _, cleaned, ok := h.sanitizeTerminal(data, h.allowedTerminals); ok {
			h.terminals[localID] = cleaned
		}
	case "removed":
		delete(h.terminals, localID)
	case "labels":
		if rec, ok := data["record"].(map[string]any); ok {
			if _, cleaned, ok := h.sanitizeTerminal(rec, h.allowedTerminals); ok {
				h.terminals[localID] = cleaned
				return
			}
		}
		if t, ok := h.terminals[localID]; ok && data != nil {
			t["labels"] = data["labels"]
		}
	case "finished", "lost":
		if t, ok := h.terminals[localID]; ok && data != nil {
			for _, k := range []string{"reason", "exit_code", "signal", "finished_ms"} {
				if v, exists := data[k]; exists {
					t[k] = v
				}
			}
			if kind == "lost" {
				t["state"] = "live"
				t["pid"] = nil
			} else {
				t["state"] = "finished"
			}
			delete(t, "foreground")
		}
	case "status":
		if t, ok := h.terminals[localID]; ok && data != nil {
			for _, k := range []string{"status", "records", "reported"} {
				if v, exists := data[k]; exists {
					t[k] = v
				}
			}
		}
	case "turn":
		if t, ok := h.terminals[localID]; ok && data != nil {
			t["turn"] = data["turn"]
		}
	case "title":
		if t, ok := h.terminals[localID]; ok && data != nil {
			t["title"] = data["title"]
		}
	case "keep":
		if t, ok := h.terminals[localID]; ok && data != nil {
			t["keep"] = data["keep"]
		}
	case "size":
		if t, ok := h.terminals[localID]; ok && data != nil {
			t["cols"] = data["cols"]
			t["rows"] = data["rows"]
		}
	case "foreground":
		if t, ok := h.terminals[localID]; ok {
			t["foreground"] = cloneMap(data)
		}
	}
}

func (h *Host) snapshotTerminalsLocked() []map[string]any {
	out := make([]map[string]any, 0, len(h.terminals))
	for _, t := range h.terminals {
		out = append(out, cloneMap(t))
	}
	return out
}

func (h *Host) broadcastMissed(snapshot []map[string]any) {
	seq := h.eventSeq.Add(1)
	line, err := json.Marshal(map[string]any{
		"method": "missed",
		"params": map[string]any{
			"seq":       seq,
			"terminals": snapshot,
		},
	})
	if err != nil {
		return
	}
	line = append(line, '\n')
	h.broadcastEventBytes(line)
}

func (h *Host) broadcastEventBytes(line []byte) {
	h.guestsMu.Lock()
	var targets []struct {
		id string
		ch uint32
	}
	for _, g := range h.guests {
		g.mu.Lock()
		if !g.closed && g.subscribed {
			targets = append(targets, struct {
				id string
				ch uint32
			}{g.id, g.eventCh})
		}
		g.mu.Unlock()
	}
	h.guestsMu.Unlock()

	for _, t := range targets {
		h.enqueueGuestFrame(t.id, proto.Frame{Channel: t.ch, Kind: proto.KindData, Payload: line}, false)
	}
}

func (h *Host) handleRelayEvent(ctx context.Context, ev proto.HostInboundEvent) {
	switch ev.Type {
	case "guest_join":
		h.guestsMu.Lock()
		g := &guestSession{
			id:       ev.GuestID,
			name:     ev.Name,
			attached: make(map[uint32]*attachedBridge),
		}
		g.nextChanID.Store(1)
		h.guests[ev.GuestID] = g
		h.guestsMu.Unlock()
		log.Printf("[host] guest joined: %s (%s)", ev.GuestID, ev.Name)

	case "guest_leave":
		h.removeGuest(ev.GuestID)
		log.Printf("[host] guest left: %s", ev.GuestID)

	case "guest_frames":
		frames := make([]proto.Frame, 0, len(ev.Frames))
		for _, wf := range ev.Frames {
			if f, err := wf.ToFrame(); err == nil {
				frames = append(frames, f)
			}
		}
		h.handleGuestBinaryFrames(ctx, ev.GuestID, frames)
	}
}

func (h *Host) handleGuestBinaryFrames(ctx context.Context, guestID string, frames []proto.Frame) {
	h.guestsMu.Lock()
	g := h.guests[guestID]
	if g == nil && guestID != "" {
		// Resiliently recreate session if a guest joined while host was reconnecting its WS.
		g = &guestSession{
			id:       guestID,
			name:     "guest",
			attached: make(map[uint32]*attachedBridge),
		}
		g.nextChanID.Store(1)
		h.guests[guestID] = g
	}
	h.guestsMu.Unlock()
	if g == nil {
		return
	}
	for _, f := range frames {
		h.handleGuestFrame(ctx, g, f)
	}
}

func (h *Host) removeGuest(guestID string) {
	h.guestsMu.Lock()
	g := h.guests[guestID]
	delete(h.guests, guestID)
	h.guestsMu.Unlock()
	if g == nil {
		return
	}
	g.mu.Lock()
	g.closed = true
	bridges := make([]*attachedBridge, 0, len(g.attached))
	for _, b := range g.attached {
		bridges = append(bridges, b)
	}
	g.attached = map[uint32]*attachedBridge{}
	g.mu.Unlock()

	for _, b := range bridges {
		close(b.stop)
		h.hc.UnregisterStream(b.upstreamCh)
	}
}

func (h *Host) cleanupAllGuests() {
	h.guestsMu.Lock()
	ids := make([]string, 0, len(h.guests))
	for id := range h.guests {
		ids = append(ids, id)
	}
	h.guestsMu.Unlock()
	for _, id := range ids {
		h.removeGuest(id)
	}
}

func (h *Host) handleGuestFrame(ctx context.Context, g *guestSession, f proto.Frame) {
	if f.Channel == 0 {
		if f.Kind != proto.KindData {
			return
		}
		var req proto.RPCRequest
		if err := json.Unmarshal(f.Payload, &req); err != nil {
			return
		}
		go h.handleGuestRPC(ctx, g, req)
		return
	}

	g.mu.Lock()
	if g.closed {
		g.mu.Unlock()
		return
	}
	if g.subscribed && f.Channel == g.eventCh {
		if f.Kind == proto.KindClose {
			g.subscribed = false
		}
		g.mu.Unlock()
		return
	}
	bridge := g.attached[f.Channel]
	if f.Kind == proto.KindClose && bridge != nil {
		delete(g.attached, f.Channel)
	}
	g.mu.Unlock()

	if bridge == nil {
		return
	}

	switch f.Kind {
	case proto.KindClose:
		close(bridge.stop)
		h.hc.UnregisterStream(bridge.upstreamCh)

	case proto.KindCredit:
		// Host manages upstream credits automatically on read.

	case proto.KindResize, proto.KindFocus, proto.KindAutomaticInput, proto.KindFacts:
		// Strictly drop RESIZE, FOCUS, AUTOMATIC_INPUT (Mode 2048 size/query reports),
		// and FACTS (cell pixel size) from guests so guest zoom/resize never fights host's layout.

	case proto.KindData:
		if h.opts.Mode == proto.ModeView {
			return
		}
		payload := f.Payload
		if h.opts.EscapeGuard {
			payload = stripEscapeKeys(payload)
		}
		if len(payload) > 0 {
			_ = h.hc.SendFrame(bridge.upstreamCh, proto.KindData, payload)
		}
	}
}

func (h *Host) syncGuestChannelSizes(termID string, cols, rows uint16) {
	var p [4]byte
	binary.LittleEndian.PutUint16(p[0:2], cols)
	binary.LittleEndian.PutUint16(p[2:4], rows)

	h.guestsMu.Lock()
	var targets []uint32
	for _, g := range h.guests {
		g.mu.Lock()
		for _, b := range g.attached {
			if b.termID == termID {
				targets = append(targets, b.upstreamCh)
			}
		}
		g.mu.Unlock()
	}
	h.guestsMu.Unlock()

	for _, upCh := range targets {
		_ = h.hc.SendFrame(upCh, proto.KindResize, p[:])
	}
}

func stripEscapeKeys(in []byte) []byte {
	// Strip Ctrl+C (0x03), Ctrl+D (0x04), Ctrl+Z (0x1a) to prevent terminating the agent into a raw shell.
	var out []byte
	for i, b := range in {
		if b == 0x03 || b == 0x04 || b == 0x1a {
			if out == nil {
				out = make([]byte, 0, len(in)-1)
				out = append(out, in[:i]...)
			}
			continue
		}
		if out != nil {
			out = append(out, b)
		}
	}
	if out == nil {
		return in
	}
	return out
}

func (h *Host) handleGuestRPC(ctx context.Context, g *guestSession, req proto.RPCRequest) {
	replyResult := func(res any) {
		raw, err := proto.MarshalRPCResult(req.ID, res)
		if err != nil {
			return
		}
		h.enqueueGuestFrame(g.id, proto.Frame{Channel: 0, Kind: proto.KindData, Payload: raw}, true)
	}
	replyErr := func(rpcErr *proto.RPCError) {
		raw, err := proto.MarshalRPCError(req.ID, rpcErr)
		if err != nil {
			return
		}
		h.enqueueGuestFrame(g.id, proto.Frame{Channel: 0, Kind: proto.KindData, Payload: raw}, true)
	}

	switch req.Method {
	case "hello":
		version, _ := h.hc.Hello["version"].(string)
		if version == "" {
			version = "0.1.22"
		}
		replyResult(map[string]any{
			"generation": 1,
			"version":    version,
			"core": map[string]any{
				"id":   "share:" + h.info.ShareID,
				"name": h.info.SpaceName,
			},
			"methods":  proto.UsesMethods,
			"features": []string{"automatic_input"},
		})

	case "machine.list":
		replyResult(map[string]any{"machines": []any{}})

	case "server.status":
		version, _ := h.hc.Hello["version"].(string)
		replyResult(map[string]any{
			"version": version,
			"id":      "share:" + h.info.ShareID,
		})

	case "doc.get":
		var params struct {
			Name string `json:"name"`
		}
		_ = json.Unmarshal(req.Params, &params)
		if params.Name != "herdr-app" {
			replyErr(proto.NewRPCError(-32001, "forbidden", "only herdr-app layout doc is exposed in shared session"))
			return
		}
		h.mu.RLock()
		doc := h.filteredDoc
		ver := h.docVersion
		h.mu.RUnlock()
		replyResult(map[string]any{
			"version": ver,
			"value":   json.RawMessage(doc),
		})

	case "doc.set":
		// Returning kind="conflict" makes herdr-app cleanly re-read doc.get and snap back to host layout.
		replyErr(proto.NewRPCError(-32000, "conflict", "shared space layout is owned by host"))

	case "events.subscribe":
		ch := g.nextChanID.Add(1)
		h.mu.RLock()
		snapshot := h.snapshotTerminalsLocked()
		seq := h.eventSeq.Load()
		h.mu.RUnlock()

		g.mu.Lock()
		g.eventCh = ch
		g.subscribed = true
		g.mu.Unlock()

		replyResult(map[string]any{
			"channel":   ch,
			"seq":       seq,
			"terminals": snapshot,
		})

	case "terminal.list":
		h.mu.RLock()
		list := h.snapshotTerminalsLocked()
		h.mu.RUnlock()
		live := make([]map[string]any, 0, len(list))
		for _, t := range list {
			if st, _ := t["state"].(string); st == "live" || st == "" {
				live = append(live, t)
			}
		}
		replyResult(map[string]any{"terminals": live})

	case "terminal.get":
		var params struct {
			Terminal string `json:"terminal"`
		}
		_ = json.Unmarshal(req.Params, &params)
		h.mu.RLock()
		t, ok := h.terminals[params.Terminal]
		if ok {
			t = cloneMap(t)
		}
		h.mu.RUnlock()
		if !ok {
			replyErr(proto.NewRPCError(-32000, "not_found", "terminal not in shared space"))
			return
		}
		replyResult(t)

	case "terminal.label":
		// Safe no-op: do not let guest reads clear host's herdr.seen unread indicators.
		var params struct {
			Terminal string `json:"terminal"`
		}
		_ = json.Unmarshal(req.Params, &params)
		h.mu.RLock()
		t, ok := h.terminals[params.Terminal]
		if ok {
			t = cloneMap(t)
		}
		h.mu.RUnlock()
		if !ok {
			replyErr(proto.NewRPCError(-32000, "not_found", "terminal not in shared space"))
			return
		}
		replyResult(t)

	case "terminal.attach":
		var params struct {
			Terminal string         `json:"terminal"`
			Cols     uint16         `json:"cols"`
			Rows     uint16         `json:"rows"`
			History  uint           `json:"history"`
			Display  map[string]any `json:"display"`
		}
		if err := json.Unmarshal(req.Params, &params); err != nil {
			replyErr(proto.NewRPCError(-32602, "invalid_params", err.Error()))
			return
		}
		h.mu.RLock()
		_, allowed := h.allowedTerminals[params.Terminal]
		cached := h.terminals[params.Terminal]
		h.mu.RUnlock()
		if !allowed {
			replyErr(proto.NewRPCError(-32001, "forbidden", "terminal outside shared space"))
			return
		}

		// Preserve host's terminal size when attaching so guest never deforms host panes.
		cols := params.Cols
		rows := params.Rows
		if cached != nil {
			if c, ok := asUint16(cached["cols"]); ok && c > 0 {
				cols = c
			}
			if r, ok := asUint16(cached["rows"]); ok && r > 0 {
				rows = r
			}
		}
		if cols == 0 {
			cols = 120
		}
		if rows == 0 {
			rows = 36
		}
		history := params.History
		if history == 0 {
			history = 2000
		}

		upParams := map[string]any{
			"terminal": h.qualify(params.Terminal),
			"cols":     cols,
			"rows":     rows,
			"history":  history,
			"resumed":  true,
		}
		if h.opts.Mode == proto.ModeView {
			upParams["observe"] = true
		}

		callCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		raw, rpcErr, err := h.hc.Call(callCtx, "terminal.attach", upParams)
		cancel()
		if err != nil {
			replyErr(proto.NewRPCError(-32000, "unavailable", err.Error()))
			return
		}
		if rpcErr != nil {
			replyErr(rpcErr)
			return
		}
		var upRes struct {
			Channel        uint32         `json:"channel"`
			Terminal       map[string]any `json:"terminal"`
			AutomaticInput bool           `json:"automatic_input"`
		}
		if err := json.Unmarshal(raw, &upRes); err != nil {
			replyErr(proto.NewRPCError(-32603, "internal", err.Error()))
			return
		}

		guestCh := g.nextChanID.Add(1)
		stream := h.hc.RegisterStream(upRes.Channel)
		_ = h.hc.SendCredit(upRes.Channel, 1024*1024)

		bridge := &attachedBridge{
			guestCh:    guestCh,
			upstreamCh: upRes.Channel,
			termID:     params.Terminal,
			stop:       make(chan struct{}),
		}

		g.mu.Lock()
		if g.closed {
			g.mu.Unlock()
			h.hc.UnregisterStream(upRes.Channel)
			return
		}
		g.attached[guestCh] = bridge
		g.mu.Unlock()

		// Sanitize returned terminal address back to unqualified ID.
		h.mu.RLock()
		_, cleanedTerm, ok := h.sanitizeTerminal(upRes.Terminal, h.allowedTerminals)
		h.mu.RUnlock()
		if !ok {
			cleanedTerm = map[string]any{"address": params.Terminal}
		}

		// Send RPC reply BEFORE pumping stream bytes so guest registers channel first.
		replyResult(map[string]any{
			"channel":         guestCh,
			"terminal":        cleanedTerm,
			"automatic_input": upRes.AutomaticInput,
		})

		go h.pumpAttachUpstream(g, bridge, stream)

	case "share.sessions":
		replyResult(h.buildShareSessions())

	case "share.history":
		var params struct {
			Terminal      string `json:"terminal"`
			Limit         int    `json:"limit"`
			IncludeScreen bool   `json:"include_screen"`
			ScreenLines   int    `json:"screen_lines"`
		}
		if err := json.Unmarshal(req.Params, &params); err != nil {
			replyErr(proto.NewRPCError(-32602, "invalid_params", err.Error()))
			return
		}
		res, rpcErr := h.handleShareHistory(ctx, params.Terminal, params.Limit, params.IncludeScreen, params.ScreenLines)
		if rpcErr != nil {
			replyErr(rpcErr)
			return
		}
		replyResult(res)

	case "share.send":
		if h.opts.Mode == proto.ModeView {
			replyErr(proto.NewRPCError(-32001, "forbidden", "shared session is read-only"))
			return
		}
		var params struct {
			Terminal string `json:"terminal"`
			Text     string `json:"text"`
			Sender   string `json:"sender"`
			Force    bool   `json:"force"`
		}
		if err := json.Unmarshal(req.Params, &params); err != nil {
			replyErr(proto.NewRPCError(-32602, "invalid_params", err.Error()))
			return
		}
		res, rpcErr := h.handleShareSend(ctx, g, params.Terminal, params.Text, params.Sender, params.Force)
		if rpcErr != nil {
			replyErr(rpcErr)
			return
		}
		replyResult(res)

	default:
		// Hard-block all dangerous or unshared methods:
		// terminal.run, terminal.kill, terminal.rm, terminal.keep, terminal.interrupt,
		// terminal.put*, machine.exec, machine.add/rm/connect/rename, file.*, server.stop/restart.
		replyErr(proto.NewRPCError(-32001, "forbidden", fmt.Sprintf("method %q is not permitted in shared session", req.Method)))
	}
}

func (h *Host) buildShareSessions() map[string]any {
	h.mu.RLock()
	defer h.mu.RUnlock()

	ids := make([]string, 0, len(h.allowedTerminals))
	for id := range h.allowedTerminals {
		ids = append(ids, id)
	}
	sort.Strings(ids)

	sessions := make([]map[string]any, 0, len(ids))
	for _, id := range ids {
		t := h.terminals[id]
		if t == nil {
			continue
		}
		title, _ := t["title"].(string)
		state, _ := t["state"].(string)
		cwd, _ := t["cwd"].(string)
		if fg, ok := t["foreground"].(map[string]any); ok {
			if fc, _ := fg["cwd"].(string); fc != "" {
				cwd = fc
			}
		}
		var app, stWord, stMsg string
		switch st := t["status"].(type) {
		case map[string]any:
			app, _ = st["app"].(string)
			stWord, _ = st["state"].(string)
			stMsg, _ = st["msg"].(string)
		case string:
			stWord = st
		}
		if stWord == "" {
			stWord = "idle"
		}
		var turn uint64
		if tv, ok := t["turn"].(float64); ok {
			turn = uint64(tv)
		}
		display := title
		if stMsg != "" {
			display = stMsg
		}
		if display == "" {
			display = id
		}
		sessions = append(sessions, map[string]any{
			"id":         id,
			"name":       display,
			"title":      title,
			"app":        app,
			"state":      state,
			"status":     stWord,
			"status_msg": stMsg,
			"turn":       turn,
			"cwd":        cwd,
		})
	}

	return map[string]any{
		"share_id":   h.info.ShareID,
		"space_id":   h.spaceID,
		"space_name": h.spaceName,
		"machine":    h.opts.Machine,
		"mode":       h.opts.Mode,
		"sessions":   sessions,
	}
}

func (h *Host) handleShareHistory(ctx context.Context, termID string, limit int, includeScreen bool, screenLines int) (*SessionHistoryResult, *proto.RPCError) {
	h.mu.RLock()
	_, allowed := h.allowedTerminals[termID]
	cached := cloneMap(h.terminals[termID])
	h.mu.RUnlock()
	if !allowed {
		return nil, proto.NewRPCError(-32001, "forbidden", "terminal outside shared sessions")
	}

	// Fetch fresh terminal metadata (gets foreground.cwd, created_ms, latest status/turn).
	getCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	rawGet, rpcErr, err := h.hc.Call(getCtx, "terminal.get", map[string]any{"terminal": h.qualify(termID)})
	cancel()
	if err == nil && rpcErr == nil {
		var fresh map[string]any
		if json.Unmarshal(rawGet, &fresh) == nil {
			cached = fresh
		}
	}
	if cached == nil {
		cached = map[string]any{"address": termID}
	}

	title, _ := cached["title"].(string)
	var app, stWord, stMsg string
	switch st := cached["status"].(type) {
	case map[string]any:
		app, _ = st["app"].(string)
		stWord, _ = st["state"].(string)
		stMsg, _ = st["msg"].(string)
	case string:
		stWord = st
	}
	if stWord == "" {
		stWord = "idle"
	}
	var turn uint64
	if tv, ok := cached["turn"].(float64); ok {
		turn = uint64(tv)
	}

	structured, sname, msgs := h.readPiStructuredHistory(ctx, termID, cached, limit)
	if msgs == nil {
		msgs = []ChatMessage{}
	}
	if app == "" && structured {
		app = "pi"
	}

	res := &SessionHistoryResult{
		Terminal:    termID,
		Title:       title,
		App:         app,
		Status:      stWord,
		StatusMsg:   stMsg,
		Turn:        turn,
		Structured:  structured,
		SessionName: sname,
		Messages:    msgs,
	}

	// Read live plain-text screen via hc terminal.read (ZERO PTY attach, ZERO resize!) when:
	// - not structured, OR
	// - caller asked for live screen, OR
	// - agent is currently working/blocked (so live streaming output & prompts show immediately).
	if !structured || includeScreen || stWord == "working" || stWord == "blocked" {
		if screenLines <= 0 {
			if structured {
				screenLines = 30
			} else {
				screenLines = 150
			}
		}
		readCtx, rCancel := context.WithTimeout(ctx, 5*time.Second)
		rawRead, rRpcErr, rErr := h.hc.Call(readCtx, "terminal.read", map[string]any{
			"terminal": h.qualify(termID),
			"lines":    screenLines,
		})
		rCancel()
		if rErr == nil && rRpcErr == nil {
			var rr struct {
				Text string `json:"text"`
				How  string `json:"how"`
			}
			if json.Unmarshal(rawRead, &rr) == nil {
				res.LiveScreen = rr.Text
				res.LiveScreenHow = rr.How
			}
		}
	}

	return res, nil
}

func (h *Host) handleShareSend(ctx context.Context, g *guestSession, termID, text, sender string, force bool) (map[string]any, *proto.RPCError) {
	h.mu.RLock()
	_, allowed := h.allowedTerminals[termID]
	h.mu.RUnlock()
	if !allowed {
		return nil, proto.NewRPCError(-32001, "forbidden", "terminal outside shared sessions")
	}
	text = strings.TrimSpace(text)
	if text == "" {
		return nil, proto.NewRPCError(-32602, "invalid_params", "text cannot be empty")
	}
	if len(text) > 32*1024 {
		return nil, proto.NewRPCError(-32602, "invalid_params", "text too long (max 32 KiB)")
	}
	// Strip ASCII control characters (except newline/tab) to prevent terminal control injection.
	text = sanitizePromptText(text)
	if text == "" {
		return nil, proto.NewRPCError(-32602, "invalid_params", "text empty after sanitization")
	}

	who := strings.TrimSpace(sender)
	if who == "" {
		who = g.name
	}
	payload := text
	if who != "" && who != "anonymous" {
		payload = fmt.Sprintf("[%s]: %s", who, text)
	}

	// Serialize sends to prevent concurrent guests colliding on the same prompt.
	h.sendMu.Lock()
	defer h.sendMu.Unlock()

	sendCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	raw, rpcErr, err := h.hc.Call(sendCtx, "terminal.send", map[string]any{
		"terminal": h.qualify(termID),
		"text":     payload,
		"force":    force,
	})
	if err != nil {
		return nil, proto.NewRPCError(-32000, "unavailable", err.Error())
	}
	if rpcErr != nil {
		return nil, rpcErr
	}
	var out map[string]any
	if json.Unmarshal(raw, &out) != nil {
		out = map[string]any{}
	}
	out["ok"] = true
	out["sent_text"] = payload
	return out, nil
}

func sanitizePromptText(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		if r == '\n' || r == '\t' || r >= 0x20 {
			b.WriteRune(r)
		}
	}
	return strings.TrimSpace(b.String())
}

func (h *Host) pumpAttachUpstream(g *guestSession, b *attachedBridge, stream <-chan hcclient.StreamEvent) {
	for {
		select {
		case <-b.stop:
			return
		case ev, ok := <-stream:
			if !ok {
				h.enqueueGuestFrame(g.id, proto.Frame{Channel: b.guestCh, Kind: proto.KindClose, Payload: []byte("{}")}, true)
				return
			}
			if ev.Closed || ev.Lost {
				payload := ev.Payload
				if len(payload) == 0 {
					payload = []byte("{}")
				}
				h.enqueueGuestFrame(g.id, proto.Frame{Channel: b.guestCh, Kind: proto.KindClose, Payload: payload}, true)
				g.mu.Lock()
				delete(g.attached, b.guestCh)
				g.mu.Unlock()
				return
			}
			if len(ev.Payload) > 0 {
				_ = h.hc.SendCredit(b.upstreamCh, uint32(len(ev.Payload)))
				h.enqueueGuestFrame(g.id, proto.Frame{Channel: b.guestCh, Kind: ev.Kind, Payload: ev.Payload}, true)
			}
		}
	}
}

func (h *Host) enqueueGuestFrame(guestID string, f proto.Frame, urgent bool) {
	h.outMu.Lock()
	h.outQueue[guestID] = append(h.outQueue[guestID], f)
	h.outBytes += len(f.Payload) + 16
	shouldWake := urgent || h.outBytes >= 16*1024
	h.outMu.Unlock()

	if shouldWake {
		select {
		case h.outWake <- struct{}{}:
		default:
		}
	}
}

// pushLoop sends queued frames immediately over binary WebSocket when connected,
// or batches into HTTP POST /api/host/push when in HTTP fallback mode.
func (h *Host) pushLoop(ctx context.Context) {
	ticker := time.NewTicker(8 * time.Millisecond)
	defer ticker.Stop()

	flush := func() {
		h.outMu.Lock()
		if len(h.outQueue) == 0 {
			h.outMu.Unlock()
			return
		}
		batch := h.outQueue
		ws := h.activeWS
		h.outQueue = make(map[string][]proto.Frame)
		h.outBytes = 0
		h.outMu.Unlock()

		if ws != nil {
			for gid, frames := range batch {
				pkt := proto.EncodeHostWSPacket(proto.WSPktFrames, gid, proto.EncodeBinaryFrames(frames))
				if err := ws.WriteBinary(pkt); err != nil {
					_ = ws.Close()
					break
				}
			}
			return
		}

		msgs := make([]proto.HostOutboundBatch, 0, len(batch))
		for gid, frames := range batch {
			wf := make([]proto.WireFrame, 0, len(frames))
			for _, f := range frames {
				wf = append(wf, proto.ToWireFrame(f))
			}
			msgs = append(msgs, proto.HostOutboundBatch{GuestID: gid, Frames: wf})
		}

		pushCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		err := h.relay.HostPush(pushCtx, h.info.HostSecret, proto.HostPushRequest{
			ShareID:  h.info.ShareID,
			Messages: msgs,
		})
		cancel()
		if err != nil && !errors.Is(err, proto.ErrGone) && ctx.Err() == nil {
			log.Printf("[host] push error: %v", err)
		}
	}

	for {
		select {
		case <-ctx.Done():
			return
		case <-h.outWake:
			flush()
		case <-ticker.C:
			flush()
		}
	}
}

func cloneMap(m map[string]any) map[string]any {
	if m == nil {
		return nil
	}
	raw, err := json.Marshal(m)
	if err != nil {
		return m
	}
	var out map[string]any
	_ = json.Unmarshal(raw, &out)
	return out
}

func asUint16(v any) (uint16, bool) {
	switch x := v.(type) {
	case float64:
		if x > 0 && x <= 65535 {
			return uint16(x), true
		}
	case int:
		if x > 0 && x <= 65535 {
			return uint16(x), true
		}
	}
	return 0, false
}
