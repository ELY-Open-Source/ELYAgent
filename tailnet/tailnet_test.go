package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"tailscale.com/client/tailscale/apitype"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg"
	"tailscale.com/types/key"
	"tailscale.com/types/views"
)

type fakeClient struct {
	mu         sync.Mutex
	status     *ipnstate.Status
	onStatus   func(ctx context.Context) (*ipnstate.Status, error)
	who        map[string]*apitype.WhoIsResponse
	loginCalls int
	onLogin    func()
}

func (f *fakeClient) Status(ctx context.Context) (*ipnstate.Status, error) {
	f.mu.Lock()
	cb := f.onStatus
	st := f.status
	f.mu.Unlock()
	if cb != nil {
		return cb(ctx)
	}
	return st, nil
}

func (f *fakeClient) StartLoginInteractive(context.Context) error {
	f.mu.Lock()
	f.loginCalls++
	cb := f.onLogin
	f.mu.Unlock()
	if cb != nil {
		cb()
	}
	return nil
}

func (f *fakeClient) WhoIs(_ context.Context, remoteAddr string) (*apitype.WhoIsResponse, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if w, ok := f.who[remoteAddr]; ok {
		return w, nil
	}
	if w, ok := f.who["*"]; ok {
		return w, nil
	}
	return nil, os.ErrNotExist
}

func makeKey(_ byte) key.NodePublic {
	return key.NewNode().Public()
}

func testStatus(selfLogin string, state string, expired bool) *ipnstate.Status {
	alice := tailcfg.UserID(10)
	bob := tailcfg.UserID(20)
	tags := views.SliceOf([]string{"tag:server"})
	return &ipnstate.Status{
		BackendState: state,
		Self: &ipnstate.PeerStatus{
			DNSName:      "ely-workstation.tail.ts.net.",
			HostName:     "ely-workstation",
			UserID:       alice,
			Online:       state == "Running",
			Expired:      expired,
			TailscaleIPs: []netip.Addr{netip.MustParseAddr("100.64.0.1")},
		},
		User: map[tailcfg.UserID]tailcfg.UserProfile{
			alice: {ID: alice, LoginName: selfLogin},
			bob:   {ID: bob, LoginName: "bob@example.com"},
		},
		Peer: map[key.NodePublic]*ipnstate.PeerStatus{
			makeKey(1): {
				DNSName:      "ely-macbook.tail.ts.net.",
				HostName:     "ely-macbook",
				UserID:       alice,
				Online:       true,
				TailscaleIPs: []netip.Addr{netip.MustParseAddr("100.64.0.2")},
			},
			makeKey(2): {
				DNSName:      "ely-offline.tail.ts.net.",
				HostName:     "ely-offline",
				UserID:       alice,
				Online:       false,
				TailscaleIPs: []netip.Addr{netip.MustParseAddr("100.64.0.3")},
			},
			makeKey(3): {
				DNSName:      "ely-other-user.tail.ts.net.",
				HostName:     "ely-other-user",
				UserID:       bob,
				Online:       true,
				TailscaleIPs: []netip.Addr{netip.MustParseAddr("100.64.0.4")},
			},
			makeKey(4): {
				DNSName:      "phone-alice.tail.ts.net.",
				HostName:     "phone-alice",
				UserID:       alice,
				Online:       true,
				TailscaleIPs: []netip.Addr{netip.MustParseAddr("100.64.0.5")},
			},
			makeKey(5): {
				DNSName:      "ely-tagged.tail.ts.net.",
				HostName:     "ely-tagged",
				UserID:       alice,
				Online:       true,
				Tags:         &tags,
				TailscaleIPs: []netip.Addr{netip.MustParseAddr("100.64.0.6")},
			},
			makeKey(6): {
				DNSName:      "ely-shared.tail.ts.net.",
				HostName:     "ely-shared",
				UserID:       alice,
				Online:       true,
				ShareeNode:   true,
				TailscaleIPs: []netip.Addr{netip.MustParseAddr("100.64.0.7")},
			},
			makeKey(7): {
				DNSName:      "ely-expired.tail.ts.net.",
				HostName:     "ely-expired",
				UserID:       alice,
				Online:       true,
				Expired:      true,
				TailscaleIPs: []netip.Addr{netip.MustParseAddr("100.64.0.8")},
			},
		},
	}
}

func TestElyHostname(t *testing.T) {
	if got := elyHostname("RaidenMei.local"); got != "ely-raidenmei" {
		t.Fatalf("got %q", got)
	}
	if got := elyHostname("My_Host  Name!"); got != "ely-my-host-name" {
		t.Fatalf("got %q", got)
	}
	if got := elyHostname("..."); got != "ely-machine" {
		t.Fatalf("got %q", got)
	}
	long := strings.Repeat("a", 80)
	if got := elyHostname(long); len(got) != 63 || !strings.HasPrefix(got, "ely-") {
		t.Fatalf("expected 63-char ely- name, got len=%d %q", len(got), got)
	}
}

func TestFilterPeersAndExpiry(t *testing.T) {
	now := time.Now()
	st := testStatus("alice@example.com", "Running", false)
	list, err := filterPeers(st, now)
	if err != nil {
		t.Fatalf("filterPeers: %v", err)
	}
	if !slices.Equal(list, []machine{{ID: "ely-macbook", Name: "macbook", Online: true, Login: "alice@example.com"}, {ID: "ely-offline", Name: "offline", Login: "alice@example.com"}}) {
		t.Fatalf("unexpected filtered machines: %+v", list)
	}

	// lookupPeer tells an offline machine from one that is not this login's.
	for id, want := range map[string][2]bool{"ely-macbook": {true, true}, "ely-offline": {true, false}, "ely-other-user": {}, "phone-alice": {}, "ely-tagged": {}, "ely-shared": {}, "ely-expired": {}, "ely-workstation": {}, "ely-none": {}} {
		if _, exists, online := lookupPeer(st, id, now); [2]bool{exists, online} != want {
			t.Fatalf("lookupPeer(%s) = %v, %v, want %v", id, exists, online, want)
		}
	}

	// Fresh NeedsLogin is not expired; NeedsLogin after prior login IS expired.
	fresh := testStatus("", "NeedsLogin", false)
	if detectExpired(fresh, false, now) {
		t.Fatal("fresh node without prior login must not be marked expired")
	}
	if !detectExpired(fresh, true, now) {
		t.Fatal("previously logged-in node returning to NeedsLogin must be marked expired")
	}
	past := now.Add(-time.Minute)
	st.Self.KeyExpiry = &past
	if !detectExpired(st, true, now) {
		t.Fatal("past KeyExpiry must be marked expired")
	}
}

// T209: two nodes that share a name (a reinstalled machine's old entry) reach the one that is online, as the list shows.
func TestLookupPeerPrefersTheOnlineNodeOfAName(t *testing.T) {
	st := testStatus("alice@example.com", "Running", false)
	for i := byte(0); i < 4; i++ {
		st.Peer[makeKey(i)] = &ipnstate.PeerStatus{HostName: "ely-twin", UserID: st.Self.UserID, Online: i == 0, TailscaleIPs: []netip.Addr{netip.AddrFrom4([4]byte{100, 64, 1, i})}}
	}
	for range 100 {
		peer, exists, online := lookupPeer(st, "ely-twin", time.Now())
		if !exists || !online || peer.TailscaleIPs[0] != netip.MustParseAddr("100.64.1.0") {
			t.Fatalf("lookupPeer = %+v, %v, %v", peer, exists, online)
		}
	}
}

// T209: when one end of a tunnel closes, the other end gets a normal close, not a cut connection.
func TestRelayClosesTheOtherEndNormally(t *testing.T) {
	for i := range 100 {
		ends := make(chan *websocket.Conn, 2)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			c, err := websocket.Accept(w, r, nil)
			if err != nil {
				return
			}
			ends <- c
			<-r.Context().Done()
		}))
		dial := func() *websocket.Conn {
			c, _, err := websocket.Dial(context.Background(), "ws"+strings.TrimPrefix(srv.URL, "http"), nil)
			if err != nil {
				t.Fatalf("dial: %v", err)
			}
			return c
		}
		left, right := dial(), dial()
		done := make(chan struct{})
		go func() { relayWS(context.Background(), <-ends, <-ends); close(done) }()
		got := make(chan error, 1)
		go func() { _, _, err := right.Read(context.Background()); got <- err }()
		_ = left.Close(websocket.StatusGoingAway, "")
		if err := <-got; websocket.CloseStatus(err) != websocket.StatusNormalClosure {
			t.Fatalf("round %d: the other end read %v", i, err)
		}
		select {
		case <-done:
		case <-time.After(3 * time.Second):
			t.Fatal("relay did not end within 3s")
		}
		_ = right.CloseNow()
		srv.CloseClientConnections()
		srv.Close()
	}
}

func repoTempDir(t *testing.T) string {
	t.Helper()
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("cannot resolve test file path")
	}
	repo, err := filepath.EvalSymlinks(filepath.Join(filepath.Dir(file), ".."))
	if err != nil {
		t.Fatalf("resolve repo root: %v", err)
	}
	tmp := filepath.Join(repo, ".tmp")
	if err := os.MkdirAll(tmp, 0o755); err != nil {
		t.Fatalf("mkdir .tmp: %v", err)
	}
	tmpReal, err := filepath.EvalSymlinks(tmp)
	if err != nil || tmpReal != tmp {
		t.Fatalf(".tmp resolves outside repo: %q", tmpReal)
	}
	dir, err := os.MkdirTemp(tmpReal, fmt.Sprintf("tailnet-test-%d-", os.Getpid()))
	if err != nil {
		t.Fatalf("mkdirtemp: %v", err)
	}
	dirReal, err := filepath.EvalSymlinks(dir)
	if err != nil || filepath.Dir(dirReal) != tmpReal {
		t.Fatalf("temp dir resolves outside .tmp: %q", dirReal)
	}
	t.Cleanup(func() {
		if err := os.RemoveAll(dirReal); err != nil {
			t.Errorf("remove temp dir: %v", err)
		}
	})
	return dirReal
}

func TestLoopbackAPIAndLoginFlow(t *testing.T) {
	dir := repoTempDir(t)
	tracker, err := newNodeTracker(dir)
	if err != nil {
		t.Fatalf("newNodeTracker: %v", err)
	}
	fc := &fakeClient{status: testStatus("", "NeedsLogin", false)}
	fc.onLogin = func() {
		tracker.noteAuthURL("https://login.tailscale.com/a/test123")
	}
	tok := "0123456789abcdef0123456789abcdef"
	h := &helper{
		rootCtx: context.Background(),
		cfg:     config{Dir: dir, HelperToken: tok, Port: defaultTailnetPort},
		client:  fc,
		tracker: tracker,
		now:     time.Now,
	}
	srv := httptest.NewServer(h.loopbackHandler())
	defer srv.Close()

	// Missing Bearer token -> 401.
	res, err := http.Get(srv.URL + "/status")
	if err != nil || res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without auth, got %v %v", res, err)
	}
	res.Body.Close()

	// POST /login returns the interactive auth URL.
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/login", nil)
	req.Header.Set("Authorization", "Bearer "+tok)
	res, err = http.DefaultClient.Do(req)
	if err != nil || res.StatusCode != http.StatusOK {
		t.Fatalf("POST /login failed: %v %v", res, err)
	}
	var lr loginReply
	if err := json.NewDecoder(res.Body).Decode(&lr); err != nil {
		t.Fatalf("decode loginReply: %v", err)
	}
	res.Body.Close()
	if lr.Login == nil || *lr.Login != "https://login.tailscale.com/a/test123" || lr.Online {
		t.Fatalf("unexpected loginReply: %+v", lr)
	}

	// Second POST /login while Status.AuthURL still holds the old expired URL ignores stale ticks and waits for async BrowseToURL.
	fc.mu.Lock()
	fc.status.AuthURL = "https://login.tailscale.com/a/test123"
	fc.onLogin = func() {
		go func() {
			time.Sleep(400 * time.Millisecond)
			tracker.noteAuthURL("https://login.tailscale.com/a/fresh456")
		}()
	}
	fc.mu.Unlock()
	req, _ = http.NewRequest(http.MethodPost, srv.URL+"/login", nil)
	req.Header.Set("Authorization", "Bearer "+tok)
	res, err = http.DefaultClient.Do(req)
	if err != nil || res.StatusCode != http.StatusOK {
		t.Fatalf("second POST /login failed: %v %v", res, err)
	}
	var lr2 loginReply
	if err := json.NewDecoder(res.Body).Decode(&lr2); err != nil {
		t.Fatalf("decode second loginReply: %v", err)
	}
	res.Body.Close()
	if lr2.Login == nil || *lr2.Login != "https://login.tailscale.com/a/fresh456" {
		t.Fatalf("expected fresh async auth URL, got %+v", lr2)
	}

	// Simulate temporary write failure on logged_in, verify retry succeeds and account switch updates marker.
	markerPath := filepath.Join(dir, loggedInFile)
	if err := os.Mkdir(markerPath, 0o700); err != nil {
		t.Fatalf("block marker path: %v", err)
	}
	fc.mu.Lock()
	fc.status = testStatus("alice@example.com", "Running", false)
	fc.mu.Unlock()
	tracker.applyStatus(fc.status, time.Now(), tracker.authGeneration())
	if err := os.Remove(markerPath); err != nil {
		t.Fatalf("unblock marker path: %v", err)
	}

	// Transition to Running -> GET /status retries persisting logged_in and GET /api/machines returns ely-macbook.
	req, _ = http.NewRequest(http.MethodGet, srv.URL+"/status", nil)
	req.Header.Set("Authorization", "Bearer "+tok)
	res, err = http.DefaultClient.Do(req)
	if err != nil || res.StatusCode != http.StatusOK {
		t.Fatalf("GET /status failed: %v %v", res, err)
	}
	var sr statusReply
	_ = json.NewDecoder(res.Body).Decode(&sr)
	res.Body.Close()
	if !sr.Online || sr.Expired || sr.Login != "alice@example.com" {
		t.Fatalf("unexpected statusReply: %+v", sr)
	}
	if raw, err := os.ReadFile(markerPath); err != nil || strings.TrimSpace(string(raw)) != "alice@example.com" {
		t.Fatalf("expected logged_in marker alice@example.com, got %q err=%v", string(raw), err)
	}

	req, _ = http.NewRequest(http.MethodGet, srv.URL+"/api/machines", nil)
	req.Header.Set("Authorization", "Bearer "+tok)
	res, err = http.DefaultClient.Do(req)
	if err != nil || res.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/machines failed: %v %v", res, err)
	}
	var machines []machine
	_ = json.NewDecoder(res.Body).Decode(&machines)
	res.Body.Close()
	if !slices.Equal(machines, []machine{{ID: "ely-macbook", Name: "macbook", Online: true, Login: "alice@example.com"}, {ID: "ely-offline", Name: "offline", Login: "alice@example.com"}}) {
		t.Fatalf("unexpected machines: %+v", machines)
	}

	// Switch account to bob@example.com -> logged_in updates so restart into NeedsLogin shows bob@example.com.
	tracker.applyStatus(testStatus("bob@example.com", "Running", false), time.Now(), tracker.authGeneration())
	tracker2, err := newNodeTracker(dir)
	if err != nil {
		t.Fatalf("newNodeTracker reload: %v", err)
	}
	snap2 := tracker2.applyStatus(testStatus("", "NeedsLogin", false), time.Now(), tracker2.authGeneration())
	if !snap2.Expired || snap2.Online || snap2.Login != "bob@example.com" {
		t.Fatalf("expected expired=true with updated bob@example.com after restart, got %+v", snap2)
	}

	// URL redaction strips auth tokens from tsnet UserLogf output.
	redacted := redactURLs("To start this tsnet server, go to: https://login.tailscale.com/a/secret123 now")
	if strings.Contains(redacted, "secret123") || !strings.Contains(redacted, "<redacted-url>") {
		t.Fatalf("unexpected redaction: %q", redacted)
	}
}

func TestIncomingAndOutboundWSRelay(t *testing.T) {
	tok := "fedcba9876543210fedcba9876543210"
	// Mock Core /api/tailnet verifying helper_token and X-Ely-Tailnet-Login == alice@example.com.
	coreSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !authorized(r, tok) {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		if r.Header.Get("X-Ely-Tailnet-Login") != "alice@example.com" {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		c, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		defer c.CloseNow()
		_ = c.Write(r.Context(), websocket.MessageText, []byte(`{"type":"hello","version":1}`))
		typ, msg, err := c.Read(r.Context())
		if err == nil {
			_ = c.Write(r.Context(), typ, msg)
		}
	}))
	defer coreSrv.Close()

	fc := &fakeClient{
		status: testStatus("alice@example.com", "Running", false),
		who: map[string]*apitype.WhoIsResponse{
			"*": {
				Node:        &tailcfg.Node{ComputedName: "ely-macbook"},
				UserProfile: &tailcfg.UserProfile{LoginName: "bob@example.com"},
			},
		},
	}
	trackerIn, err := newNodeTracker("")
	if err != nil {
		t.Fatalf("newNodeTracker: %v", err)
	}
	h := &helper{
		rootCtx:    context.Background(),
		cfg:        config{HelperToken: tok, Port: defaultTailnetPort},
		client:     fc,
		tracker:    trackerIn,
		now:        time.Now,
		coreWSBase: "ws" + strings.TrimPrefix(coreSrv.URL, "http"),
	}
	tsSrv := httptest.NewServer(h.tailnetHandler())
	defer tsSrv.Close()

	// Different login (bob@example.com) must be rejected with 403.
	_, resp, err := websocket.Dial(context.Background(), "ws"+strings.TrimPrefix(tsSrv.URL, "http")+"/api/m/local", nil)
	if err == nil || resp == nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for mismatched login, got err=%v resp=%v", err, resp)
	}

	// Local account switched to bob while mock Core still accepts alice: helper must reject alice peer with 403.
	fc.mu.Lock()
	fc.status = testStatus("bob@example.com", "Running", false)
	fc.who["*"] = &apitype.WhoIsResponse{
		Node:        &tailcfg.Node{ComputedName: "ely-macbook"},
		UserProfile: &tailcfg.UserProfile{LoginName: "alice@example.com"},
	}
	fc.mu.Unlock()
	_, resp, err = websocket.Dial(context.Background(), "ws"+strings.TrimPrefix(tsSrv.URL, "http")+"/api/m/local", nil)
	if err == nil || resp == nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 when helper local login moved to bob while Core still expects alice, got err=%v resp=%v", err, resp)
	}
	fc.mu.Lock()
	fc.status = testStatus("alice@example.com", "Running", false)
	fc.mu.Unlock()

	// Peer with past KeyExpiry is rejected with 403 even if LoginName matches.
	fc.mu.Lock()
	fc.who["*"] = &apitype.WhoIsResponse{
		Node:        &tailcfg.Node{ComputedName: "ely-macbook", KeyExpiry: time.Now().Add(-time.Minute)},
		UserProfile: &tailcfg.UserProfile{LoginName: "alice@example.com"},
	}
	fc.mu.Unlock()
	_, resp, err = websocket.Dial(context.Background(), "ws"+strings.TrimPrefix(tsSrv.URL, "http")+"/api/m/local", nil)
	if err == nil || resp == nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for expired KeyExpiry peer, got err=%v resp=%v", err, resp)
	}

	// Offline CLI mode (no Core port -> empty coreWSBase) refuses incoming tailnet with 503.
	noCoreTracker, err := newNodeTracker("")
	if err != nil {
		t.Fatalf("newNodeTracker: %v", err)
	}
	noCoreH := &helper{rootCtx: context.Background(), cfg: config{HelperToken: tok}, client: fc, tracker: noCoreTracker, now: time.Now}
	noCoreSrv := httptest.NewServer(noCoreH.tailnetHandler())
	_, resp, err = websocket.Dial(context.Background(), "ws"+strings.TrimPrefix(noCoreSrv.URL, "http")+"/api/m/local", nil)
	noCoreSrv.Close()
	if err == nil || resp == nil || resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 when coreWSBase is empty, got err=%v resp=%v", err, resp)
	}

	// Matching login (alice@example.com) succeeds end-to-end via outbound proxy /api/m/ely-macbook.
	fc.mu.Lock()
	fc.who["*"] = &apitype.WhoIsResponse{
		Node:        &tailcfg.Node{ComputedName: "ely-macbook"},
		UserProfile: &tailcfg.UserProfile{LoginName: "alice@example.com"},
	}
	fc.mu.Unlock()
	tsAddr := strings.TrimPrefix(tsSrv.URL, "http://")
	h.dial = func(ctx context.Context, network, _ string) (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(ctx, network, tsAddr)
	}
	loopSrv := httptest.NewServer(h.loopbackHandler())
	defer loopSrv.Close()

	wsURL := "ws" + strings.TrimPrefix(loopSrv.URL, "http") + "/api/m/ely-macbook"
	// T221: asked for as another login's machine, the one of the same name is not reached.
	for _, login := range []string{"bob%40example.com", "%zz"} {
		_, resp, err := websocket.Dial(context.Background(), wsURL, &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": {"Bearer " + tok}, "X-Ely-Login": {login}}})
		if err == nil || resp == nil || resp.StatusCode != http.StatusNotFound {
			t.Fatalf("expected 404 for login %s, got err=%v resp=%v", login, err, resp)
		}
	}
	conn, _, err := websocket.Dial(context.Background(), wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{"Authorization": {"Bearer " + tok}, "X-Ely-Login": {"alice%40example.com"}},
	})
	if err != nil {
		t.Fatalf("outbound dial failed: %v", err)
	}
	defer conn.CloseNow()
	_, hello, err := conn.Read(context.Background())
	if err != nil || string(hello) != `{"type":"hello","version":1}` {
		t.Fatalf("unexpected hello: %q err=%v", hello, err)
	}
	if err := conn.Write(context.Background(), websocket.MessageText, []byte(`{"id":1,"method":"sessions.list"}`)); err != nil {
		t.Fatalf("write failed: %v", err)
	}
	_, echo, err := conn.Read(context.Background())
	if err != nil || string(echo) != `{"id":1,"method":"sessions.list"}` {
		t.Fatalf("unexpected echo: %q err=%v", echo, err)
	}
}

func TestInFlightStatusDoesNotOverwriteNewerAuthURL(t *testing.T) {
	oldURL := "https://login.tailscale.com/a/old111"
	newURL := "https://login.tailscale.com/a/new222"

	// Case A: in-flight Status carrying oldURL completes after noteAuthURL(newURL).
	tracker, err := newNodeTracker("")
	if err != nil {
		t.Fatalf("newNodeTracker: %v", err)
	}
	tracker.noteAuthURL(oldURL)
	tracker.beginInteractiveLogin()
	started := make(chan struct{})
	release := make(chan struct{})
	fc := &fakeClient{
		onStatus: func(context.Context) (*ipnstate.Status, error) {
			close(started)
			<-release
			st := testStatus("", "NeedsLogin", false)
			st.AuthURL = oldURL
			return st, nil
		},
	}
	done := make(chan error, 1)
	go func() {
		_, _, serr := refreshStatus(context.Background(), fc, tracker, time.Now)
		done <- serr
	}()
	<-started
	tracker.noteAuthURL(newURL)
	close(release)
	if err := <-done; err != nil {
		t.Fatalf("refreshStatus: %v", err)
	}
	if got := tracker.snapshot().AuthURL; got != newURL {
		t.Fatalf("Case A: expected %q, got %q", newURL, got)
	}

	// Case B: two concurrent refreshStatus calls where the second adopts newURL via applyStatus before the first returns oldURL.
	tracker2, err := newNodeTracker("")
	if err != nil {
		t.Fatalf("newNodeTracker: %v", err)
	}
	tracker2.noteAuthURL(oldURL)
	tracker2.beginInteractiveLogin()
	firstStarted := make(chan struct{})
	releaseFirst := make(chan struct{})
	var callMu sync.Mutex
	calls := 0
	fc2 := &fakeClient{
		onStatus: func(context.Context) (*ipnstate.Status, error) {
			callMu.Lock()
			calls++
			n := calls
			callMu.Unlock()
			st := testStatus("", "NeedsLogin", false)
			if n == 1 {
				close(firstStarted)
				<-releaseFirst
				st.AuthURL = oldURL
				return st, nil
			}
			st.AuthURL = newURL
			return st, nil
		},
	}
	done1 := make(chan error, 1)
	go func() {
		_, _, serr := refreshStatus(context.Background(), fc2, tracker2, time.Now)
		done1 <- serr
	}()
	<-firstStarted
	if _, snap, serr := refreshStatus(context.Background(), fc2, tracker2, time.Now); serr != nil || snap.AuthURL != newURL {
		t.Fatalf("Case B second refresh failed: snap=%+v err=%v", snap, serr)
	}
	close(releaseFirst)
	if err := <-done1; err != nil {
		t.Fatalf("Case B first refresh: %v", err)
	}
	if got := tracker2.snapshot().AuthURL; got != newURL {
		t.Fatalf("Case B: expected %q, got %q", newURL, got)
	}
}

func TestIncomingRelayClosesOnIdentityChangeAndPausedPeerExpiry(t *testing.T) {
	tok := "11112222333344445555666677778888"

	// Subtest 1: active peer whose WhoIs login changes while local stays Running disconnects within 3s.
	t.Run("peer_login_change", func(t *testing.T) {
		coreClosed := make(chan struct{})
		coreSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			c, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
			if err != nil {
				return
			}
			defer func() {
				_ = c.CloseNow()
				close(coreClosed)
			}()
			_ = c.Write(r.Context(), websocket.MessageText, []byte(`{"type":"hello"}`))
			for {
				if _, _, err := c.Read(r.Context()); err != nil {
					return
				}
			}
		}))
		defer coreSrv.Close()

		fc := &fakeClient{
			status: testStatus("alice@example.com", "Running", false),
			who: map[string]*apitype.WhoIsResponse{
				"*": {Node: &tailcfg.Node{ComputedName: "ely-macbook"}, UserProfile: &tailcfg.UserProfile{LoginName: "alice@example.com"}},
			},
		}
		tracker, _ := newNodeTracker("")
		h := &helper{rootCtx: context.Background(), cfg: config{HelperToken: tok}, client: fc, tracker: tracker, now: time.Now, coreWSBase: "ws" + strings.TrimPrefix(coreSrv.URL, "http")}
		handlerDone := make(chan struct{})
		tsSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			defer close(handlerDone)
			h.tailnetHandler().ServeHTTP(w, r)
		}))
		defer tsSrv.Close()

		conn, _, err := websocket.Dial(context.Background(), "ws"+strings.TrimPrefix(tsSrv.URL, "http")+"/api/m/local", nil)
		if err != nil {
			t.Fatalf("dial: %v", err)
		}
		defer conn.CloseNow()
		if _, _, err := conn.Read(context.Background()); err != nil {
			t.Fatalf("read hello: %v", err)
		}

		fc.mu.Lock()
		fc.who["*"] = &apitype.WhoIsResponse{Node: &tailcfg.Node{ComputedName: "ely-macbook"}, UserProfile: &tailcfg.UserProfile{LoginName: "bob@example.com"}}
		fc.mu.Unlock()

		rctx, rcancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer rcancel()
		if _, _, err := conn.Read(rctx); err == nil {
			t.Fatal("expected peer connection to close after WhoIs login changed")
		} else if rctx.Err() != nil {
			t.Fatalf("peer connection still open 3s after WhoIs login changed: %v", err)
		}
		select {
		case <-handlerDone:
		case <-time.After(3 * time.Second):
			t.Fatal("tailnet handler did not exit within 3s")
		}
		select {
		case <-coreClosed:
		case <-time.After(3 * time.Second):
			t.Fatal("core connection did not close within 3s")
		}
	})

	// Subtests 2 & 3: paused peer under heavy Core write backpressure disconnects within 3s without resuming reads.
	runPaused := func(t *testing.T, trigger func(fc *fakeClient)) {
		t.Helper()
		coreClosed := make(chan struct{})
		var sent atomic.Int64
		var lastWrite atomic.Int64
		payload := []byte(strings.Repeat("x", 64*1024))
		coreSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			c, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
			if err != nil {
				return
			}
			defer func() {
				_ = c.CloseNow()
				close(coreClosed)
			}()
			if err := c.Write(r.Context(), websocket.MessageText, []byte(`{"type":"hello"}`)); err != nil {
				return
			}
			lastWrite.Store(time.Now().UnixNano())
			for i := 0; i < 4000; i++ {
				if err := c.Write(r.Context(), websocket.MessageText, payload); err != nil {
					return
				}
				sent.Add(1)
				lastWrite.Store(time.Now().UnixNano())
			}
			for {
				if _, _, err := c.Read(r.Context()); err != nil {
					return
				}
			}
		}))
		defer coreSrv.Close()

		fc := &fakeClient{
			status: testStatus("alice@example.com", "Running", false),
			who: map[string]*apitype.WhoIsResponse{
				"*": {Node: &tailcfg.Node{ComputedName: "ely-macbook"}, UserProfile: &tailcfg.UserProfile{LoginName: "alice@example.com"}},
			},
		}
		tracker, _ := newNodeTracker("")
		h := &helper{rootCtx: context.Background(), cfg: config{HelperToken: tok}, client: fc, tracker: tracker, now: time.Now, coreWSBase: "ws" + strings.TrimPrefix(coreSrv.URL, "http")}
		handlerDone := make(chan struct{})
		tsSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			defer close(handlerDone)
			h.tailnetHandler().ServeHTTP(w, r)
		}))
		defer tsSrv.Close()

		conn, _, err := websocket.Dial(context.Background(), "ws"+strings.TrimPrefix(tsSrv.URL, "http")+"/api/m/local", nil)
		if err != nil {
			t.Fatalf("dial: %v", err)
		}
		defer conn.CloseNow()
		if _, _, err := conn.Read(context.Background()); err != nil {
			t.Fatalf("read hello: %v", err)
		}
		// Stop reading from conn completely and wait until TCP buffers fill and Core writes stall.
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			lw := lastWrite.Load()
			if sent.Load() > 0 && lw > 0 && time.Since(time.Unix(0, lw)) >= 150*time.Millisecond {
				break
			}
			time.Sleep(25 * time.Millisecond)
		}
		if sent.Load() >= 4000 {
			t.Fatalf("expected backpressure stall before sending all 4000 frames, sent=%d", sent.Load())
		}

		start := time.Now()
		trigger(fc)

		select {
		case <-handlerDone:
		case <-time.After(3 * time.Second):
			t.Fatal("paused peer relay handler did not terminate within 3s while peer stopped reading")
		}
		select {
		case <-coreClosed:
		case <-time.After(3 * time.Second):
			t.Fatal("core connection did not close within 3s")
		}
		if elapsed := time.Since(start); elapsed >= 3*time.Second {
			t.Fatalf("disconnect took too long: %v", elapsed)
		}
	}

	t.Run("paused_peer_whois_expired", func(t *testing.T) {
		runPaused(t, func(fc *fakeClient) {
			fc.mu.Lock()
			fc.who["*"] = &apitype.WhoIsResponse{
				Node:        &tailcfg.Node{ComputedName: "ely-macbook", KeyExpiry: time.Now().Add(-time.Minute)},
				UserProfile: &tailcfg.UserProfile{LoginName: "alice@example.com"},
			}
			fc.mu.Unlock()
		})
	})

	t.Run("paused_peer_local_expired", func(t *testing.T) {
		runPaused(t, func(fc *fakeClient) {
			fc.mu.Lock()
			fc.status = testStatus("alice@example.com", "NeedsLogin", true)
			fc.mu.Unlock()
		})
	})
}

func TestNodeTrackerAndPrivatePermissionsErrors(t *testing.T) {
	dir := repoTempDir(t)
	// Non-ENOENT error (logged_in is a directory) must fail newNodeTracker instead of returning fresh state.
	markerDir := filepath.Join(dir, loggedInFile)
	if err := os.Mkdir(markerDir, 0o700); err != nil {
		t.Fatalf("mkdir logged_in: %v", err)
	}
	if _, err := newNodeTracker(dir); err == nil {
		t.Fatal("expected newNodeTracker to fail when logged_in cannot be read")
	}
	if err := os.Remove(markerDir); err != nil {
		t.Fatalf("remove marker dir: %v", err)
	}

	if err := ensurePrivateDir(dir); err != nil {
		t.Fatalf("ensurePrivateDir: %v", err)
	}
	if err := writePrivateFile(markerDir, []byte("alice@example.com")); err != nil {
		t.Fatalf("writePrivateFile: %v", err)
	}
	if runtime.GOOS != "windows" {
		if info, err := os.Stat(dir); err != nil || info.Mode().Perm() != 0o700 {
			t.Fatalf("expected dir mode 0700, got %v err=%v", info.Mode().Perm(), err)
		}
		if info, err := os.Stat(markerDir); err != nil || info.Mode().Perm() != 0o600 {
			t.Fatalf("expected file mode 0600, got %v err=%v", info.Mode().Perm(), err)
		}
	}
}
