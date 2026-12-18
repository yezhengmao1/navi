package hcclient

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"sync"
	"sync/atomic"
	"time"

	"herdr-share/internal/proto"
)

// StreamEvent represents one message arriving on an attached or subscribed channel.
type StreamEvent struct {
	Kind    uint8
	Payload []byte
	Closed  bool
	Lost    bool
}

// Client manages one framed `hc connect` child process.
type Client struct {
	Hello map[string]any

	cmd      *exec.Cmd
	writeCh  chan []byte
	nextID   atomic.Uint64
	done     chan struct{}
	closeErr error

	mu      sync.Mutex
	closed  bool
	replies map[uint64]chan rpcOutcome
	streams map[uint32]chan StreamEvent
	early   map[uint32][]StreamEvent
}

type rpcOutcome struct {
	result json.RawMessage
	err    *proto.RPCError
}

// Connect spawns `<hcBin> connect`, performs the framed `hello` handshake, and starts I/O loops.
func Connect(hcBin string) (*Client, error) {
	cmd := exec.Command(hcBin, "connect")
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, fmt.Errorf("hc stdin pipe: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, fmt.Errorf("hc stdout pipe: %w", err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return nil, fmt.Errorf("hc stderr pipe: %w", err)
	}
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("start %q connect: %w", hcBin, err)
	}

	var stderrBuf []byte
	var stderrMu sync.Mutex
	go func() {
		buf := make([]byte, 4096)
		for {
			n, rerr := stderr.Read(buf)
			if n > 0 {
				stderrMu.Lock()
				if len(stderrBuf) < 65536 {
					stderrBuf = append(stderrBuf, buf[:n]...)
				}
				stderrMu.Unlock()
			}
			if rerr != nil {
				return
			}
		}
	}()

	reader := bufio.NewReaderSize(stdout, 64*1024)
	if _, err := stdin.Write([]byte("{\"jsonrpc\":\"2.0\",\"id\":0,\"method\":\"hello\",\"params\":{\"framed\":true}}\n")); err != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		return nil, fmt.Errorf("write hc hello: %w", err)
	}
	line, err := reader.ReadBytes('\n')
	if err != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		time.Sleep(50 * time.Millisecond)
		stderrMu.Lock()
		se := string(stderrBuf)
		stderrMu.Unlock()
		if se != "" {
			return nil, fmt.Errorf("read hc hello: %w (%s)", err, se)
		}
		return nil, fmt.Errorf("read hc hello: %w", err)
	}

	var helloResp struct {
		Result map[string]any  `json:"result"`
		Error  *proto.RPCError `json:"error"`
	}
	if err := json.Unmarshal(line, &helloResp); err != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		return nil, fmt.Errorf("decode hc hello: %w", err)
	}
	if helloResp.Error != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		return nil, fmt.Errorf("hc refused hello: %s", helloResp.Error.Message)
	}

	c := &Client{
		Hello:   helloResp.Result,
		cmd:     cmd,
		writeCh: make(chan []byte, 512),
		done:    make(chan struct{}),
		replies: make(map[uint64]chan rpcOutcome),
		streams: make(map[uint32]chan StreamEvent),
		early:   make(map[uint32][]StreamEvent),
	}

	go c.writeLoop(stdin)
	go c.readLoop(reader)
	return c, nil
}

func (c *Client) writeLoop(w io.WriteCloser) {
	defer w.Close()
	for {
		select {
		case data, ok := <-c.writeCh:
			if !ok {
				return
			}
			if _, err := w.Write(data); err != nil {
				return
			}
		case <-c.done:
			return
		}
	}
}

func (c *Client) readLoop(r io.Reader) {
	defer func() {
		c.mu.Lock()
		c.closed = true
		for id, ch := range c.replies {
			ch <- rpcOutcome{err: proto.NewRPCError(-32000, "unavailable", "lost hc connection")}
			delete(c.replies, id)
		}
		for cid, ch := range c.streams {
			select {
			case ch <- StreamEvent{Lost: true, Closed: true}:
			default:
			}
			close(ch)
			delete(c.streams, cid)
		}
		c.mu.Unlock()
		close(c.done)
	}()

	for {
		f, err := proto.ReadFrame(r)
		if err != nil {
			c.closeErr = err
			return
		}
		if f.Channel == 0 {
			var resp struct {
				ID     uint64          `json:"id"`
				Result json.RawMessage `json:"result"`
				Error  *proto.RPCError `json:"error"`
			}
			if err := json.Unmarshal(f.Payload, &resp); err != nil {
				continue
			}
			c.mu.Lock()
			ch := c.replies[resp.ID]
			delete(c.replies, resp.ID)
			c.mu.Unlock()
			if ch != nil {
				ch <- rpcOutcome{result: resp.Result, err: resp.Error}
			}
			continue
		}

		ev := StreamEvent{
			Kind:    f.Kind,
			Payload: f.Payload,
			Closed:  f.Kind == proto.KindClose,
		}

		c.mu.Lock()
		ch, ok := c.streams[f.Channel]
		if !ok {
			c.early[f.Channel] = append(c.early[f.Channel], ev)
			c.mu.Unlock()
			continue
		}
		if ev.Closed {
			delete(c.streams, f.Channel)
		}
		c.mu.Unlock()

		// Non-blocking fallback avoids wedging the reader if a slow consumer stalls.
		select {
		case ch <- ev:
		default:
			if ev.Closed {
				// Ensure close is observable by closing the channel below.
			}
		}
		if ev.Closed {
			close(ch)
		}
	}
}

func (c *Client) Done() <-chan struct{} {
	return c.done
}

func (c *Client) Close() error {
	c.mu.Lock()
	wasClosed := c.closed
	c.closed = true
	c.mu.Unlock()
	if !wasClosed {
		if c.cmd != nil && c.cmd.Process != nil {
			_ = c.cmd.Process.Kill()
			_ = c.cmd.Wait()
		}
	}
	return nil
}

func (c *Client) SendFrame(ch uint32, kind uint8, payload []byte) error {
	raw := proto.EncodeFrame(ch, kind, payload)
	select {
	case c.writeCh <- raw:
		return nil
	case <-c.done:
		return errors.New("hc connection closed")
	}
}

func (c *Client) SendCredit(ch uint32, n uint32) error {
	var b [4]byte
	binary.LittleEndian.PutUint32(b[:], n)
	return c.SendFrame(ch, proto.KindCredit, b[:])
}

// Call invokes a JSON-RPC 2.0 method on channel 0.
func (c *Client) Call(ctx context.Context, method string, params any) (json.RawMessage, *proto.RPCError, error) {
	id := c.nextID.Add(1)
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

	replyCh := make(chan rpcOutcome, 1)
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return nil, proto.NewRPCError(-32000, "unavailable", "lost hc connection"), nil
	}
	c.replies[id] = replyCh
	c.mu.Unlock()

	if err := c.SendFrame(0, proto.KindData, reqBytes); err != nil {
		c.mu.Lock()
		delete(c.replies, id)
		c.mu.Unlock()
		return nil, nil, err
	}

	select {
	case out := <-replyCh:
		return out.result, out.err, nil
	case <-ctx.Done():
		c.mu.Lock()
		delete(c.replies, id)
		c.mu.Unlock()
		return nil, nil, ctx.Err()
	case <-c.done:
		return nil, proto.NewRPCError(-32000, "unavailable", "lost hc connection"), nil
	}
}

// RegisterStream binds a channel ID returned by events.subscribe or terminal.attach.
func (c *Client) RegisterStream(channel uint32) <-chan StreamEvent {
	ch := make(chan StreamEvent, 256)
	c.mu.Lock()
	early := c.early[channel]
	delete(c.early, channel)
	closedEarly := false
	for _, ev := range early {
		select {
		case ch <- ev:
		default:
		}
		if ev.Closed {
			closedEarly = true
		}
	}
	if closedEarly || c.closed {
		close(ch)
	} else {
		c.streams[channel] = ch
	}
	c.mu.Unlock()
	return ch
}

// UnregisterStream stops delivering frames for channel and sends CLOSE to hc.
func (c *Client) UnregisterStream(channel uint32) {
	c.mu.Lock()
	delete(c.streams, channel)
	delete(c.early, channel)
	c.mu.Unlock()
	_ = c.SendFrame(channel, proto.KindClose, nil)
}
