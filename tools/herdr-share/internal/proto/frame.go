package proto

import (
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
)

// Framed protocol constants matching herdr-core / herdr-app (src/hc.rs).
const (
	HeaderSize = 9

	KindData           uint8 = 0
	KindCredit         uint8 = 1
	KindClose          uint8 = 2
	KindResize         uint8 = 3
	KindFocus          uint8 = 4
	KindFacts          uint8 = 5
	KindAutomaticInput uint8 = 6

	MaxFramePayload = 32 * 1024 * 1024 // 32 MiB safety guard
)

// Frame is a single framed message on an `hc connect` stream.
type Frame struct {
	Channel uint32
	Kind    uint8
	Payload []byte
}

// Encode serializes a Frame into `[ch u32 LE][kind u8][len u32 LE][payload]`.
func EncodeFrame(ch uint32, kind uint8, payload []byte) []byte {
	out := make([]byte, HeaderSize+len(payload))
	binary.LittleEndian.PutUint32(out[0:4], ch)
	out[4] = kind
	binary.LittleEndian.PutUint32(out[5:9], uint32(len(payload)))
	copy(out[HeaderSize:], payload)
	return out
}

// WriteFrame writes a Frame to w.
func WriteFrame(w io.Writer, f Frame) error {
	buf := EncodeFrame(f.Channel, f.Kind, f.Payload)
	_, err := w.Write(buf)
	return err
}

// ReadFrame reads one framed message from r.
func ReadFrame(r io.Reader) (Frame, error) {
	var hdr [HeaderSize]byte
	if _, err := io.ReadFull(r, hdr[:]); err != nil {
		return Frame{}, err
	}
	ch := binary.LittleEndian.Uint32(hdr[0:4])
	kind := hdr[4]
	length := binary.LittleEndian.Uint32(hdr[5:9])
	if length > MaxFramePayload {
		return Frame{}, fmt.Errorf("frame payload too large: %d", length)
	}
	payload := make([]byte, length)
	if length > 0 {
		if _, err := io.ReadFull(r, payload); err != nil {
			return Frame{}, err
		}
	}
	return Frame{Channel: ch, Kind: kind, Payload: payload}, nil
}

// WireFrame is the JSON-friendly representation sent over pure HTTP GET/POST.
type WireFrame struct {
	Ch   uint32 `json:"ch"`
	Kind uint8  `json:"kind"`
	B64  string `json:"b64,omitempty"`
}

func ToWireFrame(f Frame) WireFrame {
	var b64 string
	if len(f.Payload) > 0 {
		b64 = base64.StdEncoding.EncodeToString(f.Payload)
	}
	return WireFrame{Ch: f.Channel, Kind: f.Kind, B64: b64}
}

func (wf WireFrame) ToFrame() (Frame, error) {
	var payload []byte
	if wf.B64 != "" {
		var err error
		payload, err = base64.StdEncoding.DecodeString(wf.B64)
		if err != nil {
			return Frame{}, err
		}
	}
	return Frame{Channel: wf.Ch, Kind: wf.Kind, Payload: payload}, nil
}

// JSON-RPC 2.0 envelope structs used on channel 0.
type RPCRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type RPCResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *RPCError       `json:"error,omitempty"`
}

type RPCError struct {
	Code    int            `json:"code"`
	Message string         `json:"message"`
	Data    map[string]any `json:"data,omitempty"`
}

func NewRPCError(code int, kind, message string) *RPCError {
	return &RPCError{
		Code:    code,
		Message: message,
		Data:    map[string]any{"kind": kind},
	}
}

func MarshalRPCResult(id json.RawMessage, result any) ([]byte, error) {
	raw, err := json.Marshal(result)
	if err != nil {
		return nil, err
	}
	return json.Marshal(RPCResponse{
		JSONRPC: "2.0",
		ID:      id,
		Result:  raw,
	})
}

func MarshalRPCError(id json.RawMessage, rpcErr *RPCError) ([]byte, error) {
	return json.Marshal(RPCResponse{
		JSONRPC: "2.0",
		ID:      id,
		Error:   rpcErr,
	})
}

// UsesMethods are the 9 methods herdr-app checks during `hello` (src/hc.rs USES).
var UsesMethods = []string{
	"hello",
	"terminal.run",
	"terminal.list",
	"terminal.get",
	"terminal.kill",
	"terminal.label",
	"terminal.attach",
	"terminal.keep",
	"doc.get",
	"doc.set",
	"events.subscribe",
	"machine.list",
	"server.status",
}
