package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"herdr-share/internal/config"
	"herdr-share/internal/host"
	"herdr-share/internal/mux"
	"herdr-share/internal/proto"
	"herdr-share/internal/relay"
)

// Management commands handled by herdr-share itself.
// Everything else (connect, --version, machine, terminal, doc, exec, ...) delegates to mux/hc.
var shareCommands = map[string]bool{
	"relay":         true,
	"relay-bg":      true,
	"relay-stop":    true,
	"host":          true,
	"host-start":    true,
	"host-stop":     true,
	"join":          true,
	"leave":         true,
	"status":        true,
	"install-mux":   true,
	"uninstall-mux": true,
	"config-set":    true,
	"help":          true,
	"-h":            true,
	"--help":        true,
}

func main() {
	log.SetFlags(log.Ltime | log.Lshortfile)

	if len(os.Args) < 2 {
		printUsage()
		os.Exit(0)
	}

	sub := os.Args[1]
	baseName := strings.ToLower(filepath.Base(os.Args[0]))
	isHCName := baseName == "hc" || baseName == "hc.exe" || baseName == "herdr-core" || baseName == "herdr-core.exe"

	// If invoked as `hc` (via herdr-app settings.json "core") OR with an hc command, act as transparent mux.
	if isHCName && !shareCommands[sub] {
		os.Exit(runHCProxy(os.Args[1:]))
	}
	if !shareCommands[sub] {
		os.Exit(runHCProxy(os.Args[1:]))
	}

	var err error
	switch sub {
	case "relay":
		err = cmdRelay(os.Args[2:])
	case "relay-bg":
		err = cmdRelayBG(os.Args[2:])
	case "relay-stop":
		err = cmdRelayStop()
	case "host":
		err = cmdHost(os.Args[2:])
	case "host-start":
		err = cmdHostStart(os.Args[2:])
	case "host-stop":
		err = cmdHostStop(os.Args[2:])
	case "join":
		err = cmdJoin(os.Args[2:])
	case "leave":
		err = cmdLeave(os.Args[2:])
	case "status":
		err = cmdStatus(os.Args[2:])
	case "install-mux":
		err = cmdInstallMux(os.Args[2:])
	case "uninstall-mux":
		err = cmdUninstallMux()
	case "config-set":
		err = cmdConfigSet(os.Args[2:])
	case "help", "-h", "--help":
		printUsage()
	}

	if err != nil {
		fmt.Fprintf(os.Stderr, "herdr-share: %v\n", err)
		os.Exit(1)
	}
}

func printUsage() {
	fmt.Println(`herdr-share: Space/Session-scoped herdr-app sharing over WebSocket + pure HTTP GET/POST (zero SSH keys)

Relay server (run locally or deploy to any remote HTTP server; embeds Web Workbench at /ui):
  herdr-share relay [--listen 0.0.0.0:17890] [--secret <admin_secret>] [--max-wait 8]
  herdr-share relay-bg [--listen 0.0.0.0:17890] [--secret <admin_secret>]
  herdr-share relay-stop

Host (share a Space or selected Sessions from your herdr-app / hc):
  herdr-share host --relay <url> [--machine dev-box] --space 操作 [--terminals t1,t2] [--mode control|view|full]
  herdr-share host-start --relay <url> [--machine dev-box] --space 操作 [--terminals t1,t2] [--mode control|view|full]
  herdr-share host-stop --share-id <id> [--guest-id <gid>]

Guest (browser Web UI needs zero install; or join natively inside official herdr-app):
  herdr-share install-mux          Configure herdr-app settings.json to use herdr-share mux
  herdr-share uninstall-mux        Restore the previous core and remove the shortcut we added
  herdr-share join --invite <herdr-share://...> [--alias share-op]
  herdr-share join --relay <url> --share-id <id> --token <tok> [--alias share-op]
  herdr-share leave --alias <alias>

Inspect:
  herdr-share status [--json]`)
}

func runHCProxy(args []string) int {
	realHC, err := config.FindRealHC()
	if err != nil {
		fmt.Fprintf(os.Stderr, `{"error":{"kind":"unavailable","message":%q}}`+"\n", err.Error())
		return 1
	}

	if len(args) > 0 && args[0] == "connect" {
		// Redirect logs to a file so stdout stays strictly clean for framed hc RPC.
		logPath := filepath.Join(config.HomeDir(), "mux.log")
		_ = os.MkdirAll(filepath.Dir(logPath), 0o755)
		if f, err := os.OpenFile(logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600); err == nil {
			log.SetOutput(f)
			defer f.Close()
		} else {
			log.SetOutput(io.Discard)
		}

		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		defer stop()
		if err := mux.RunStdio(ctx, realHC, config.JoinsPath()); err != nil {
			log.Printf("[mux] exited with error: %v", err)
			return 1
		}
		return 0
	}

	if len(args) >= 2 && args[0] == "machine" && (args[1] == "ls" || args[1] == "list") {
		return mux.MachineListCLI(realHC, config.JoinsPath(), args)
	}

	// Pass all other hc CLI commands straight through to real hc.
	cmd := exec.Command(realHC, args...)
	cmd.Stdin = os.Stdin
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if err := cmd.Run(); err != nil {
		if exitErr, ok := err.(*exec.ExitError); ok {
			return exitErr.ExitCode()
		}
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	return 0
}

func cmdRelay(args []string) error {
	fs := flag.NewFlagSet("relay", flag.ContinueOnError)
	listen := fs.String("listen", "0.0.0.0:17890", "HTTP listen address (e.g. 0.0.0.0:8097)")
	secret := fs.String("secret", os.Getenv("HERDR_RELAY_SECRET"), "Optional admin secret required to create shares")
	basePath := fs.String("base-path", os.Getenv("HERDR_RELAY_BASE_PATH"), "Optional URL path prefix (auto-detected even if omitted)")
	maxWait := fs.Int("max-wait", 15, "Max long-poll wait in seconds (lower if reverse proxy timeout is short)")
	if err := fs.Parse(args); err != nil {
		return err
	}

	srv := relay.NewServer(relay.Options{
		AdminSecret:    *secret,
		BasePath:       *basePath,
		MaxPollWaitSec: *maxWait,
	})
	defer srv.Close()

	httpSrv := &http.Server{
		Addr:              *listen,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	ln, err := net.Listen("tcp", *listen)
	if err != nil {
		return fmt.Errorf("listen %s: %w", *listen, err)
	}

	_ = config.SaveRelayState(config.RelayState{
		Listen: *listen,
		URL:    relay.DescribeAddr(*listen),
		PID:    os.Getpid(),
	})

	log.Printf("herdr-share relay listening on %s (pure HTTP GET/POST)", ln.Addr().String())
	for _, ip := range localIPv4s() {
		_, port, _ := net.SplitHostPort(ln.Addr().String())
		log.Printf("  LAN URL: http://%s:%s", ip, port)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	errCh := make(chan error, 1)
	go func() {
		errCh <- httpSrv.Serve(ln)
	}()

	select {
	case <-ctx.Done():
		shCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		_ = httpSrv.Shutdown(shCtx)
		cancel()
		return nil
	case err := <-errCh:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	}
}

func cmdRelayBG(args []string) error {
	fs := flag.NewFlagSet("relay-bg", flag.ContinueOnError)
	listen := fs.String("listen", "0.0.0.0:17890", "HTTP listen address")
	secret := fs.String("secret", "", "Optional admin secret")
	if err := fs.Parse(args); err != nil {
		return err
	}

	localURL := relay.DescribeAddr(*listen)
	client := proto.NewRelayClient(localURL, *secret)
	if err := client.Health(context.Background()); err == nil {
		rs := config.LoadRelayState()
		return printJSON(map[string]any{
			"ok":       true,
			"already":  true,
			"url":      localURL,
			"lan_urls": lanURLs(*listen),
			"pid":      rs.PID,
		})
	}

	selfExe, err := os.Executable()
	if err != nil {
		return err
	}
	logPath := filepath.Join(config.HomeDir(), "relay.log")
	_ = os.MkdirAll(filepath.Dir(logPath), 0o755)
	logFile, err := os.OpenFile(logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	defer logFile.Close()

	childArgs := []string{"relay", "--listen", *listen}
	if *secret != "" {
		childArgs = append(childArgs, "--secret", *secret)
	}
	cmd := exec.Command(selfExe, childArgs...)
	cmd.Stdout = logFile
	cmd.Stderr = logFile
	detachCmd(cmd)
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("start relay: %w", err)
	}
	pid := cmd.Process.Pid
	_ = cmd.Process.Release()

	// Wait up to 5s for /health.
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
		err := client.Health(ctx)
		cancel()
		if err == nil {
			_ = config.SaveRelayState(config.RelayState{
				Listen: *listen,
				URL:    localURL,
				PID:    pid,
			})
			return printJSON(map[string]any{
				"ok":       true,
				"url":      localURL,
				"lan_urls": lanURLs(*listen),
				"pid":      pid,
			})
		}
		time.Sleep(150 * time.Millisecond)
	}
	return fmt.Errorf("relay started (pid %d) but failed health check at %s; check %s", pid, localURL, logPath)
}

func cmdRelayStop() error {
	rs := config.LoadRelayState()
	if rs.PID > 0 {
		if proc, err := os.FindProcess(rs.PID); err == nil {
			_ = proc.Kill()
		}
	}
	_ = os.Remove(config.RelayStatePath())
	return printJSON(map[string]any{"ok": true})
}

func cmdHost(args []string) error {
	fs := flag.NewFlagSet("host", flag.ContinueOnError)
	relayURL := fs.String("relay", "", "Relay server URL (e.g. http://10.0.0.5:17890)")
	secret := fs.String("secret", os.Getenv("HERDR_RELAY_SECRET"), "Optional relay admin secret")
	machine := fs.String("machine", "", "Machine name in hc (empty for local machine, e.g. dev-box)")
	space := fs.String("space", "", "Space ID or exact Space name to share (e.g. 操作)")
	terminals := fs.String("terminals", "", "Optional comma-separated terminal IDs to expose (empty => whole Space)")
	label := fs.String("label", "", "Optional display label for guests")
	mode := fs.String("mode", proto.ModeControl, "Permission mode: view | control | full")
	readyFile := fs.String("ready-file", "", "Internal: write JSON startup metadata to this file once ready")
	if err := fs.Parse(args); err != nil {
		return err
	}

	cfg := config.LoadAppConfig()
	if strings.TrimSpace(*relayURL) == "" {
		*relayURL = cfg.DefaultRelay
	}
	if strings.TrimSpace(*space) == "" {
		return errors.New("--space is required (Space ID or name, e.g. --space 操作)")
	}
	realHC, err := config.FindRealHC()
	if err != nil {
		return err
	}

	var termList []string
	for _, part := range strings.Split(*terminals, ",") {
		if t := strings.TrimSpace(part); t != "" {
			termList = append(termList, t)
		}
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	h, info, err := host.Start(ctx, host.Options{
		HCBin:       realHC,
		RelayURL:    *relayURL,
		RelaySecret: *secret,
		Machine:     strings.TrimSpace(*machine),
		SpaceQuery:  strings.TrimSpace(*space),
		Terminals:   termList,
		Label:       strings.TrimSpace(*label),
		Mode:        strings.TrimSpace(*mode),
	})
	if err != nil {
		if *readyFile != "" {
			_ = writeReadyFile(*readyFile, map[string]any{"ok": false, "error": err.Error()})
		}
		return err
	}

	cleanRelay := strings.TrimRight(strings.TrimSpace(*relayURL), "/")
	webURL := fmt.Sprintf("%s/ui?share=%s&token=%s", cleanRelay, info.ShareID, info.GuestToken)

	inviteStr, err := config.EncodeInvite(config.Invite{
		Relay:   cleanRelay,
		ShareID: info.ShareID,
		Token:   info.GuestToken,
		Label:   info.SpaceName,
		Mode:    info.Mode,
	})
	if err != nil {
		return err
	}

	entry := config.HostEntry{
		ShareID:     info.ShareID,
		HostSecret:  info.HostSecret,
		GuestToken:  info.GuestToken,
		Invite:      inviteStr,
		WebURL:      webURL,
		RelayURL:    cleanRelay,
		Machine:     info.Machine,
		SpaceID:     info.SpaceID,
		SpaceName:   info.SpaceName,
		Terminals:   info.Terminals,
		Mode:        info.Mode,
		EscapeGuard: info.Mode == proto.ModeControl,
		PID:         os.Getpid(),
		StartedAt:   time.Now().UnixMilli(),
	}
	upsertHostEntry(entry)
	defer removeHostEntry(info.ShareID)

	if *readyFile != "" {
		_ = writeReadyFile(*readyFile, map[string]any{
			"ok":         true,
			"share_id":   info.ShareID,
			"web_url":    webURL,
			"invite":     inviteStr,
			"token":      info.GuestToken,
			"relay_url":  entry.RelayURL,
			"machine":    info.Machine,
			"space_id":   info.SpaceID,
			"space_name": info.SpaceName,
			"terminals":  info.Terminals,
			"mode":       info.Mode,
			"pid":        os.Getpid(),
		})
	} else {
		fmt.Printf("Sharing space %q (machine=%q, mode=%s)\n", info.SpaceName, info.Machine, info.Mode)
		if len(info.Terminals) > 0 {
			fmt.Printf("Sessions: %s\n", strings.Join(info.Terminals, ", "))
		}
		fmt.Printf("Relay:    %s\n", entry.RelayURL)
		fmt.Printf("Web UI:   %s\n", webURL)
		fmt.Printf("Share ID: %s\n", info.ShareID)
		fmt.Printf("Token:    %s\n", info.GuestToken)
		fmt.Printf("Invite:   %s\n", inviteStr)
	}

	return h.Run(ctx)
}

func cmdHostStart(args []string) error {
	fs := flag.NewFlagSet("host-start", flag.ContinueOnError)
	relayURL := fs.String("relay", "", "Relay server URL")
	secret := fs.String("secret", "", "Optional relay admin secret")
	machine := fs.String("machine", "", "Machine name (empty for local)")
	space := fs.String("space", "", "Space ID or name")
	terminals := fs.String("terminals", "", "Optional comma-separated terminal IDs to expose")
	label := fs.String("label", "", "Display label")
	mode := fs.String("mode", proto.ModeControl, "Permission mode: view | control | full")
	if err := fs.Parse(args); err != nil {
		return err
	}

	cfg := config.LoadAppConfig()
	if strings.TrimSpace(*relayURL) == "" {
		*relayURL = cfg.DefaultRelay
	} else {
		cfg.DefaultRelay = strings.TrimRight(strings.TrimSpace(*relayURL), "/")
		_ = config.SaveAppConfig(cfg)
	}
	if strings.TrimSpace(*space) == "" {
		return errors.New("--space is required")
	}

	selfExe, err := os.Executable()
	if err != nil {
		return err
	}
	_ = os.MkdirAll(config.HomeDir(), 0o755)
	readyPath := filepath.Join(config.HomeDir(), fmt.Sprintf("ready-%d.json", time.Now().UnixNano()))
	defer os.Remove(readyPath)

	logPath := filepath.Join(config.HomeDir(), "host.log")
	logFile, err := os.OpenFile(logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	defer logFile.Close()

	childArgs := []string{
		"host",
		"--relay", *relayURL,
		"--space", *space,
		"--mode", *mode,
		"--ready-file", readyPath,
	}
	if *machine != "" {
		childArgs = append(childArgs, "--machine", *machine)
	}
	if strings.TrimSpace(*terminals) != "" {
		childArgs = append(childArgs, "--terminals", strings.TrimSpace(*terminals))
	}
	if *label != "" {
		childArgs = append(childArgs, "--label", *label)
	}
	if *secret != "" {
		childArgs = append(childArgs, "--secret", *secret)
	}

	cmd := exec.Command(selfExe, childArgs...)
	cmd.Stdout = logFile
	cmd.Stderr = logFile
	detachCmd(cmd)
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("spawn host daemon: %w", err)
	}
	_ = cmd.Process.Release()

	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		raw, err := os.ReadFile(readyPath)
		if err == nil && len(raw) > 0 {
			var res map[string]any
			if json.Unmarshal(raw, &res) == nil {
				if ok, _ := res["ok"].(bool); !ok {
					msg, _ := res["error"].(string)
					return errors.New(msg)
				}
				return printJSON(res)
			}
		}
		time.Sleep(100 * time.Millisecond)
	}
	return fmt.Errorf("timed out waiting for host share startup; check %s", logPath)
}

func cmdHostStop(args []string) error {
	fs := flag.NewFlagSet("host-stop", flag.ContinueOnError)
	shareID := fs.String("share-id", "", "Share ID to stop or kick guest from")
	guestID := fs.String("guest-id", "", "Optional guest ID to kick without ending the share")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *shareID == "" {
		return errors.New("--share-id is required")
	}

	hf := config.LoadHosts()
	var target *config.HostEntry
	for i := range hf.Hosts {
		if hf.Hosts[i].ShareID == *shareID {
			target = &hf.Hosts[i]
			break
		}
	}
	if target == nil {
		return printJSON(map[string]any{"ok": true, "already_stopped": true})
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	rc := proto.NewRelayClient(target.RelayURL, "")
	_ = rc.RevokeShare(ctx, target.HostSecret, proto.RevokeShareRequest{
		ShareID: target.ShareID,
		GuestID: *guestID,
	})

	if *guestID == "" {
		if target.PID > 0 {
			if proc, err := os.FindProcess(target.PID); err == nil {
				_ = proc.Kill()
			}
		}
		removeHostEntry(target.ShareID)
	}
	return printJSON(map[string]any{"ok": true})
}

func cmdJoin(args []string) error {
	fs := flag.NewFlagSet("join", flag.ContinueOnError)
	inviteStr := fs.String("invite", "", "Invite string (herdr-share://...)")
	relayURL := fs.String("relay", "", "Relay URL (if not using --invite)")
	shareID := fs.String("share-id", "", "Share ID (if not using --invite)")
	token := fs.String("token", "", "Guest token (if not using --invite)")
	alias := fs.String("alias", "", "Display machine name in herdr-app sidebar (e.g. share-操作)")
	guestName := fs.String("name", "", "Your display name shown to the host")
	if err := fs.Parse(args); err != nil {
		return err
	}

	var inv config.Invite
	if strings.TrimSpace(*inviteStr) != "" {
		decoded, err := config.DecodeInvite(*inviteStr)
		if err != nil {
			return err
		}
		inv = decoded
	} else {
		inv = config.Invite{
			Relay:   strings.TrimRight(strings.TrimSpace(*relayURL), "/"),
			ShareID: strings.TrimSpace(*shareID),
			Token:   strings.TrimSpace(*token),
		}
		if inv.Relay == "" || inv.ShareID == "" || inv.Token == "" {
			return errors.New("provide either --invite <herdr-share://...> or --relay + --share-id + --token")
		}
	}

	// Quick health check so typos in Relay URL fail fast with a clear message.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	err := proto.NewRelayClient(inv.Relay, "").Health(ctx)
	cancel()
	if err != nil {
		return fmt.Errorf("cannot reach relay %s: %w", inv.Relay, err)
	}

	name := strings.TrimSpace(*alias)
	if name == "" {
		if inv.Label != "" {
			name = "share-" + inv.Label
		} else {
			name = "share-" + strings.TrimPrefix(inv.ShareID, "s_")
		}
	}
	name = config.SanitizeAlias(name)

	jf := config.LoadJoins()
	// Avoid clobbering a different share with the same alias.
	base := name
	suffix := 2
	for {
		collision := false
		for _, existing := range jf.Joins {
			if existing.Alias == name && existing.ShareID != inv.ShareID {
				collision = true
				break
			}
		}
		if !collision {
			break
		}
		name = fmt.Sprintf("%s-%d", base, suffix)
		suffix++
	}

	gName := strings.TrimSpace(*guestName)
	if gName == "" {
		gName = config.LoadAppConfig().GuestName
	}

	entry := config.JoinEntry{
		Alias:    name,
		RelayURL: inv.Relay,
		ShareID:  inv.ShareID,
		Token:    inv.Token,
		Label:    inv.Label,
		Mode:     inv.Mode,
		Name:     gName,
		AddedAt:  time.Now().UnixMilli(),
	}

	replaced := false
	for i := range jf.Joins {
		if jf.Joins[i].ShareID == inv.ShareID || jf.Joins[i].Alias == name {
			jf.Joins[i] = entry
			replaced = true
			break
		}
	}
	if !replaced {
		jf.Joins = append(jf.Joins, entry)
	}
	if err := config.SaveJoins(jf); err != nil {
		return err
	}

	return printJSON(map[string]any{
		"ok":            true,
		"alias":         entry.Alias,
		"relay_url":     entry.RelayURL,
		"share_id":      entry.ShareID,
		"mode":          entry.Mode,
		"mux_installed": isMuxInstalled(),
	})
}

func cmdLeave(args []string) error {
	fs := flag.NewFlagSet("leave", flag.ContinueOnError)
	alias := fs.String("alias", "", "Joined machine alias to remove")
	shareID := fs.String("share-id", "", "Joined share ID to remove")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *alias == "" && *shareID == "" {
		return errors.New("provide --alias or --share-id")
	}
	jf := config.LoadJoins()
	kept := make([]config.JoinEntry, 0, len(jf.Joins))
	for _, j := range jf.Joins {
		if (*alias != "" && j.Alias == *alias) || (*shareID != "" && j.ShareID == *shareID) {
			continue
		}
		kept = append(kept, j)
	}
	jf.Joins = kept
	if err := config.SaveJoins(jf); err != nil {
		return err
	}
	return printJSON(map[string]any{"ok": true})
}

func cmdStatus(args []string) error {
	fs := flag.NewFlagSet("status", flag.ContinueOnError)
	asJSON := fs.Bool("json", false, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}

	cfg := config.LoadAppConfig()
	rs := config.LoadRelayState()
	relayAlive := false
	if rs.URL != "" {
		ctx, cancel := context.WithTimeout(context.Background(), 1*time.Second)
		relayAlive = proto.NewRelayClient(rs.URL, "").Health(ctx) == nil
		cancel()
	}

	hf := config.LoadHosts()
	var liveHosts []map[string]any
	var keptHosts []config.HostEntry
	for _, h := range hf.Hosts {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		st, err := proto.NewRelayClient(h.RelayURL, "").ShareStatus(ctx, h.HostSecret, h.ShareID)
		cancel()
		webURL := h.WebURL
		if webURL == "" && h.RelayURL != "" && h.ShareID != "" && h.GuestToken != "" {
			webURL = fmt.Sprintf("%s/ui?share=%s&token=%s", strings.TrimRight(h.RelayURL, "/"), h.ShareID, h.GuestToken)
		}
		if err != nil {
			if errors.Is(err, proto.ErrGone) {
				continue // pruned
			}
			// Keep entry if relay momentarily unreachable, mark offline.
			keptHosts = append(keptHosts, h)
			liveHosts = append(liveHosts, map[string]any{
				"share_id":   h.ShareID,
				"web_url":    webURL,
				"invite":     h.Invite,
				"relay_url":  h.RelayURL,
				"machine":    h.Machine,
				"space_id":   h.SpaceID,
				"space_name": h.SpaceName,
				"terminals":  h.Terminals,
				"mode":       h.Mode,
				"active":     false,
				"guests":     []any{},
			})
			continue
		}
		keptHosts = append(keptHosts, h)
		liveHosts = append(liveHosts, map[string]any{
			"share_id":   h.ShareID,
			"web_url":    webURL,
			"invite":     h.Invite,
			"relay_url":  h.RelayURL,
			"machine":    h.Machine,
			"space_id":   h.SpaceID,
			"space_name": h.SpaceName,
			"terminals":  h.Terminals,
			"mode":       h.Mode,
			"active":     st.Active,
			"guests":     st.Guests,
		})
	}
	if len(keptHosts) != len(hf.Hosts) {
		_ = config.SaveHosts(config.HostsFile{Hosts: keptHosts})
	}
	if liveHosts == nil {
		liveHosts = []map[string]any{}
	}

	jf := config.LoadJoins()
	if jf.Joins == nil {
		jf.Joins = []config.JoinEntry{}
	}

	out := map[string]any{
		"version":       proto.Version,
		"mux_installed": isMuxInstalled(),
		"config":        cfg,
		"lan_ips":       localIPv4s(),
		"local_relay": map[string]any{
			"alive":    relayAlive,
			"url":      rs.URL,
			"listen":   rs.Listen,
			"lan_urls": lanURLs(rs.Listen),
			"pid":      rs.PID,
		},
		"hosts": liveHosts,
		"joins": jf.Joins,
	}

	if *asJSON {
		return printJSON(out)
	}
	raw, _ := json.MarshalIndent(out, "", "  ")
	fmt.Println(string(raw))
	return nil
}

func cmdInstallMux(args []string) error {
	fs := flag.NewFlagSet("install-mux", flag.ContinueOnError)
	modSrc := fs.String("mod-src", "", "Optional path to mod/herdr-share folder to install into herdr-app mods")
	if err := fs.Parse(args); err != nil {
		return err
	}

	realHC, err := config.FindRealHC()
	if err != nil {
		return err
	}
	selfExe, err := os.Executable()
	if err != nil {
		return err
	}

	muxPath := config.MuxPath()
	if err := os.MkdirAll(filepath.Dir(muxPath), 0o755); err != nil {
		return err
	}
	if err := copyFile(selfExe, muxPath); err != nil {
		return fmt.Errorf("copy binary to %s: %w", muxPath, err)
	}

	cfg := config.LoadAppConfig()
	cfg.RealHC = realHC
	if err := config.SaveAppConfig(cfg); err != nil {
		return err
	}

	// Optionally copy JS Mod into ~/.config/herdr-app/mods/herdr-share.
	modInstalled := ""
	srcDir := strings.TrimSpace(*modSrc)
	if srcDir == "" {
		// Auto-detect mod/herdr-share beside the executable if present.
		candidate := filepath.Join(filepath.Dir(selfExe), "mod", "herdr-share")
		if _, err := os.Stat(filepath.Join(candidate, "mod.json")); err == nil {
			srcDir = candidate
		}
	}
	if srcDir != "" {
		dstDir := filepath.Join(config.HerdrAppDir(), "mods", "herdr-share")
		if err := os.MkdirAll(dstDir, 0o755); err != nil {
			return err
		}
		for _, fname := range []string{"mod.json", "main.js"} {
			if err := copyFile(filepath.Join(srcDir, fname), filepath.Join(dstDir, fname)); err != nil {
				return fmt.Errorf("install mod file %s: %w", fname, err)
			}
		}
		modInstalled = dstDir
	}

	hotkey, err := config.InstallMuxSettings()
	if err != nil {
		return err
	}

	return printJSON(map[string]any{
		"ok":            true,
		"real_hc":       realHC,
		"mux_core":      muxPath,
		"mod_installed": modInstalled,
		"hotkey":        hotkey,
		"restart_note":  "Reopen herdr-app once so it starts using the mux core.",
	})
}

func cmdUninstallMux() error {
	if err := config.UninstallMuxSettings(); err != nil {
		return err
	}
	return printJSON(map[string]any{"ok": true})
}

func cmdConfigSet(args []string) error {
	fs := flag.NewFlagSet("config-set", flag.ContinueOnError)
	relayURL := fs.String("relay", "", "Default relay URL")
	secret := fs.String("secret", "", "Relay admin secret")
	guestName := fs.String("guest-name", "", "Guest display name")
	if err := fs.Parse(args); err != nil {
		return err
	}
	cfg := config.LoadAppConfig()
	if strings.TrimSpace(*relayURL) != "" {
		cfg.DefaultRelay = strings.TrimRight(strings.TrimSpace(*relayURL), "/")
	}
	if *secret != "" {
		cfg.RelaySecret = *secret
	}
	if strings.TrimSpace(*guestName) != "" {
		cfg.GuestName = strings.TrimSpace(*guestName)
	}
	if err := config.SaveAppConfig(cfg); err != nil {
		return err
	}
	return printJSON(map[string]any{"ok": true, "config": cfg})
}

func isMuxInstalled() bool {
	settingsPath := filepath.Join(config.HerdrAppDir(), "settings.json")
	raw, err := os.ReadFile(settingsPath)
	if err != nil {
		return false
	}
	var data map[string]any
	if json.Unmarshal(raw, &data) != nil {
		return false
	}
	corePath, _ := data["core"].(string)
	if corePath == "" {
		return false
	}
	return corePath == config.MuxPath()
}

func upsertHostEntry(e config.HostEntry) {
	hf := config.LoadHosts()
	for i := range hf.Hosts {
		if hf.Hosts[i].ShareID == e.ShareID {
			hf.Hosts[i] = e
			_ = config.SaveHosts(hf)
			return
		}
	}
	hf.Hosts = append(hf.Hosts, e)
	_ = config.SaveHosts(hf)
}

func removeHostEntry(shareID string) {
	hf := config.LoadHosts()
	kept := make([]config.HostEntry, 0, len(hf.Hosts))
	for _, h := range hf.Hosts {
		if h.ShareID != shareID {
			kept = append(kept, h)
		}
	}
	_ = config.SaveHosts(config.HostsFile{Hosts: kept})
}

func writeReadyFile(path string, v any) error {
	raw, err := json.Marshal(v)
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func copyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	info, err := in.Stat()
	if err != nil {
		return err
	}
	tmp := fmt.Sprintf("%s.tmp.%d", dst, os.Getpid())
	out, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, info.Mode())
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := out.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, dst); err != nil {
		// On Windows, a running executable cannot be deleted directly, but can be renamed aside.
		oldPath := fmt.Sprintf("%s.old.%d", dst, time.Now().UnixNano())
		_ = os.Rename(dst, oldPath)
		if err2 := os.Rename(tmp, dst); err2 != nil {
			_ = os.Remove(tmp)
			return err2
		}
		_ = os.Remove(oldPath)
	}
	return nil
}

func localIPv4s() []string {
	var ips []string
	ifaces, err := net.Interfaces()
	if err != nil {
		return ips
	}
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			ipNet, ok := addr.(*net.IPNet)
			if !ok {
				continue
			}
			ip4 := ipNet.IP.To4()
			if ip4 == nil || ip4.IsLoopback() || ip4.IsLinkLocalUnicast() {
				continue
			}
			ips = append(ips, ip4.String())
		}
	}
	return ips
}

func lanURLs(listen string) []string {
	if listen == "" {
		return nil
	}
	_, port, err := net.SplitHostPort(listen)
	if err != nil || port == "" {
		port = "17890"
	}
	ips := localIPv4s()
	out := make([]string, 0, len(ips))
	for _, ip := range ips {
		out = append(out, fmt.Sprintf("http://%s:%s", ip, port))
	}
	return out
}

func printJSON(v any) error {
	raw, err := json.Marshal(v)
	if err != nil {
		return err
	}
	fmt.Println(string(raw))
	return nil
}
