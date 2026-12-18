package host

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// ChatMessage is one normalized structured entry rendered by the Web Workbench (and Bot API).
type ChatMessage struct {
	ID        string     `json:"id"`
	Role      string     `json:"role"` // "user", "assistant", "tool", "compaction", "system"
	Timestamp string     `json:"timestamp,omitempty"`
	Model     string     `json:"model,omitempty"`
	Text      string     `json:"text,omitempty"`
	Thinking  string     `json:"thinking,omitempty"`
	ToolCalls []ToolCall `json:"tool_calls,omitempty"`
	ToolName  string     `json:"tool_name,omitempty"`
	IsError   bool       `json:"is_error,omitempty"`
	Duration  int64      `json:"duration_ms,omitempty"`
}

type ToolCall struct {
	ID   string `json:"id,omitempty"`
	Name string `json:"name"`
	Args string `json:"args,omitempty"`
}

// SessionHistoryResult is returned by `share.history`.
type SessionHistoryResult struct {
	Terminal      string        `json:"terminal"`
	Title         string        `json:"title"`
	App           string        `json:"app"`
	Status        string        `json:"status"`
	StatusMsg     string        `json:"status_msg,omitempty"`
	Turn          uint64        `json:"turn"`
	Structured    bool          `json:"structured"`
	SessionName   string        `json:"session_name,omitempty"`
	Messages      []ChatMessage `json:"messages"`
	LiveScreen    string        `json:"live_screen,omitempty"`
	LiveScreenHow string        `json:"live_screen_how,omitempty"`
}

// Remote Python helper executed via `hc machine.exec` (read-only) to locate and parse
// ONLY the matching Pi JSONL session file on a remote machine (e.g. dev-box).
const piReadPythonScript = `
import glob, json, os, re, sys

cwd = sys.argv[1]
want_name = sys.argv[2].strip()
want_title = sys.argv[3].strip()
created_ms = int(sys.argv[4]) if len(sys.argv) > 4 and sys.argv[4].isdigit() else 0
limit = int(sys.argv[5]) if len(sys.argv) > 5 and sys.argv[5].isdigit() else 60
cached_path = sys.argv[6].strip() if len(sys.argv) > 6 else ""

base = os.path.expanduser("~/.pi/agent/sessions")

def slug_cwd(p):
    # Pi slugs "/srv/work/demo-app" -> "--srv-work-demo-app--"
    s = p.strip().strip("/").replace("/", "-").replace("\\", "-").replace(":", "-")
    return f"--{s}--"

def extract_name_from_title(t):
    # e.g. "π - worker-1 - demo-app" -> "worker-1"
    t = re.sub(r"^[π\s\-·•]+", "", t).strip()
    parts = [x.strip() for x in t.split(" - ") if x.strip()]
    return parts[0] if parts else t

def inspect_file(path):
    sname = ""
    ts_str = ""
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            for i, line in enumerate(f):
                if i == 0:
                    try:
                        o = json.loads(line)
                        ts_str = str(o.get("timestamp") or "")
                    except Exception:
                        pass
                if '"session_info"' in line:
                    try:
                        o = json.loads(line)
                        if o.get("type") == "session_info" and o.get("name"):
                            sname = str(o["name"]).strip()
                    except Exception:
                        pass
    except Exception:
        return "", ""
    return sname, ts_str

def pick_file():
    if cached_path and os.path.isfile(cached_path) and os.path.abspath(cached_path).startswith(os.path.abspath(base)):
        return cached_path, inspect_file(cached_path)[0]
    search_dirs = []
    if cwd:
        d = os.path.join(base, slug_cwd(cwd))
        if os.path.isdir(d):
            search_dirs.append(d)
    if not search_dirs and os.path.isdir(base):
        search_dirs.append(base)
    files = []
    for d in search_dirs:
        files.extend(glob.glob(os.path.join(d, "**", "*.jsonl"), recursive=True))
    files = sorted(set(files), key=lambda p: os.path.getmtime(p), reverse=True)[:40]
    if not files:
        return "", ""

    title_name = extract_name_from_title(want_title)
    candidates = []
    for p in files:
        sname, ts_str = inspect_file(p)
        score = 0
        if want_name and sname == want_name:
            score = 100
        elif title_name and sname == title_name:
            score = 95
        elif want_name and sname and (want_name in sname or sname in want_name):
            score = 80
        elif title_name and sname and (title_name in sname or sname in title_name):
            score = 75
        elif created_ms > 0 and ts_str:
            # Fallback: ISO timestamp proximity to terminal created_ms
            try:
                from datetime import datetime, timezone
                dt = datetime.fromisoformat(ts_str.replace("Z", "+00:00"))
                diff = abs(int(dt.timestamp() * 1000) - created_ms)
                if diff < 120000:
                    score = 60 - min(50, diff // 2500)
            except Exception:
                pass
        if score > 0:
            candidates.append((score, os.path.getmtime(p), p, sname))
    if not candidates:
        return "", ""
    candidates.sort(key=lambda x: (x[0], x[1]), reverse=True)
    return candidates[0][2], candidates[0][3]

def parse_messages(path, limit):
    msgs = []
    with open(path, encoding="utf-8", errors="replace") as f:
        for idx, line in enumerate(f):
            try:
                obj = json.loads(line)
            except Exception:
                continue
            t = obj.get("type")
            eid = str(obj.get("id") or f"e{idx}")
            ts = str(obj.get("timestamp") or "")
            if t == "compaction":
                summary = str(obj.get("summary") or "").strip()
                if summary:
                    msgs.append({"id": eid, "role": "compaction", "timestamp": ts, "text": summary[:3000]})
                continue
            if t != "message":
                continue
            m = obj.get("message")
            if not isinstance(m, dict):
                continue
            role = str(m.get("role") or "")
            if role == "system":
                continue
            content = m.get("content")
            if role == "user":
                parts = []
                if isinstance(content, str):
                    parts.append(content)
                elif isinstance(content, list):
                    for c in content:
                        if isinstance(c, dict) and c.get("type") == "text" and c.get("text"):
                            parts.append(str(c["text"]))
                text = "\n".join(parts).strip()
                if text:
                    msgs.append({"id": eid, "role": "user", "timestamp": ts, "text": text[:16000]})
            elif role == "assistant":
                texts, thinks, calls = [], [], []
                if isinstance(content, str):
                    texts.append(content)
                elif isinstance(content, list):
                    for c in content:
                        if not isinstance(c, dict):
                            continue
                        ct = c.get("type")
                        if ct == "text" and c.get("text"):
                            texts.append(str(c["text"]))
                        elif ct in ("thinking", "reasoning") and (c.get("thinking") or c.get("text")):
                            thinks.append(str(c.get("thinking") or c.get("text")))
                        elif ct == "toolCall":
                            args_obj = c.get("arguments")
                            args_s = json.dumps(args_obj, ensure_ascii=False) if isinstance(args_obj, (dict, list)) else str(args_obj or "")
                            if len(args_s) > 400:
                                args_s = args_s[:400] + "..."
                            calls.append({"id": str(c.get("id") or ""), "name": str(c.get("name") or "tool"), "args": args_s})
                text = "\n".join(texts).strip()
                thinking = "\n".join(thinks).strip()
                if text or thinking or calls:
                    item = {"id": eid, "role": "assistant", "timestamp": ts, "model": str(m.get("model") or "")}
                    if text:
                        item["text"] = text[:24000]
                    if thinking:
                        item["thinking"] = thinking[:6000]
                    if calls:
                        item["tool_calls"] = calls
                    if isinstance(m.get("durationMs"), (int, float)):
                        item["duration_ms"] = int(m["durationMs"])
                    msgs.append(item)
            elif role == "toolResult":
                parts = []
                if isinstance(content, str):
                    parts.append(content)
                elif isinstance(content, list):
                    for c in content:
                        if isinstance(c, dict) and c.get("type") == "text" and c.get("text"):
                            parts.append(str(c["text"]))
                text = "\n".join(parts).strip()
                if len(text) > 2500:
                    text = text[:2500] + "\n... (truncated)"
                msgs.append({
                    "id": eid,
                    "role": "tool",
                    "timestamp": ts,
                    "tool_name": str(m.get("toolName") or "tool"),
                    "is_error": bool(m.get("isError")),
                    "text": text,
                })
    if limit > 0 and len(msgs) > limit:
        msgs = msgs[-limit:]
    return msgs

path, sname = pick_file()
if not path:
    print(json.dumps({"found": False}))
else:
    msgs = parse_messages(path, limit)
    print(json.dumps({"found": True, "path": path, "session_name": sname, "messages": msgs}, ensure_ascii=False))
`

func (h *Host) readPiStructuredHistory(ctx context.Context, localID string, term map[string]any, limit int) (bool, string, []ChatMessage) {
	statusMap, _ := term["status"].(map[string]any)
	app, _ := statusMap["app"].(string)
	wantMsg, _ := statusMap["msg"].(string)
	wantTitle, _ := term["title"].(string)
	cwd, _ := term["cwd"].(string)
	fgName := ""
	if fg, ok := term["foreground"].(map[string]any); ok {
		if fgCwd, _ := fg["cwd"].(string); fgCwd != "" {
			cwd = fgCwd
		}
		fgName, _ = fg["name"].(string)
	}
	if app != "pi" && fgName != "pi" && !strings.HasPrefix(wantTitle, "π") {
		return false, "", nil
	}
	var createdMs int64
	if cm, ok := term["created_ms"].(float64); ok {
		createdMs = int64(cm)
	}

	h.mu.RLock()
	cachedPath := h.piSessionPath[localID]
	h.mu.RUnlock()

	if limit <= 0 || limit > 200 {
		limit = 60
	}

	if h.opts.Machine == "" {
		return h.readLocalPiJSONL(localID, cwd, wantMsg, wantTitle, createdMs, limit, cachedPath)
	}

	// Remote machine (e.g. dev-box): invoke read-only python parser through hc's existing machine.exec.
	b64Script := base64.StdEncoding.EncodeToString([]byte(piReadPythonScript))
	pyLoader := fmt.Sprintf("import base64,sys; exec(base64.b64decode('%s').decode())", b64Script)
	execCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()

	raw, rpcErr, err := h.hc.Call(execCtx, "machine.exec", map[string]any{
		"on":      h.opts.Machine,
		"argv":    []string{"python3", "-c", pyLoader, cwd, wantMsg, wantTitle, fmt.Sprintf("%d", createdMs), fmt.Sprintf("%d", limit), cachedPath},
		"timeout": 7,
	})
	if err != nil || rpcErr != nil {
		return false, "", nil
	}

	var execRes struct {
		Code   int    `json:"code"`
		Stdout string `json:"stdout"`
	}
	if err := json.Unmarshal(raw, &execRes); err != nil || execRes.Code != 0 {
		return false, "", nil
	}
	stdoutBytes, err := base64.StdEncoding.DecodeString(execRes.Stdout)
	if err != nil {
		stdoutBytes = []byte(execRes.Stdout)
	}

	var parsed struct {
		Found       bool          `json:"found"`
		Path        string        `json:"path"`
		SessionName string        `json:"session_name"`
		Messages    []ChatMessage `json:"messages"`
	}
	if err := json.Unmarshal(stdoutBytes, &parsed); err != nil || !parsed.Found {
		return false, "", nil
	}
	if parsed.Path != "" {
		h.mu.Lock()
		h.piSessionPath[localID] = parsed.Path
		h.mu.Unlock()
	}
	return true, parsed.SessionName, parsed.Messages
}

func (h *Host) readLocalPiJSONL(localID, cwd, wantMsg, wantTitle string, createdMs int64, limit int, cachedPath string) (bool, string, []ChatMessage) {
	homeDir, err := os.UserHomeDir()
	if err != nil {
		return false, "", nil
	}
	base := filepath.Join(homeDir, ".pi", "agent", "sessions")
	path := cachedPath
	if path == "" || !fileExists(path) {
		slug := "--" + strings.NewReplacer("/", "-", "\\", "-", ":", "-").Replace(strings.Trim(cwd, "/\\")) + "--"
		dir := filepath.Join(base, slug)
		var files []string
		if matches, err := filepath.Glob(filepath.Join(dir, "*.jsonl")); err == nil {
			files = append(files, matches...)
		}
		if len(files) == 0 {
			return false, "", nil
		}
		sort.Slice(files, func(i, j int) bool {
			ii, _ := os.Stat(files[i])
			ij, _ := os.Stat(files[j])
			if ii == nil || ij == nil {
				return false
			}
			return ii.ModTime().After(ij.ModTime())
		})
		titleName := extractTitleSessionName(wantTitle)
		bestScore := -1
		for _, cand := range files {
			candName := inspectLocalSessionName(cand)
			score := 0
			switch {
			case wantMsg != "" && candName == wantMsg:
				score = 100
			case titleName != "" && candName == titleName:
				score = 95
			case wantMsg != "" && candName != "" && (strings.Contains(candName, wantMsg) || strings.Contains(wantMsg, candName)):
				score = 80
			case titleName != "" && candName != "" && (strings.Contains(candName, titleName) || strings.Contains(titleName, candName)):
				score = 75
			default:
				score = 1
			}
			if score > bestScore {
				bestScore = score
				path = cand
			}
		}
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return false, "", nil
	}
	var msgs []ChatMessage
	var sname string
	for idx, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		var obj map[string]any
		if json.Unmarshal([]byte(line), &obj) != nil {
			continue
		}
		t, _ := obj["type"].(string)
		if t == "session_info" {
			if n, _ := obj["name"].(string); n != "" {
				sname = n
			}
			continue
		}
		if t == "compaction" {
			if summary, _ := obj["summary"].(string); strings.TrimSpace(summary) != "" {
				eid, _ := obj["id"].(string)
				if eid == "" {
					eid = fmt.Sprintf("e%d", idx)
				}
				ts, _ := obj["timestamp"].(string)
				msgs = append(msgs, ChatMessage{ID: eid, Role: "compaction", Timestamp: ts, Text: strings.TrimSpace(summary)})
			}
			continue
		}
		if t != "message" {
			continue
		}
		m, _ := obj["message"].(map[string]any)
		if m == nil {
			continue
		}
		role, _ := m["role"].(string)
		if role == "system" {
			continue
		}
		eid, _ := obj["id"].(string)
		if eid == "" {
			eid = fmt.Sprintf("e%d", idx)
		}
		ts, _ := obj["timestamp"].(string)
		switch role {
		case "user":
			text := extractContentText(m["content"])
			if text != "" {
				msgs = append(msgs, ChatMessage{ID: eid, Role: "user", Timestamp: ts, Text: text})
			}
		case "assistant":
			text, thinking, calls := extractAssistantParts(m["content"])
			if text != "" || thinking != "" || len(calls) > 0 {
				model, _ := m["model"].(string)
				msgs = append(msgs, ChatMessage{ID: eid, Role: "assistant", Timestamp: ts, Model: model, Text: text, Thinking: thinking, ToolCalls: calls})
			}
		case "toolResult":
			tn, _ := m["toolName"].(string)
			isErr, _ := m["isError"].(bool)
			text := extractContentText(m["content"])
			if len(text) > 2500 {
				text = text[:2500] + "\n... (truncated)"
			}
			msgs = append(msgs, ChatMessage{ID: eid, Role: "tool", Timestamp: ts, ToolName: tn, IsError: isErr, Text: text})
		}
	}
	if limit > 0 && len(msgs) > limit {
		msgs = msgs[len(msgs)-limit:]
	}
	h.mu.Lock()
	h.piSessionPath[localID] = path
	h.mu.Unlock()
	return true, sname, msgs
}

func extractContentText(c any) string {
	switch x := c.(type) {
	case string:
		return strings.TrimSpace(x)
	case []any:
		var parts []string
		for _, item := range x {
			if m, ok := item.(map[string]any); ok {
				if m["type"] == "text" {
					if s, _ := m["text"].(string); s != "" {
						parts = append(parts, s)
					}
				}
			}
		}
		return strings.TrimSpace(strings.Join(parts, "\n"))
	}
	return ""
}

func extractAssistantParts(c any) (string, string, []ToolCall) {
	switch x := c.(type) {
	case string:
		return strings.TrimSpace(x), "", nil
	case []any:
		var texts, thinks []string
		var calls []ToolCall
		for _, item := range x {
			m, ok := item.(map[string]any)
			if !ok {
				continue
			}
			ct, _ := m["type"].(string)
			switch ct {
			case "text":
				if s, _ := m["text"].(string); s != "" {
					texts = append(texts, s)
				}
			case "thinking", "reasoning":
				if s, _ := m["thinking"].(string); s != "" {
					thinks = append(thinks, s)
				} else if s, _ := m["text"].(string); s != "" {
					thinks = append(thinks, s)
				}
			case "toolCall":
				id, _ := m["id"].(string)
				name, _ := m["name"].(string)
				argsRaw, _ := json.Marshal(m["arguments"])
				args := string(argsRaw)
				if len(args) > 400 {
					args = args[:400] + "..."
				}
				calls = append(calls, ToolCall{ID: id, Name: name, Args: args})
			}
		}
		return strings.TrimSpace(strings.Join(texts, "\n")), strings.TrimSpace(strings.Join(thinks, "\n")), calls
	}
	return "", "", nil
}

func extractTitleSessionName(title string) string {
	s := strings.TrimSpace(strings.TrimLeft(title, "π -·•"))
	if parts := strings.Split(s, " - "); len(parts) > 0 {
		return strings.TrimSpace(parts[0])
	}
	return s
}

func inspectLocalSessionName(path string) string {
	raw, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	var name string
	for _, line := range strings.Split(string(raw), "\n") {
		if !strings.Contains(line, `"session_info"`) {
			continue
		}
		var obj map[string]any
		if json.Unmarshal([]byte(line), &obj) == nil && obj["type"] == "session_info" {
			if n, _ := obj["name"].(string); n != "" {
				name = strings.TrimSpace(n)
			}
		}
	}
	return name
}

func fileExists(p string) bool {
	st, err := os.Stat(p)
	return err == nil && !st.IsDir()
}
