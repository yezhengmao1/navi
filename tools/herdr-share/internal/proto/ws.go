package proto

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"
)

const wsGUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

// WebSocket opcodes (RFC 6455).
const (
	WSOpContinuation = 0x0
	WSOpText         = 0x1
	WSOpBinary       = 0x2
	WSOpClose        = 0x8
	WSOpPing         = 0x9
	WSOpPong         = 0xA
)

const maxWSMessageBytes = 16 * 1024 * 1024

// WSConn is a minimal, zero-dependency RFC 6455 WebSocket connection.
type WSConn struct {
	conn     net.Conn
	br       *bufio.Reader
	isClient bool

	writeMu sync.Mutex
	closed  bool
}

func computeWSAccept(key string) string {
	h := sha1.New()
	_, _ = h.Write([]byte(strings.TrimSpace(key) + wsGUID))
	return base64.StdEncoding.EncodeToString(h.Sum(nil))
}

// UpgradeWS upgrades an incoming HTTP/1.1 request to a WebSocket connection.
func UpgradeWS(w http.ResponseWriter, r *http.Request) (*WSConn, error) {
	if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		http.Error(w, "websocket upgrade required", http.StatusUpgradeRequired)
		return nil, errors.New("missing Upgrade: websocket header")
	}
	key := strings.TrimSpace(r.Header.Get("Sec-WebSocket-Key"))
	if key == "" {
		http.Error(w, "missing Sec-WebSocket-Key", http.StatusBadRequest)
		return nil, errors.New("missing Sec-WebSocket-Key")
	}
	hj, ok := w.(http.Hijacker)
	if !ok {
		http.Error(w, "hijacking unsupported", http.StatusInternalServerError)
		return nil, errors.New("response writer does not support hijacking")
	}
	conn, rw, err := hj.Hijack()
	if err != nil {
		return nil, err
	}
	if tcp, ok := conn.(*net.TCPConn); ok {
		_ = tcp.SetNoDelay(true)
	}

	accept := computeWSAccept(key)
	resp := "HTTP/1.1 101 Switching Protocols\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Accept: " + accept + "\r\n\r\n"
	if _, err := rw.WriteString(resp); err != nil {
		_ = conn.Close()
		return nil, err
	}
	if err := rw.Flush(); err != nil {
		_ = conn.Close()
		return nil, err
	}
	return &WSConn{
		conn:     conn,
		br:       rw.Reader,
		isClient: false,
	}, nil
}

// DialWS opens an RFC 6455 WebSocket connection over HTTP/1.1 (ws/http or wss/https),
// preserving full path prefixes and query strings for path-based reverse proxies.
func DialWS(ctx context.Context, rawURL string, headers map[string]string) (*WSConn, error) {
	u, err := url.Parse(rawURL)
	if err != nil {
		return nil, err
	}
	useTLS := false
	switch strings.ToLower(u.Scheme) {
	case "https", "wss":
		useTLS = true
	case "http", "ws":
		useTLS = false
	default:
		return nil, fmt.Errorf("unsupported scheme %q", u.Scheme)
	}

	hostPort := u.Host
	hostname := u.Hostname()
	if u.Port() == "" {
		if useTLS {
			hostPort = net.JoinHostPort(hostname, "443")
		} else {
			hostPort = net.JoinHostPort(hostname, "80")
		}
	}

	dialer := &net.Dialer{Timeout: 8 * time.Second, KeepAlive: 30 * time.Second}
	var conn net.Conn
	if useTLS {
		tlsCfg := &tls.Config{
			ServerName: hostname,
			NextProtos: []string{"http/1.1"}, // Force HTTP/1.1 for RFC 6455 Upgrade
		}
		if os.Getenv("HERDR_INSECURE_TLS") == "1" {
			tlsCfg.InsecureSkipVerify = true
		}
		tlsDialer := &tls.Dialer{NetDialer: dialer, Config: tlsCfg}
		conn, err = tlsDialer.DialContext(ctx, "tcp", hostPort)
	} else {
		conn, err = dialer.DialContext(ctx, "tcp", hostPort)
	}
	if err != nil {
		return nil, err
	}
	if tcp, ok := conn.(*net.TCPConn); ok {
		_ = tcp.SetNoDelay(true)
	}

	// Enforce handshake deadline.
	deadline := time.Now().Add(8 * time.Second)
	if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
		deadline = d
	}
	_ = conn.SetDeadline(deadline)

	var keyBytes [16]byte
	_, _ = rand.Read(keyBytes[:])
	key := base64.StdEncoding.EncodeToString(keyBytes[:])

	reqPath := u.RequestURI()
	var req strings.Builder
	fmt.Fprintf(&req, "GET %s HTTP/1.1\r\n", reqPath)
	fmt.Fprintf(&req, "Host: %s\r\n", u.Host)
	req.WriteString("Upgrade: websocket\r\n")
	req.WriteString("Connection: Upgrade\r\n")
	fmt.Fprintf(&req, "Sec-WebSocket-Key: %s\r\n", key)
	req.WriteString("Sec-WebSocket-Version: 13\r\n")
	for k, v := range headers {
		if v != "" {
			fmt.Fprintf(&req, "%s: %s\r\n", k, v)
		}
	}
	req.WriteString("\r\n")

	if _, err := conn.Write([]byte(req.String())); err != nil {
		_ = conn.Close()
		return nil, err
	}

	br := bufio.NewReaderSize(conn, 64*1024)
	resp, err := http.ReadResponse(br, &http.Request{Method: http.MethodGet})
	if err != nil {
		_ = conn.Close()
		return nil, fmt.Errorf("ws handshake read: %w", err)
	}
	if resp.StatusCode == http.StatusGone {
		_ = conn.Close()
		return nil, ErrGone
	}
	if resp.StatusCode != http.StatusSwitchingProtocols {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		_ = resp.Body.Close()
		_ = conn.Close()
		return nil, fmt.Errorf("ws upgrade rejected (HTTP %d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	expectedAccept := computeWSAccept(key)
	if strings.TrimSpace(resp.Header.Get("Sec-WebSocket-Accept")) != expectedAccept {
		_ = conn.Close()
		return nil, errors.New("ws invalid Sec-WebSocket-Accept")
	}

	_ = conn.SetDeadline(time.Time{})
	return &WSConn{
		conn:     conn,
		br:       br,
		isClient: true,
	}, nil
}

func (c *WSConn) Close() error {
	c.writeMu.Lock()
	if !c.closed {
		c.closed = true
		_ = c.writeFrameLocked(WSOpClose, nil)
	}
	c.writeMu.Unlock()
	return c.conn.Close()
}

func (c *WSConn) SetReadDeadline(t time.Time) error {
	return c.conn.SetReadDeadline(t)
}

func (c *WSConn) WriteText(payload []byte) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	if c.closed {
		return net.ErrClosed
	}
	return c.writeFrameLocked(WSOpText, payload)
}

func (c *WSConn) WriteBinary(payload []byte) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	if c.closed {
		return net.ErrClosed
	}
	return c.writeFrameLocked(WSOpBinary, payload)
}

func (c *WSConn) WritePing(payload []byte) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	if c.closed {
		return net.ErrClosed
	}
	return c.writeFrameLocked(WSOpPing, payload)
}

func (c *WSConn) writeFrameLocked(opcode byte, payload []byte) error {
	var hdr [14]byte
	hdr[0] = 0x80 | (opcode & 0x0f) // FIN = 1
	n := len(payload)
	idx := 2
	var maskBit byte
	if c.isClient {
		maskBit = 0x80
	}
	switch {
	case n < 126:
		hdr[1] = maskBit | byte(n)
	case n <= 65535:
		hdr[1] = maskBit | 126
		binary.BigEndian.PutUint16(hdr[2:4], uint16(n))
		idx = 4
	default:
		hdr[1] = maskBit | 127
		binary.BigEndian.PutUint64(hdr[2:10], uint64(n))
		idx = 10
	}

	var maskKey [4]byte
	if c.isClient {
		_, _ = rand.Read(maskKey[:])
		copy(hdr[idx:idx+4], maskKey[:])
		idx += 4
	}

	_ = c.conn.SetWriteDeadline(time.Now().Add(15 * time.Second))
	if !c.isClient {
		if _, err := c.conn.Write(hdr[:idx]); err != nil {
			return err
		}
		if n > 0 {
			if _, err := c.conn.Write(payload); err != nil {
				return err
			}
		}
		return nil
	}

	// Client frames must be masked; combine header + masked payload into one write to avoid extra packets.
	buf := make([]byte, idx+n)
	copy(buf[:idx], hdr[:idx])
	for i := 0; i < n; i++ {
		buf[idx+i] = payload[i] ^ maskKey[i&3]
	}
	_, err := c.conn.Write(buf)
	return err
}

// ReadMessage reads the next complete text or binary message, automatically handling Ping/Pong/Close
// and fragmented frames.
func (c *WSConn) ReadMessage() (byte, []byte, error) {
	var msgOp byte
	var acc []byte

	for {
		var hdr [2]byte
		if _, err := io.ReadFull(c.br, hdr[:]); err != nil {
			return 0, nil, err
		}
		fin := (hdr[0] & 0x80) != 0
		opcode := hdr[0] & 0x0f
		masked := (hdr[1] & 0x80) != 0
		length := uint64(hdr[1] & 0x7f)

		switch length {
		case 126:
			var ext [2]byte
			if _, err := io.ReadFull(c.br, ext[:]); err != nil {
				return 0, nil, err
			}
			length = uint64(binary.BigEndian.Uint16(ext[:]))
		case 127:
			var ext [8]byte
			if _, err := io.ReadFull(c.br, ext[:]); err != nil {
				return 0, nil, err
			}
			length = binary.BigEndian.Uint64(ext[:])
		}
		if length > maxWSMessageBytes || uint64(len(acc))+length > maxWSMessageBytes {
			return 0, nil, errors.New("ws message too large")
		}

		var maskKey [4]byte
		if masked {
			if _, err := io.ReadFull(c.br, maskKey[:]); err != nil {
				return 0, nil, err
			}
		}
		payload := make([]byte, length)
		if length > 0 {
			if _, err := io.ReadFull(c.br, payload); err != nil {
				return 0, nil, err
			}
		}
		if masked {
			for i := range payload {
				payload[i] ^= maskKey[i&3]
			}
		}

		switch opcode {
		case WSOpPing:
			c.writeMu.Lock()
			if !c.closed {
				_ = c.writeFrameLocked(WSOpPong, payload)
			}
			c.writeMu.Unlock()
			continue
		case WSOpPong:
			continue
		case WSOpClose:
			return 0, nil, io.EOF
		case WSOpText, WSOpBinary:
			msgOp = opcode
			if fin && len(acc) == 0 {
				return msgOp, payload, nil
			}
			acc = append(acc, payload...)
			if fin {
				return msgOp, acc, nil
			}
		case WSOpContinuation:
			acc = append(acc, payload...)
			if fin {
				return msgOp, acc, nil
			}
		default:
			return 0, nil, fmt.Errorf("unsupported ws opcode %d", opcode)
		}
	}
}

// WSURL converts an http(s) Relay URL + path into a ws(s) URL preserving path prefixes.
func (c *RelayClient) WSURL(pathAndQuery string) string {
	base := c.BaseURL
	switch {
	case strings.HasPrefix(base, "https://"):
		base = "wss://" + strings.TrimPrefix(base, "https://")
	case strings.HasPrefix(base, "http://"):
		base = "ws://" + strings.TrimPrefix(base, "http://")
	}
	return base + pathAndQuery
}

// EncodeBinaryFrames packs multiple hc Frames into a compact raw binary WebSocket message
// (zero base64 and zero JSON overhead).
func EncodeBinaryFrames(frames []Frame) []byte {
	total := 0
	for _, f := range frames {
		total += HeaderSize + len(f.Payload)
	}
	out := make([]byte, 0, total)
	for _, f := range frames {
		out = append(out, EncodeFrame(f.Channel, f.Kind, f.Payload)...)
	}
	return out
}

// DecodeBinaryFrames unpacks one or more concatenated hc Frames from a binary WebSocket message.
func DecodeBinaryFrames(data []byte) ([]Frame, error) {
	var frames []Frame
	off := 0
	for off < len(data) {
		if len(data)-off < HeaderSize {
			return nil, errors.New("truncated binary ws frame header")
		}
		ch := binary.LittleEndian.Uint32(data[off : off+4])
		kind := data[off+4]
		n := int(binary.LittleEndian.Uint32(data[off+5 : off+9]))
		off += HeaderSize
		if n < 0 || len(data)-off < n {
			return nil, errors.New("truncated binary ws frame payload")
		}
		payload := make([]byte, n)
		copy(payload, data[off:off+n])
		off += n
		frames = append(frames, Frame{Channel: ch, Kind: kind, Payload: payload})
	}
	return frames, nil
}

// HostWSPacket is a compact binary packet on /api/host/ws:
// [type u8][guestIDLen u16 LE][guestID bytes][raw payload bytes]
// Types: 1 = guest_frames (binary hc frames), 2 = guest_join (payload = guest name), 3 = guest_leave.
const (
	WSPktFrames     uint8 = 1
	WSPktGuestJoin  uint8 = 2
	WSPktGuestLeave uint8 = 3
)

func EncodeHostWSPacket(pktType uint8, guestID string, payload []byte) []byte {
	gid := []byte(guestID)
	out := make([]byte, 1+2+len(gid)+len(payload))
	out[0] = pktType
	binary.LittleEndian.PutUint16(out[1:3], uint16(len(gid)))
	copy(out[3:3+len(gid)], gid)
	copy(out[3+len(gid):], payload)
	return out
}

func DecodeHostWSPacket(data []byte) (uint8, string, []byte, error) {
	if len(data) < 3 {
		return 0, "", nil, errors.New("host ws packet too short")
	}
	pktType := data[0]
	gidLen := int(binary.LittleEndian.Uint16(data[1:3]))
	if len(data) < 3+gidLen {
		return 0, "", nil, errors.New("host ws packet truncated guest id")
	}
	guestID := string(data[3 : 3+gidLen])
	payload := data[3+gidLen:]
	return pktType, guestID, payload, nil
}
