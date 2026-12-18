package mux

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/url"
	"os"
	"os/exec"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"herdr-share/internal/config"
	"herdr-share/internal/hcclient"
	"herdr-share/internal/proto"
)

// Server acts as a drop-in replacement for `hc connect`:
// it proxies local/SSH machines to the real `hc` binary and seamlessly merges
// remote Space shares connected over pure HTTP GET/POST relays.
type Server struct {
	realHC    string
	joinsPath string
	in        io.Reader
	out       io.Writer

	local   *hcclient.Client
	writeCh chan []byte
	done    chan struct{}

	nextMuxCh atomic.Uint32
	eventSeq  atomic.Uint64

	mu             sync.Mutex
	eventMuxCh     uint32
	eventLocalCh   uint32
	eventSubActive bool
	localTerminals map[string]map[string]any
	channels       map[uint32]*muxChannelRoute
	remotes        map[string]*remoteShare // alias -> session
}

type muxChannelRoute struct {
	isLocal    bool
	remote     *remoteShare
	upstreamCh uint32
}

// RunStdio runs the transparent `hc connect` mux over stdin/stdout.
func RunStdio(ctx context.Context, realHC, joinsPath string) error {
	return Run(ctx, realHC, joinsPath, os.Stdin, os.Stdout)
}

// Run executes the mux over arbitrary streams (makes end-to-end testing clean).
func Run(ctx context.Context, realHC, joinsPath string, in io.Reader, out io.Writer) error {
	local, err := hcclient.Connect(realHC)
	if err != nil {
		return fmt.Errorf("connect real hc: %w", err)
	}
	defer local.Close()

	reader := bufio.NewReaderSize(in, 64*1024)
	helloLine, err := reader.ReadBytes('\n')
	if err != nil {
		return fmt.Errorf("read client hello: %w", err)
	}
	var helloReq proto.RPCRequest
	if err := json.Unmarshal(helloLine, &helloReq); err != nil {
		return fmt.Errorf("decode client hello: %w", err)
	}
	helloResp, err := proto.MarshalRPCResult(helloReq.ID, local.Hello)
	if err != nil {
		return err
	}
	helloResp = append(helloResp, '\n')
	if _, err := out.Write(helloResp); err != nil {
		return err
	}

	s := &Server{
		realHC:         realHC,
		joinsPath:      joinsPath,
		in:             reader,
		out:            out,
		local:          local,
		writeCh:        make(chan []byte, 1024),
		done:           make(chan struct{}),
		localTerminals: make(map[string]map[string]any),
		channels:       make(map[uint32]*muxChannelRoute),
		remotes:        make(map[string]*remoteShare),
	}
	s.nextMuxCh.Store(1)

	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	defer close(s.done)
	defer s.closeAllRemotes()

	go s.writeLoop(runCtx)
	go s.watchJoinsLoop(runCtx)

	for {
		select {
		case <-runCtx.Done():
			return nil
		case <-local.Done():
			return errors.New("real local hc disconnected")
		default:
		}

		f, err := proto.ReadFrame(reader)
		if err != nil {
			if errors.Is(err, io.EOF) {
				return nil
			}
			return err
		}
		s.handleAppFrame(runCtx, f)
	}
}

func (s *Server) writeLoop(ctx context.Context) {
	for {
		select {
		case data := <-s.writeCh:
			if _, err := s.out.Write(data); err != nil {
				return
			}
		case <-s.done:
			return
		case <-ctx.Done():
			return
		}
	}
}

func (s *Server) sendToApp(ch uint32, kind uint8, payload []byte) {
	raw := proto.EncodeFrame(ch, kind, payload)
	select {
	case s.writeCh <- raw:
	case <-s.done:
	}
}

func (s *Server) handleAppFrame(ctx context.Context, f proto.Frame) {
	if f.Channel == 0 {
		if f.Kind != proto.KindData {
			return
		}
		var req proto.RPCRequest
		if err := json.Unmarshal(f.Payload, &req); err != nil {
			return
		}
		go s.handleAppRPC(ctx, req)
		return
	}

	s.mu.Lock()
	if s.eventSubActive && f.Channel == s.eventMuxCh {
		localEvCh := s.eventLocalCh
		if f.Kind == proto.KindClose {
			s.eventSubActive = false
		}
		s.mu.Unlock()
		if f.Kind == proto.KindClose && localEvCh != 0 {
			s.local.UnregisterStream(localEvCh)
		} else if f.Kind == proto.KindCredit && localEvCh != 0 {
			_ = s.local.SendFrame(localEvCh, proto.KindCredit, f.Payload)
		}
		return
	}
	route := s.channels[f.Channel]
	if f.Kind == proto.KindClose && route != nil {
		delete(s.channels, f.Channel)
	}
	s.mu.Unlock()

	if route == nil {
		return
	}

	if route.isLocal {
		if f.Kind == proto.KindClose {
			s.local.UnregisterStream(route.upstreamCh)
		} else {
			_ = s.local.SendFrame(route.upstreamCh, f.Kind, f.Payload)
		}
		return
	}

	// Drop credit/resize/focus/automatic_input/facts locally so guest zoom/resize never fights host's layout
	// and avoids unnecessary relay traffic (host also enforces these server-side).
	if f.Kind == proto.KindCredit || f.Kind == proto.KindResize || f.Kind == proto.KindFocus ||
		f.Kind == proto.KindAutomaticInput || f.Kind == proto.KindFacts {
		return
	}

	// Route frame to remote share over HTTP POST.
	route.remote.sendFrame(proto.Frame{
		Channel: route.upstreamCh,
		Kind:    f.Kind,
		Payload: f.Payload,
	}, f.Kind == proto.KindData || f.Kind == proto.KindClose)
	if f.Kind == proto.KindClose {
		route.remote.unregisterStream(route.upstreamCh)
	}
}

func (s *Server) handleAppRPC(ctx context.Context, req proto.RPCRequest) {
	replyRaw := func(result json.RawMessage, rpcErr *proto.RPCError) {
		var payload []byte
		var err error
		if rpcErr != nil {
			payload, err = proto.MarshalRPCError(req.ID, rpcErr)
		} else {
			payload, err = json.Marshal(proto.RPCResponse{JSONRPC: "2.0", ID: req.ID, Result: result})
		}
		if err == nil {
			s.sendToApp(0, proto.KindData, payload)
		}
	}
	replyObj := func(v any) {
		raw, err := json.Marshal(v)
		if err != nil {
			replyRaw(nil, proto.NewRPCError(-32603, "internal", err.Error()))
			return
		}
		replyRaw(raw, nil)
	}

	var paramsMap map[string]any
	if len(req.Params) > 0 {
		_ = json.Unmarshal(req.Params, &paramsMap)
	}
	if paramsMap == nil {
		paramsMap = map[string]any{}
	}

	switch req.Method {
	case "machine.list":
		res, rpcErr, err := s.local.Call(ctx, "machine.list", paramsMap)
		if err != nil {
			replyRaw(nil, proto.NewRPCError(-32000, "unavailable", err.Error()))
			return
		}
		if rpcErr != nil {
			replyRaw(nil, rpcErr)
			return
		}
		var ml struct {
			Machines []map[string]any `json:"machines"`
		}
		_ = json.Unmarshal(res, &ml)
		s.mu.Lock()
		for _, r := range s.remotes {
			ml.Machines = append(ml.Machines, r.machineRecord())
		}
		s.mu.Unlock()
		if ml.Machines == nil {
			ml.Machines = []map[string]any{}
		}
		replyObj(map[string]any{"machines": ml.Machines})

	case "doc.get", "doc.set":
		on, _ := paramsMap["on"].(string)
		if remote := s.findRemote(on); remote != nil {
			fwd := cloneMap(paramsMap)
			delete(fwd, "on")
			res, rpcErr, err := remote.call(ctx, req.Method, fwd)
			if err != nil {
				replyRaw(nil, proto.NewRPCError(-32000, "unavailable", err.Error()))
				return
			}
			replyRaw(res, rpcErr)
			return
		}
		res, rpcErr, err := s.local.Call(ctx, req.Method, paramsMap)
		if err != nil {
			replyRaw(nil, proto.NewRPCError(-32000, "unavailable", err.Error()))
			return
		}
		replyRaw(res, rpcErr)

	case "events.subscribe":
		res, rpcErr, err := s.local.Call(ctx, "events.subscribe", paramsMap)
		if err != nil {
			replyRaw(nil, proto.NewRPCError(-32000, "unavailable", err.Error()))
			return
		}
		if rpcErr != nil {
			replyRaw(nil, rpcErr)
			return
		}
		var snap struct {
			Channel   uint32           `json:"channel"`
			Seq       uint64           `json:"seq"`
			Terminals []map[string]any `json:"terminals"`
		}
		if err := json.Unmarshal(res, &snap); err != nil {
			replyRaw(nil, proto.NewRPCError(-32603, "internal", err.Error()))
			return
		}

		muxCh := s.nextMuxCh.Add(1)
		localStream := s.local.RegisterStream(snap.Channel)
		_ = s.local.SendCredit(snap.Channel, 1024*1024)

		s.mu.Lock()
		s.eventMuxCh = muxCh
		s.eventLocalCh = snap.Channel
		s.eventSubActive = true
		s.localTerminals = make(map[string]map[string]any, len(snap.Terminals))
		for _, t := range snap.Terminals {
			if addr, _ := t["address"].(string); addr != "" {
				s.localTerminals[addr] = t
			}
		}
		merged := s.mergedTerminalsLocked()
		s.mu.Unlock()

		seq := s.eventSeq.Add(1)
		replyObj(map[string]any{
			"channel":   muxCh,
			"seq":       seq,
			"terminals": merged,
		})

		go s.pumpLocalEvents(muxCh, snap.Channel, localStream)

	case "terminal.list":
		res, rpcErr, err := s.local.Call(ctx, "terminal.list", paramsMap)
		if err != nil {
			replyRaw(nil, proto.NewRPCError(-32000, "unavailable", err.Error()))
			return
		}
		if rpcErr != nil {
			replyRaw(nil, rpcErr)
			return
		}
		var tl struct {
			Terminals []map[string]any `json:"terminals"`
		}
		_ = json.Unmarshal(res, &tl)
		s.mu.Lock()
		for _, r := range s.remotes {
			tl.Terminals = append(tl.Terminals, r.prefixedTerminals()...)
		}
		s.mu.Unlock()
		if tl.Terminals == nil {
			tl.Terminals = []map[string]any{}
		}
		replyObj(map[string]any{"terminals": tl.Terminals})

	case "terminal.attach":
		termAddr, _ := paramsMap["terminal"].(string)
		if alias, localTerm, remote := s.splitRemoteAddress(termAddr); remote != nil {
			fwd := cloneMap(paramsMap)
			fwd["terminal"] = localTerm
			res, rpcErr, err := remote.call(ctx, "terminal.attach", fwd)
			if err != nil {
				replyRaw(nil, proto.NewRPCError(-32000, "unavailable", err.Error()))
				return
			}
			if rpcErr != nil {
				replyRaw(nil, rpcErr)
				return
			}
			var attachRes struct {
				Channel        uint32         `json:"channel"`
				Terminal       map[string]any `json:"terminal"`
				AutomaticInput bool           `json:"automatic_input"`
			}
			if err := json.Unmarshal(res, &attachRes); err != nil {
				replyRaw(nil, proto.NewRPCError(-32603, "internal", err.Error()))
				return
			}
			muxCh := s.nextMuxCh.Add(1)
			rStream := remote.registerStream(attachRes.Channel)
			s.mu.Lock()
			s.channels[muxCh] = &muxChannelRoute{isLocal: false, remote: remote, upstreamCh: attachRes.Channel}
			s.mu.Unlock()

			prefixedTerm := prefixTerminalRecord(attachRes.Terminal, alias)
			replyObj(map[string]any{
				"channel":         muxCh,
				"terminal":        prefixedTerm,
				"automatic_input": attachRes.AutomaticInput,
			})
			go s.pumpRemoteAttach(muxCh, remote, attachRes.Channel, rStream)
			return
		}

		// Local terminal.attach: remap channel so it never collides with remote mux channels.
		res, rpcErr, err := s.local.Call(ctx, "terminal.attach", paramsMap)
		if err != nil {
			replyRaw(nil, proto.NewRPCError(-32000, "unavailable", err.Error()))
			return
		}
		if rpcErr != nil {
			replyRaw(nil, rpcErr)
			return
		}
		var attachRes map[string]any
		if err := json.Unmarshal(res, &attachRes); err != nil {
			replyRaw(nil, proto.NewRPCError(-32603, "internal", err.Error()))
			return
		}
		upChFloat, _ := attachRes["channel"].(float64)
		upCh := uint32(upChFloat)
		muxCh := s.nextMuxCh.Add(1)
		lStream := s.local.RegisterStream(upCh)
		s.mu.Lock()
		s.channels[muxCh] = &muxChannelRoute{isLocal: true, upstreamCh: upCh}
		s.mu.Unlock()
		attachRes["channel"] = muxCh
		replyObj(attachRes)
		go s.pumpLocalAttach(muxCh, upCh, lStream)

	case "terminal.run":
		on, _ := paramsMap["on"].(string)
		if remote := s.findRemote(on); remote != nil {
			replyRaw(nil, proto.NewRPCError(-32001, "forbidden", "cannot spawn new terminals in a shared space"))
			return
		}
		res, rpcErr, err := s.local.Call(ctx, req.Method, paramsMap)
		if err != nil {
			replyRaw(nil, proto.NewRPCError(-32000, "unavailable", err.Error()))
			return
		}
		replyRaw(res, rpcErr)

	default:
		// If params.terminal targets a shared machine, route there with unqualified address.
		if termAddr, _ := paramsMap["terminal"].(string); termAddr != "" {
			if alias, localTerm, remote := s.splitRemoteAddress(termAddr); remote != nil {
				fwd := cloneMap(paramsMap)
				fwd["terminal"] = localTerm
				res, rpcErr, err := remote.call(ctx, req.Method, fwd)
				if err != nil {
					replyRaw(nil, proto.NewRPCError(-32000, "unavailable", err.Error()))
					return
				}
				if rpcErr != nil {
					replyRaw(nil, rpcErr)
					return
				}
				var m map[string]any
				if json.Unmarshal(res, &m) == nil {
					if _, hasAddr := m["address"]; hasAddr {
						replyObj(prefixTerminalRecord(m, alias))
						return
					}
				}
				replyRaw(res, nil)
				return
			}
		}

		res, rpcErr, err := s.local.Call(ctx, req.Method, paramsMap)
		if err != nil {
			replyRaw(nil, proto.NewRPCError(-32000, "unavailable", err.Error()))
			return
		}
		replyRaw(res, rpcErr)
	}
}

func (s *Server) pumpLocalAttach(muxCh, upCh uint32, stream <-chan hcclient.StreamEvent) {
	for ev := range stream {
		if ev.Closed || ev.Lost {
			payload := ev.Payload
			if len(payload) == 0 {
				payload = []byte("{}")
			}
			s.sendToApp(muxCh, proto.KindClose, payload)
			s.mu.Lock()
			delete(s.channels, muxCh)
			s.mu.Unlock()
			return
		}
		if len(ev.Payload) > 0 {
			s.sendToApp(muxCh, ev.Kind, ev.Payload)
		}
	}
}

func (s *Server) pumpRemoteAttach(muxCh uint32, r *remoteShare, upCh uint32, stream <-chan proto.Frame) {
	for f := range stream {
		if f.Kind == proto.KindClose {
			payload := f.Payload
			if len(payload) == 0 {
				payload = []byte("{}")
			}
			s.sendToApp(muxCh, proto.KindClose, payload)
			s.mu.Lock()
			delete(s.channels, muxCh)
			s.mu.Unlock()
			return
		}
		if len(f.Payload) > 0 {
			s.sendToApp(muxCh, f.Kind, f.Payload)
		}
	}
	s.sendToApp(muxCh, proto.KindClose, []byte("{}"))
	s.mu.Lock()
	delete(s.channels, muxCh)
	s.mu.Unlock()
}

func (s *Server) pumpLocalEvents(muxCh, localCh uint32, stream <-chan hcclient.StreamEvent) {
	var pending []byte
	for ev := range stream {
		if ev.Closed || ev.Lost {
			s.sendToApp(muxCh, proto.KindClose, []byte("{}"))
			return
		}
		if len(ev.Payload) == 0 {
			continue
		}
		_ = s.local.SendCredit(localCh, uint32(len(ev.Payload)))
		pending = append(pending, ev.Payload...)
		for {
			idx := bytes.IndexByte(pending, '\n')
			if idx < 0 {
				break
			}
			line := append([]byte(nil), pending[:idx]...)
			pending = pending[idx+1:]
			s.forwardLocalEventLine(muxCh, line)
		}
	}
}

func (s *Server) forwardLocalEventLine(muxCh uint32, line []byte) {
	var msg map[string]any
	if err := json.Unmarshal(line, &msg); err != nil {
		return
	}
	method, _ := msg["method"].(string)
	params, _ := msg["params"].(map[string]any)
	if params == nil {
		params = map[string]any{}
	}

	switch method {
	case "missed":
		s.mu.Lock()
		s.localTerminals = make(map[string]map[string]any)
		if terms, ok := params["terminals"].([]any); ok {
			for _, item := range terms {
				if m, ok := item.(map[string]any); ok {
					if addr, _ := m["address"].(string); addr != "" {
						s.localTerminals[addr] = m
					}
				}
			}
		}
		merged := s.mergedTerminalsLocked()
		s.mu.Unlock()
		params["seq"] = s.eventSeq.Add(1)
		params["terminals"] = merged
		msg["params"] = params
		if out, err := json.Marshal(msg); err == nil {
			s.sendToApp(muxCh, proto.KindData, append(out, '\n'))
		}

	case "event":
		s.mu.Lock()
		applyMapEvent(s.localTerminals, params)
		s.mu.Unlock()
		params["seq"] = s.eventSeq.Add(1)
		msg["params"] = params
		if out, err := json.Marshal(msg); err == nil {
			s.sendToApp(muxCh, proto.KindData, append(out, '\n'))
		}
	}
}

func (s *Server) emitSyntheticMissed() {
	s.mu.Lock()
	if !s.eventSubActive {
		s.mu.Unlock()
		return
	}
	muxCh := s.eventMuxCh
	merged := s.mergedTerminalsLocked()
	s.mu.Unlock()

	line, err := json.Marshal(map[string]any{
		"method": "missed",
		"params": map[string]any{
			"seq":       s.eventSeq.Add(1),
			"terminals": merged,
		},
	})
	if err == nil {
		s.sendToApp(muxCh, proto.KindData, append(line, '\n'))
	}
}

func (s *Server) emitRemoteEventLine(alias string, line []byte) {
	var msg map[string]any
	if err := json.Unmarshal(line, &msg); err != nil {
		return
	}
	method, _ := msg["method"].(string)
	params, _ := msg["params"].(map[string]any)
	if params == nil {
		return
	}

	if method == "missed" {
		s.emitSyntheticMissed()
		return
	}
	if method != "event" {
		return
	}

	s.mu.Lock()
	if !s.eventSubActive {
		s.mu.Unlock()
		return
	}
	muxCh := s.eventMuxCh
	s.mu.Unlock()

	outParams := cloneMap(params)
	outParams["seq"] = s.eventSeq.Add(1)
	if term, _ := outParams["terminal"].(string); term != "" {
		outParams["terminal"] = alias + "/" + term
	}
	kind, _ := outParams["type"].(string)
	if data, ok := outParams["data"].(map[string]any); ok {
		if kind == "created" || kind == "restarted" {
			outParams["data"] = prefixTerminalRecord(data, alias)
		} else if kind == "labels" {
			if rec, ok := data["record"].(map[string]any); ok {
				data["record"] = prefixTerminalRecord(rec, alias)
			}
		}
	}
	outMsg := map[string]any{"method": "event", "params": outParams}
	if out, err := json.Marshal(outMsg); err == nil {
		s.sendToApp(muxCh, proto.KindData, append(out, '\n'))
	}
}

func (s *Server) mergedTerminalsLocked() []map[string]any {
	out := make([]map[string]any, 0, len(s.localTerminals)+8)
	for _, t := range s.localTerminals {
		out = append(out, cloneMap(t))
	}
	for _, r := range s.remotes {
		out = append(out, r.prefixedTerminals()...)
	}
	return out
}

func (s *Server) findRemote(alias string) *remoteShare {
	if alias == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.remotes[alias]
}

func (s *Server) splitRemoteAddress(addr string) (string, string, *remoteShare) {
	alias, localTerm, ok := strings.Cut(addr, "/")
	if !ok {
		return "", "", nil
	}
	r := s.findRemote(alias)
	if r == nil {
		return "", "", nil
	}
	return alias, localTerm, r
}

func (s *Server) watchJoinsLoop(ctx context.Context) {
	s.reconcileJoins(ctx)
	ticker := time.NewTicker(500 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-s.done:
			return
		case <-ticker.C:
			s.reconcileJoins(ctx)
		}
	}
}

func (s *Server) reconcileJoins(ctx context.Context) {
	var jf config.JoinsFile
	if raw, err := os.ReadFile(s.joinsPath); err == nil {
		_ = json.Unmarshal(raw, &jf)
	}
	desired := make(map[string]config.JoinEntry, len(jf.Joins))
	for _, j := range jf.Joins {
		alias := config.SanitizeAlias(j.Alias)
		j.Alias = alias
		desired[alias] = j
	}

	var toStart []*remoteShare
	var toStop []*remoteShare

	s.mu.Lock()
	for alias, r := range s.remotes {
		want, ok := desired[alias]
		if !ok || want.RelayURL != r.entry.RelayURL || want.ShareID != r.entry.ShareID || want.Token != r.entry.Token {
			toStop = append(toStop, r)
			delete(s.remotes, alias)
		}
	}
	for alias, j := range desired {
		if _, exists := s.remotes[alias]; !exists {
			r := newRemoteShare(s, j)
			s.remotes[alias] = r
			toStart = append(toStart, r)
		}
	}
	s.mu.Unlock()

	for _, r := range toStop {
		r.stop()
	}
	for _, r := range toStart {
		go r.run(ctx)
	}
	if len(toStop) > 0 {
		s.emitSyntheticMissed()
	}
}

func (s *Server) closeAllRemotes() {
	s.mu.Lock()
	remotes := make([]*remoteShare, 0, len(s.remotes))
	for _, r := range s.remotes {
		remotes = append(remotes, r)
	}
	s.remotes = map[string]*remoteShare{}
	s.mu.Unlock()
	for _, r := range remotes {
		r.stop()
	}
}

// --- Remote Share Session over Pure HTTP GET/POST ---

type remoteShare struct {
	parent *Server
	entry  config.JoinEntry
	relay  *proto.RelayClient

	cancel context.CancelFunc
	stopCh chan struct{}

	nextID atomic.Uint64

	mu          sync.Mutex
	state       string // "connecting", "connected", "disconnected"
	why         string
	sinceMs     int64
	guestID     string
	guestSecret string
	eventCh     uint32
	terminals   map[string]map[string]any // unqualified ID -> record
	replies     map[uint64]chan remoteRPCOutcome
	streams     map[uint32]chan proto.Frame
	early       map[uint32][]proto.Frame

	outMu    sync.Mutex
	outQueue []proto.Frame
	outWake  chan struct{}
	activeWS *proto.WSConn
}

type remoteRPCOutcome struct {
	result json.RawMessage
	err    *proto.RPCError
}

func newRemoteShare(parent *Server, entry config.JoinEntry) *remoteShare {
	return &remoteShare{
		parent:    parent,
		entry:     entry,
		relay:     proto.NewRelayClient(entry.RelayURL, ""),
		stopCh:    make(chan struct{}),
		state:     "connecting",
		terminals: make(map[string]map[string]any),
		replies:   make(map[uint64]chan remoteRPCOutcome),
		streams:   make(map[uint32]chan proto.Frame),
		early:     make(map[uint32][]proto.Frame),
		outWake:   make(chan struct{}, 1),
	}
}

func (r *remoteShare) stop() {
	select {
	case <-r.stopCh:
		return
	default:
		close(r.stopCh)
	}
	if r.cancel != nil {
		r.cancel()
	}
}

func (r *remoteShare) machineRecord() map[string]any {
	r.mu.Lock()
	defer r.mu.Unlock()
	host := r.entry.RelayURL
	if u, err := url.Parse(r.entry.RelayURL); err == nil && u.Host != "" {
		host = u.Host
	}
	rec := map[string]any{
		"name":     r.entry.Alias,
		"id":       "share:" + r.entry.ShareID,
		"host":     host,
		"target":   r.entry.RelayURL,
		"state":    r.state,
		"since_ms": r.sinceMs,
	}
	if r.why != "" && r.state != "connected" {
		rec["why"] = r.why
	}
	return rec
}

func (r *remoteShare) prefixedTerminals() []map[string]any {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.state != "connected" {
		return nil
	}
	out := make([]map[string]any, 0, len(r.terminals))
	for _, t := range r.terminals {
		out = append(out, prefixTerminalRecord(t, r.entry.Alias))
	}
	return out
}

func (r *remoteShare) run(parentCtx context.Context) {
	ctx, cancel := context.WithCancel(parentCtx)
	r.cancel = cancel
	defer cancel()

	go func() {
		select {
		case <-r.stopCh:
			cancel()
		case <-ctx.Done():
		}
	}()

	backoff := 500 * time.Millisecond
	for {
		if ctx.Err() != nil {
			return
		}
		gone, err := r.runOnce(ctx)
		r.failAllPending("disconnected from shared space")
		r.parent.emitSyntheticMissed()
		if ctx.Err() != nil {
			return
		}
		if gone {
			r.mu.Lock()
			r.state = "disconnected"
			r.why = "share ended by host"
			r.terminals = make(map[string]map[string]any)
			r.mu.Unlock()
			return
		}
		r.mu.Lock()
		r.state = "connecting"
		if err != nil {
			r.why = err.Error()
		}
		r.mu.Unlock()

		select {
		case <-time.After(backoff):
		case <-ctx.Done():
			return
		}
		if backoff < 5*time.Second {
			backoff *= 2
		}
	}
}

func (r *remoteShare) runOnce(ctx context.Context) (bool, error) {
	name := r.entry.Name
	if name == "" {
		name = config.LoadAppConfig().GuestName
	}
	joinResp, err := r.relay.GuestJoin(ctx, proto.GuestJoinRequest{
		ShareID: r.entry.ShareID,
		Token:   r.entry.Token,
		Name:    name,
	})
	if err != nil {
		return errors.Is(err, proto.ErrGone), err
	}

	r.mu.Lock()
	r.guestID = joinResp.GuestID
	r.guestSecret = joinResp.GuestSecret
	r.mu.Unlock()

	sessionCtx, sessionCancel := context.WithCancel(ctx)
	defer sessionCancel()
	defer func() {
		r.outMu.Lock()
		ws := r.activeWS
		r.activeWS = nil
		r.outMu.Unlock()
		if ws != nil {
			_ = ws.Close()
		}
		leaveCtx, lc := context.WithTimeout(context.Background(), 2*time.Second)
		_ = r.relay.GuestLeave(leaveCtx, joinResp.GuestSecret, proto.GuestLeaveRequest{
			ShareID: r.entry.ShareID,
			GuestID: joinResp.GuestID,
		})
		lc()
	}()

	// Try binary WebSocket first for low-latency full-duplex streaming; automatically fall back to HTTP GET/POST.
	var ws *proto.WSConn
	if os.Getenv("HERDR_FORCE_HTTP") != "1" {
		q := url.Values{"share_id": {r.entry.ShareID}, "guest_id": {joinResp.GuestID}}
		wsURL := r.relay.WSURL("/api/guest/ws?" + q.Encode())
		wsConn, wsErr := proto.DialWS(sessionCtx, wsURL, map[string]string{"X-Guest-Secret": joinResp.GuestSecret})
		if wsErr == nil {
			ws = wsConn
			r.outMu.Lock()
			r.activeWS = ws
			r.outMu.Unlock()
			log.Printf("[mux:%s] connected via binary WebSocket", r.entry.Alias)
		} else if errors.Is(wsErr, proto.ErrGone) {
			return true, wsErr
		} else {
			log.Printf("[mux:%s] WebSocket unavailable (%v), falling back to HTTP GET/POST", r.entry.Alias, wsErr)
		}
	}

	go r.pushLoop(sessionCtx, joinResp.GuestID, joinResp.GuestSecret)

	// Start reader loop (WS or HTTP long-poll) concurrently so handshake RPC replies arrive.
	pollDone := make(chan error, 1)
	if ws != nil {
		go func() {
			pollDone <- r.wsReadLoop(sessionCtx, ws)
		}()
	} else {
		go func() {
			pollDone <- r.pollLoop(sessionCtx, joinResp.GuestID, joinResp.GuestSecret)
		}()
	}

	// Handshake + subscribe to remote events.
	hsCtx, hsCancel := context.WithTimeout(sessionCtx, 10*time.Second)
	_, rpcErr, err := r.call(hsCtx, "hello", map[string]any{"framed": true})
	if err == nil && rpcErr != nil {
		err = errors.New(rpcErr.Message)
	}
	if err != nil {
		hsCancel()
		sessionCancel()
		return false, fmt.Errorf("remote hello: %w", err)
	}

	subRaw, rpcErr, err := r.call(hsCtx, "events.subscribe", map[string]any{})
	hsCancel()
	if err == nil && rpcErr != nil {
		err = errors.New(rpcErr.Message)
	}
	if err != nil {
		sessionCancel()
		return false, fmt.Errorf("remote events.subscribe: %w", err)
	}

	var snap struct {
		Channel   uint32           `json:"channel"`
		Terminals []map[string]any `json:"terminals"`
	}
	if err := json.Unmarshal(subRaw, &snap); err != nil {
		sessionCancel()
		return false, err
	}

	evStream := r.registerStream(snap.Channel)
	r.mu.Lock()
	r.eventCh = snap.Channel
	r.terminals = make(map[string]map[string]any, len(snap.Terminals))
	for _, t := range snap.Terminals {
		if addr, _ := t["address"].(string); addr != "" {
			r.terminals[addr] = t
		}
	}
	r.state = "connected"
	r.why = ""
	r.sinceMs = time.Now().UnixMilli()
	r.mu.Unlock()

	r.parent.emitSyntheticMissed()
	go r.consumeRemoteEvents(evStream)

	err = <-pollDone
	return errors.Is(err, proto.ErrGone), err
}

func (r *remoteShare) consumeRemoteEvents(stream <-chan proto.Frame) {
	var pending []byte
	for f := range stream {
		if f.Kind == proto.KindClose {
			return
		}
		if len(f.Payload) == 0 {
			continue
		}
		pending = append(pending, f.Payload...)
		for {
			idx := bytes.IndexByte(pending, '\n')
			if idx < 0 {
				break
			}
			line := append([]byte(nil), pending[:idx]...)
			pending = pending[idx+1:]
			r.applyAndForwardRemoteEvent(line)
		}
	}
}

func (r *remoteShare) applyAndForwardRemoteEvent(line []byte) {
	var msg struct {
		Method string         `json:"method"`
		Params map[string]any `json:"params"`
	}
	if err := json.Unmarshal(line, &msg); err != nil {
		return
	}
	switch msg.Method {
	case "missed":
		r.mu.Lock()
		r.terminals = make(map[string]map[string]any)
		if terms, ok := msg.Params["terminals"].([]any); ok {
			for _, item := range terms {
				if m, ok := item.(map[string]any); ok {
					if addr, _ := m["address"].(string); addr != "" {
						r.terminals[addr] = m
					}
				}
			}
		}
		r.mu.Unlock()
		r.parent.emitSyntheticMissed()
	case "event":
		r.mu.Lock()
		applyMapEvent(r.terminals, msg.Params)
		r.mu.Unlock()
		r.parent.emitRemoteEventLine(r.entry.Alias, line)
	}
}

func (r *remoteShare) wsReadLoop(ctx context.Context, ws *proto.WSConn) error {
	pingDone := make(chan struct{})
	defer close(pingDone)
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
			}
		}
	}()

	for {
		_ = ws.SetReadDeadline(time.Now().Add(45 * time.Second))
		_, payload, err := ws.ReadMessage()
		if err != nil {
			return err
		}
		frames, err := proto.DecodeBinaryFrames(payload)
		if err != nil {
			continue
		}
		for _, f := range frames {
			r.dispatchIncoming(f)
		}
	}
}

func (r *remoteShare) pollLoop(ctx context.Context, guestID, guestSecret string) error {
	var after uint64
	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		resp, err := r.relay.GuestPoll(ctx, guestSecret, r.entry.ShareID, guestID, after, 15)
		if err != nil {
			return err
		}
		if resp.Seq > after {
			after = resp.Seq
		}
		for _, batch := range resp.Batches {
			for _, wf := range batch.Frames {
				f, err := wf.ToFrame()
				if err != nil {
					continue
				}
				r.dispatchIncoming(f)
			}
		}
	}
}

func (r *remoteShare) dispatchIncoming(f proto.Frame) {
	if f.Channel == 0 {
		var resp struct {
			ID     uint64          `json:"id"`
			Result json.RawMessage `json:"result"`
			Error  *proto.RPCError `json:"error"`
		}
		if err := json.Unmarshal(f.Payload, &resp); err != nil {
			return
		}
		r.mu.Lock()
		ch := r.replies[resp.ID]
		delete(r.replies, resp.ID)
		r.mu.Unlock()
		if ch != nil {
			ch <- remoteRPCOutcome{result: resp.Result, err: resp.Error}
		}
		return
	}

	r.mu.Lock()
	ch, ok := r.streams[f.Channel]
	if !ok {
		r.early[f.Channel] = append(r.early[f.Channel], f)
		r.mu.Unlock()
		return
	}
	if f.Kind == proto.KindClose {
		delete(r.streams, f.Channel)
	}
	r.mu.Unlock()

	select {
	case ch <- f:
	default:
	}
	if f.Kind == proto.KindClose {
		close(ch)
	}
}

func (r *remoteShare) registerStream(channel uint32) <-chan proto.Frame {
	ch := make(chan proto.Frame, 256)
	r.mu.Lock()
	early := r.early[channel]
	delete(r.early, channel)
	closedEarly := false
	for _, f := range early {
		select {
		case ch <- f:
		default:
		}
		if f.Kind == proto.KindClose {
			closedEarly = true
		}
	}
	if closedEarly {
		close(ch)
	} else {
		r.streams[channel] = ch
	}
	r.mu.Unlock()
	return ch
}

func (r *remoteShare) unregisterStream(channel uint32) {
	r.mu.Lock()
	if ch, ok := r.streams[channel]; ok {
		delete(r.streams, channel)
		close(ch)
	}
	delete(r.early, channel)
	r.mu.Unlock()
}

func (r *remoteShare) failAllPending(msg string) {
	r.mu.Lock()
	for id, ch := range r.replies {
		ch <- remoteRPCOutcome{err: proto.NewRPCError(-32000, "unavailable", msg)}
		delete(r.replies, id)
	}
	for cid, ch := range r.streams {
		close(ch)
		delete(r.streams, cid)
	}
	r.early = make(map[uint32][]proto.Frame)
	r.mu.Unlock()
}

func (r *remoteShare) sendFrame(f proto.Frame, urgent bool) {
	r.outMu.Lock()
	r.outQueue = append(r.outQueue, f)
	r.outMu.Unlock()
	if urgent {
		select {
		case r.outWake <- struct{}{}:
		default:
		}
	}
}

func (r *remoteShare) pushLoop(ctx context.Context, guestID, guestSecret string) {
	ticker := time.NewTicker(8 * time.Millisecond)
	defer ticker.Stop()

	flush := func() {
		r.outMu.Lock()
		if len(r.outQueue) == 0 {
			r.outMu.Unlock()
			return
		}
		frames := r.outQueue
		ws := r.activeWS
		r.outQueue = nil
		r.outMu.Unlock()

		if ws != nil {
			if err := ws.WriteBinary(proto.EncodeBinaryFrames(frames)); err != nil {
				_ = ws.Close()
			}
			return
		}

		wf := make([]proto.WireFrame, 0, len(frames))
		for _, f := range frames {
			wf = append(wf, proto.ToWireFrame(f))
		}
		pushCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		err := r.relay.GuestPush(pushCtx, guestSecret, proto.GuestPushRequest{
			ShareID: r.entry.ShareID,
			GuestID: guestID,
			Frames:  wf,
		})
		cancel()
		if err != nil && !errors.Is(err, proto.ErrGone) && ctx.Err() == nil {
			log.Printf("[mux:%s] push error: %v", r.entry.Alias, err)
		}
	}

	for {
		select {
		case <-ctx.Done():
			return
		case <-r.outWake:
			flush()
		case <-ticker.C:
			flush()
		}
	}
}

func (r *remoteShare) call(ctx context.Context, method string, params any) (json.RawMessage, *proto.RPCError, error) {
	id := r.nextID.Add(1)
	if params == nil {
		params = map[string]any{}
	}
	reqBytes, err := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"method":  method,
		"params":  params,
	})
	if err != nil {
		return nil, nil, err
	}

	replyCh := make(chan remoteRPCOutcome, 1)
	r.mu.Lock()
	r.replies[id] = replyCh
	r.mu.Unlock()

	r.sendFrame(proto.Frame{Channel: 0, Kind: proto.KindData, Payload: reqBytes}, true)

	select {
	case out := <-replyCh:
		return out.result, out.err, nil
	case <-ctx.Done():
		r.mu.Lock()
		delete(r.replies, id)
		r.mu.Unlock()
		return nil, nil, ctx.Err()
	case <-r.stopCh:
		return nil, proto.NewRPCError(-32000, "unavailable", "shared session closed"), nil
	}
}

// MachineListCLI merges `hc machine ls --json` with entries from joins.json so
// herdr-app's spaces mod also sees joined shares as connected machines.
func MachineListCLI(realHC, joinsPath string, args []string) int {
	cmd := exec.Command(realHC, args...)
	out, err := cmd.Output()
	if err != nil {
		if exitErr, ok := err.(*exec.ExitError); ok {
			_, _ = os.Stderr.Write(exitErr.Stderr)
			return exitErr.ExitCode()
		}
		fmt.Fprintln(os.Stderr, err)
		return 1
	}

	wantsJSON := false
	for _, a := range args {
		if a == "--json" {
			wantsJSON = true
			break
		}
	}
	if !wantsJSON {
		_, _ = os.Stdout.Write(out)
		return 0
	}

	var parsed struct {
		Machines []map[string]any `json:"machines"`
	}
	if err := json.Unmarshal(out, &parsed); err != nil {
		_, _ = os.Stdout.Write(out)
		return 0
	}
	var jf config.JoinsFile
	if raw, err := os.ReadFile(joinsPath); err == nil {
		_ = json.Unmarshal(raw, &jf)
	}
	for _, j := range jf.Joins {
		host := j.RelayURL
		if u, err := url.Parse(j.RelayURL); err == nil && u.Host != "" {
			host = u.Host
		}
		parsed.Machines = append(parsed.Machines, map[string]any{
			"name":     config.SanitizeAlias(j.Alias),
			"id":       "share:" + j.ShareID,
			"host":     host,
			"target":   j.RelayURL,
			"state":    "connected",
			"since_ms": j.AddedAt,
		})
	}
	if parsed.Machines == nil {
		parsed.Machines = []map[string]any{}
	}
	merged, err := json.Marshal(parsed)
	if err != nil {
		_, _ = os.Stdout.Write(out)
		return 0
	}
	_, _ = os.Stdout.Write(append(merged, '\n'))
	return 0
}

func prefixTerminalRecord(rec map[string]any, alias string) map[string]any {
	cp := cloneMap(rec)
	if cp == nil {
		return nil
	}
	if addr, _ := cp["address"].(string); addr != "" && !strings.HasPrefix(addr, alias+"/") {
		cp["address"] = alias + "/" + addr
	}
	if parent, _ := cp["parent"].(string); parent != "" && !strings.HasPrefix(parent, alias+"/") {
		cp["parent"] = alias + "/" + parent
	}
	return cp
}

func applyMapEvent(terminals map[string]map[string]any, params map[string]any) {
	kind, _ := params["type"].(string)
	addr, _ := params["terminal"].(string)
	data, _ := params["data"].(map[string]any)
	if addr == "" {
		return
	}
	switch kind {
	case "created", "restarted":
		if data != nil {
			terminals[addr] = cloneMap(data)
		}
	case "removed":
		delete(terminals, addr)
	case "labels":
		if rec, ok := data["record"].(map[string]any); ok {
			terminals[addr] = cloneMap(rec)
			return
		}
		if t, ok := terminals[addr]; ok && data != nil {
			t["labels"] = data["labels"]
		}
	case "finished", "lost":
		if t, ok := terminals[addr]; ok && data != nil {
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
		if t, ok := terminals[addr]; ok && data != nil {
			for _, k := range []string{"status", "records", "reported"} {
				if v, exists := data[k]; exists {
					t[k] = v
				}
			}
		}
	case "turn":
		if t, ok := terminals[addr]; ok && data != nil {
			t["turn"] = data["turn"]
		}
	case "title":
		if t, ok := terminals[addr]; ok && data != nil {
			t["title"] = data["title"]
		}
	case "keep":
		if t, ok := terminals[addr]; ok && data != nil {
			t["keep"] = data["keep"]
		}
	case "size":
		if t, ok := terminals[addr]; ok && data != nil {
			t["cols"] = data["cols"]
			t["rows"] = data["rows"]
		}
	case "foreground":
		if t, ok := terminals[addr]; ok {
			t["foreground"] = cloneMap(data)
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
