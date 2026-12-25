package main

import (
	"bufio"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"tailscale.com/client/local"
	"tailscale.com/client/tailscale/apitype"
	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tsnet"
)

const (
	defaultTailnetPort    = 7710
	maxWSBytes            = 8 << 20
	maxConfigLineBytes    = 64 * 1024
	statusTimeout         = 5 * time.Second
	incomingCheckInterval = time.Second
	incomingCheckTimeout  = 2 * time.Second
	loginWaitTimeout      = 15 * time.Second
	dialTimeout           = 10 * time.Second
	shutdownTimeout       = 2 * time.Second
	loggedInFile          = "logged_in"
)

type config struct {
	Dir         string `json:"dir"`
	Hostname    string `json:"hostname"`
	CorePort    int    `json:"core_port"`
	HelperToken string `json:"helper_token"`
	ControlURL  string `json:"control_url"`
	AuthKey     string `json:"auth_key"`
	Port        int    `json:"port"`
}

type machine struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Online bool   `json:"online"`
	// The login the machine belongs to: names repeat across logins.
	Login string `json:"login,omitempty"`
}

type statusReply struct {
	State   string `json:"state"`
	Online  bool   `json:"online"`
	Expired bool   `json:"expired"`
	Login   string `json:"login"`
	AuthURL string `json:"auth_url"`
	SelfID  string `json:"self_id"`
}

type loginReply struct {
	Login  *string `json:"login"`
	User   string  `json:"user"`
	Online bool    `json:"online"`
}

type tailnetClient interface {
	Status(ctx context.Context) (*ipnstate.Status, error)
	StartLoginInteractive(ctx context.Context) error
	WhoIs(ctx context.Context, remoteAddr string) (*apitype.WhoIsResponse, error)
}

type dialFn func(ctx context.Context, network, addr string) (net.Conn, error)

type nodeTracker struct {
	dir            string
	mu             sync.Mutex
	state          string
	login          string
	persistedLogin string
	authURL        string
	seenAuthURLs   map[string]bool
	authSeq        uint64
	selfID         string
	hadLogin       bool
	expired        bool
	online         bool
	notifyCh       chan struct{}
}

func newNodeTracker(dir string) (*nodeTracker, error) {
	t := &nodeTracker{dir: dir, state: "Starting", seenAuthURLs: map[string]bool{}, notifyCh: make(chan struct{})}
	if dir != "" {
		raw, err := os.ReadFile(filepath.Join(dir, loggedInFile))
		if err != nil {
			if !errors.Is(err, os.ErrNotExist) {
				return nil, fmt.Errorf("read login marker: %w", err)
			}
		} else if saved := strings.TrimSpace(string(raw)); saved != "" {
			t.hadLogin = true
			t.login = saved
			t.persistedLogin = saved
		}
	}
	return t, nil
}

func (t *nodeTracker) broadcastLocked() {
	close(t.notifyCh)
	t.notifyCh = make(chan struct{})
}

func (t *nodeTracker) waitSignal() <-chan struct{} {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.notifyCh
}

func (t *nodeTracker) authGeneration() uint64 {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.authSeq
}

// beginInteractiveLogin drops the served auth URL, so the new round serves only one pushed after it or never seen before.
func (t *nodeTracker) beginInteractiveLogin() {
	t.mu.Lock()
	t.authURL = ""
	t.authSeq++
	t.mu.Unlock()
}

func (t *nodeTracker) noteAuthURL(u string) {
	u = strings.TrimSpace(u)
	if u == "" {
		return
	}
	t.mu.Lock()
	t.seenAuthURLs[u] = true
	changed := t.authURL != u
	t.authURL = u
	if changed {
		t.authSeq++
		t.broadcastLocked()
	}
	t.mu.Unlock()
}

func (t *nodeTracker) noteState(s ipn.State) {
	name := s.String()
	t.mu.Lock()
	if t.state != name {
		t.state = name
		t.broadcastLocked()
	}
	t.mu.Unlock()
}

func (t *nodeTracker) applyStatus(st *ipnstate.Status, now time.Time, startSeq uint64) statusReply {
	t.mu.Lock()
	defer t.mu.Unlock()
	if st == nil {
		return t.snapshotLocked()
	}
	if startSeq != t.authSeq {
		if u := strings.TrimSpace(st.AuthURL); u != "" {
			t.seenAuthURLs[u] = true
		}
		return t.snapshotLocked()
	}
	if st.BackendState != "" {
		t.state = st.BackendState
	}
	authChanged := false
	// A poll may lag a push, so it adopts only a URL never seen; a push adopts any, since Tailscale pushes a still-valid URL again for a new round.
	if u := strings.TrimSpace(st.AuthURL); u != "" && !t.seenAuthURLs[u] {
		t.seenAuthURLs[u] = true
		t.authURL = u
		t.authSeq++
		authChanged = true
	}
	login := selfLoginName(st)
	if login != "" {
		t.login = login
	}
	if st.Self != nil {
		if id := peerNodeID(st.Self); id != "" {
			t.selfID = id
		}
	}
	expired := detectExpired(st, t.hadLogin, now)
	online := st.BackendState == "Running" && !expired && login != ""
	if online {
		if t.authURL != "" {
			t.authURL = ""
			t.authSeq++
			authChanged = true
		}
		t.hadLogin = true
		if t.dir != "" && t.persistedLogin != login {
			if err := writePrivateFile(filepath.Join(t.dir, loggedInFile), []byte(login)); err != nil {
				log.Printf("tailnet: persist login marker: %v", err)
			} else {
				t.persistedLogin = login
			}
		}
	}
	if authChanged || t.expired != expired || t.online != online {
		t.expired = expired
		t.online = online
		t.broadcastLocked()
	} else {
		t.expired = expired
		t.online = online
	}
	return t.snapshotLocked()
}

func refreshStatus(ctx context.Context, client tailnetClient, tracker *nodeTracker, now func() time.Time) (*ipnstate.Status, statusReply, error) {
	seq := tracker.authGeneration()
	st, err := client.Status(ctx)
	if err != nil {
		return nil, statusReply{}, err
	}
	return st, tracker.applyStatus(st, now(), seq), nil
}

func (t *nodeTracker) snapshot() statusReply {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.snapshotLocked()
}

func (t *nodeTracker) snapshotLocked() statusReply {
	return statusReply{
		State:   t.state,
		Online:  t.online,
		Expired: t.expired,
		Login:   t.login,
		AuthURL: t.authURL,
		SelfID:  t.selfID,
	}
}

func enforcePrivateMode(path string, mode os.FileMode) error {
	if runtime.GOOS == "windows" {
		return nil
	}
	return os.Chmod(path, mode)
}

func ensurePrivateDir(dir string) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	return enforcePrivateMode(dir, 0o700)
}

func writePrivateFile(path string, data []byte) error {
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	if err := enforcePrivateMode(tmp, 0o600); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, path)
}

func elyHostname(raw string) string {
	host := strings.TrimSpace(raw)
	if host == "" {
		var err error
		host, err = os.Hostname()
		if err != nil {
			log.Printf("tailnet: hostname lookup failed: %v", err)
		}
	}
	short := strings.ToLower(strings.Split(host, ".")[0])
	var b strings.Builder
	prevDash := false
	for i := 0; i < len(short); i++ {
		c := short[i]
		if (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') {
			b.WriteByte(c)
			prevDash = false
		} else if !prevDash && b.Len() > 0 {
			b.WriteByte('-')
			prevDash = true
		}
	}
	slug := strings.Trim(b.String(), "-")
	if slug == "" {
		slug = "machine"
	}
	const maxSlug = 63 - len("ely-")
	if len(slug) > maxSlug {
		slug = strings.TrimRight(slug[:maxSlug], "-")
		if slug == "" {
			slug = "machine"
		}
	}
	return "ely-" + slug
}

func validMachineID(id string) bool {
	if id == "" || len(id) > 128 || id == "." || id == ".." {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		ok := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.'
		if !ok {
			return false
		}
	}
	return true
}

func peerNodeID(p *ipnstate.PeerStatus) string {
	if p == nil {
		return ""
	}
	dns := strings.TrimSuffix(strings.TrimSpace(p.DNSName), ".")
	if dns != "" {
		if label, _, _ := strings.Cut(dns, "."); label != "" {
			return strings.ToLower(label)
		}
	}
	return strings.ToLower(strings.TrimSpace(p.HostName))
}

func selfLoginName(st *ipnstate.Status) string {
	if st == nil || st.Self == nil || st.Self.IsTagged() {
		return ""
	}
	u, ok := st.User[st.Self.UserID]
	if !ok {
		return ""
	}
	return strings.TrimSpace(u.LoginName)
}

func detectExpired(st *ipnstate.Status, hadLogin bool, now time.Time) bool {
	if st == nil {
		return false
	}
	if st.Self != nil {
		if st.Self.Expired {
			return true
		}
		if st.Self.KeyExpiry != nil && !st.Self.KeyExpiry.IsZero() && now.After(*st.Self.KeyExpiry) {
			return true
		}
	}
	if hadLogin && (st.BackendState == "NeedsLogin" || st.BackendState == "NeedsMachineAuth") {
		return true
	}
	return false
}

// elyPeers maps the names of this login's other Ely machines to their nodes, online or not; of nodes sharing a name an online one wins.
func elyPeers(st *ipnstate.Status, now time.Time) (map[string]*ipnstate.PeerStatus, error) {
	if st == nil || st.Self == nil || st.BackendState != "Running" || detectExpired(st, false, now) {
		return nil, errors.New("tailscale node is not running")
	}
	selfLogin := selfLoginName(st)
	if selfLogin == "" {
		return nil, errors.New("tailscale node has no login name")
	}
	selfID := peerNodeID(st.Self)
	byID := make(map[string]*ipnstate.PeerStatus)
	for _, peer := range st.Peer {
		if peer == nil || peer.ShareeNode || peer.IsTagged() || peer.Expired || len(peer.TailscaleIPs) == 0 {
			continue
		}
		if peer.KeyExpiry != nil && !peer.KeyExpiry.IsZero() && now.After(*peer.KeyExpiry) {
			continue
		}
		u, ok := st.User[peer.UserID]
		if !ok || strings.TrimSpace(u.LoginName) != selfLogin {
			continue
		}
		id := peerNodeID(peer)
		if !strings.HasPrefix(id, "ely-") || id == selfID || !validMachineID(id) {
			continue
		}
		if known := byID[id]; known == nil || (peer.Online && !known.Online) {
			byID[id] = peer
		}
	}
	return byID, nil
}

// filterPeers lists them all, an offline one with Online false: the app greys out those it has connected to and leaves out the rest.
func filterPeers(st *ipnstate.Status, now time.Time) ([]machine, error) {
	peers, err := elyPeers(st, now)
	if err != nil {
		return nil, err
	}
	list := []machine{}
	for id, peer := range peers {
		name := strings.TrimPrefix(id, "ely-")
		if name == "" {
			name = id
		}
		list = append(list, machine{ID: id, Name: name, Online: peer.Online, Login: selfLoginName(st)})
	}
	sort.Slice(list, func(i, j int) bool { return list[i].ID < list[j].ID })
	return list, nil
}

func authorized(r *http.Request, token string) bool {
	got, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok || len(got) != len(token) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(got), []byte(token)) == 1
}

func readConfig(r io.Reader) (config, error) {
	br := bufio.NewReaderSize(io.LimitReader(r, maxConfigLineBytes), maxConfigLineBytes)
	line, err := br.ReadBytes('\n')
	if err != nil && !errors.Is(err, io.EOF) {
		return config{}, fmt.Errorf("read config: %w", err)
	}
	var cfg config
	if err := json.Unmarshal(line, &cfg); err != nil {
		return config{}, fmt.Errorf("parse config: %w", err)
	}
	if strings.TrimSpace(cfg.Dir) == "" {
		return config{}, errors.New("config missing dir")
	}
	if len(cfg.HelperToken) < 16 {
		return config{}, errors.New("config helper_token too short")
	}
	if cfg.Port == 0 {
		cfg.Port = defaultTailnetPort
	}
	if cfg.Port < 1 || cfg.Port > 65535 {
		return config{}, fmt.Errorf("invalid tailnet port %d", cfg.Port)
	}
	if cfg.CorePort < 0 || cfg.CorePort > 65535 {
		return config{}, fmt.Errorf("invalid core port %d", cfg.CorePort)
	}
	return cfg, nil
}

func watchIPN(ctx context.Context, lc *local.Client, tracker *nodeTracker) {
	for {
		watcher, err := lc.WatchIPNBus(ctx, ipn.NotifyInitialState)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			log.Printf("tailnet: watch IPN bus failed: %v", err)
			select {
			case <-ctx.Done():
				return
			case <-time.After(time.Second):
			}
			continue
		}
		for {
			n, err := watcher.Next()
			if err != nil {
				watcher.Close()
				if ctx.Err() != nil {
					return
				}
				log.Printf("tailnet: IPN bus closed: %v", err)
				break
			}
			if n.BrowseToURL != nil && *n.BrowseToURL != "" {
				tracker.noteAuthURL(*n.BrowseToURL)
			}
			if n.State != nil {
				tracker.noteState(*n.State)
			}
			if n.State != nil || n.LoginFinished != nil || n.SelfChange != nil {
				sctx, cancel := context.WithTimeout(ctx, statusTimeout)
				if _, _, serr := refreshStatus(sctx, lc, tracker, time.Now); serr != nil && ctx.Err() == nil {
					log.Printf("tailnet: refresh status failed: %v", serr)
				}
				cancel()
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(500 * time.Millisecond):
		}
	}
}

// redactingWriter is the helper log's one exit: every line it passes on has its URLs redacted.
type redactingWriter struct{ w io.Writer }

func (r redactingWriter) Write(p []byte) (int, error) {
	if _, err := io.WriteString(r.w, redactURLs(string(p))); err != nil {
		return 0, err
	}
	return len(p), nil
}

func redactURLs(msg string) string {
	var out strings.Builder
	rest := msg
	for {
		idx := urlStart(rest)
		if idx < 0 {
			out.WriteString(rest)
			return out.String()
		}
		out.WriteString(rest[:idx])
		out.WriteString("<redacted-url>")
		end := idx
		for end < len(rest) && rest[end] != ' ' && rest[end] != '\t' && rest[end] != '\r' && rest[end] != '\n' {
			end++
		}
		rest = rest[end:]
	}
}

// urlStart is the byte offset of the first http:// or https:// in s, the scheme in any ASCII letter case, or -1.
func urlStart(s string) int {
	for i := 0; i < len(s); i++ {
		for _, scheme := range []string{"https://", "http://"} {
			if len(s)-i >= len(scheme) && asciiFold(s[i:i+len(scheme)]) == scheme {
				return i
			}
		}
	}
	return -1
}

func asciiFold(s string) string {
	b := []byte(s)
	for i, c := range b {
		if 'A' <= c && c <= 'Z' {
			b[i] = c + 'a' - 'A'
		}
	}
	return string(b)
}

func main() {
	log.SetOutput(redactingWriter{os.Stderr})
	cfg, err := readConfig(os.Stdin)
	if err != nil {
		log.Fatalf("tailnet: %v", err)
	}
	if err := ensurePrivateDir(cfg.Dir); err != nil {
		log.Fatalf("tailnet: prepare state dir: %v", err)
	}

	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	go func() {
		_, _ = io.Copy(io.Discard, os.Stdin)
		cancel()
	}()

	host := elyHostname(cfg.Hostname)
	srv := &tsnet.Server{
		Hostname:   host,
		Dir:        cfg.Dir,
		ControlURL: cfg.ControlURL,
		AuthKey:    cfg.AuthKey,
		Logf:       func(string, ...any) {},
		UserLogf:   func(f string, a ...any) { log.Printf("tsnet: %s", fmt.Sprintf(f, a...)) },
	}
	if err := srv.Start(); err != nil {
		log.Fatalf("tailnet: start tsnet: %v", err)
	}
	defer srv.Close()

	lc, err := srv.LocalClient()
	if err != nil {
		log.Fatalf("tailnet: local client: %v", err)
	}
	tracker, err := newNodeTracker(cfg.Dir)
	if err != nil {
		log.Fatalf("tailnet: %v", err)
	}
	go watchIPN(ctx, lc, tracker)

	tsLn, err := srv.Listen("tcp", ":"+strconv.Itoa(cfg.Port))
	if err != nil {
		log.Fatalf("tailnet: listen :%d: %v", cfg.Port, err)
	}
	defer tsLn.Close()

	coreWSBase := ""
	if cfg.CorePort > 0 {
		coreWSBase = fmt.Sprintf("ws://127.0.0.1:%d/api/tailnet", cfg.CorePort)
	}
	h := &helper{
		rootCtx:    ctx,
		cfg:        cfg,
		client:     lc,
		dial:       srv.Dial,
		tracker:    tracker,
		now:        time.Now,
		coreWSBase: coreWSBase,
	}

	loopLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		log.Fatalf("tailnet: listen loopback: %v", err)
	}
	defer loopLn.Close()

	loopSrv := &http.Server{Handler: h.loopbackHandler()}
	tsSrv := &http.Server{Handler: h.tailnetHandler()}
	go func() {
		if err := tsSrv.Serve(tsLn); err != nil && !errors.Is(err, http.ErrServerClosed) && ctx.Err() == nil {
			log.Printf("tailnet: tailnet server stopped: %v", err)
			cancel()
		}
	}()
	go func() {
		if err := loopSrv.Serve(loopLn); err != nil && !errors.Is(err, http.ErrServerClosed) && ctx.Err() == nil {
			log.Printf("tailnet: loopback server stopped: %v", err)
			cancel()
		}
	}()

	ready := struct {
		Port int    `json:"port"`
		Host string `json:"host"`
	}{Port: loopLn.Addr().(*net.TCPAddr).Port, Host: host}
	out, err := json.Marshal(ready)
	if err != nil {
		log.Fatalf("tailnet: marshal ready: %v", err)
	}
	if _, err := fmt.Fprintln(os.Stdout, string(out)); err != nil {
		log.Fatalf("tailnet: write ready: %v", err)
	}

	<-ctx.Done()
	shutCtx, shutCancel := context.WithTimeout(context.Background(), shutdownTimeout)
	defer shutCancel()
	_ = loopSrv.Shutdown(shutCtx)
	_ = tsSrv.Shutdown(shutCtx)
}
