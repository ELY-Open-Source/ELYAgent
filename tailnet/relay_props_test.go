package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"tailscale.com/client/tailscale/apitype"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg"
)

func whoIs(login string, change func(*tailcfg.Node)) *apitype.WhoIsResponse {
	node := &tailcfg.Node{ComputedName: "ely-macbook"}
	if change != nil {
		change(node)
	}
	return &apitype.WhoIsResponse{Node: node, UserProfile: &tailcfg.UserProfile{LoginName: login}}
}

// TestI50AnIdentityChangeCutsBothEndsAtOnce (B098), over 12 changes of a connected peer or of this machine, and none, × whether the peer still reads: within 4 s of a change the relay is over and its connection to Core too, without waiting for a close handshake, which a peer that does not read would hold for 5 s; with no change the relay goes on for the 2.5 s it is watched.
func TestI50AnIdentityChangeCutsBothEndsAtOnce(t *testing.T) {
	const alice = "alice@example.com"
	changes := map[string]func(*fakeClient){
		"nothing":          nil,
		"peer login":       func(f *fakeClient) { f.who["*"] = whoIs("bob@example.com", nil) },
		"peer login blank": func(f *fakeClient) { f.who["*"] = whoIs(" ", nil) },
		"peer tagged": func(f *fakeClient) {
			f.who["*"] = whoIs(alice, func(n *tailcfg.Node) { n.Tags = []string{"tag:server"} })
		},
		"peer expired": func(f *fakeClient) { f.who["*"] = whoIs(alice, func(n *tailcfg.Node) { n.Expired = true }) },
		"peer key ran out": func(f *fakeClient) {
			f.who["*"] = whoIs(alice, func(n *tailcfg.Node) { n.KeyExpiry = time.Now().Add(-time.Minute) })
		},
		"peer has no node": func(f *fakeClient) {
			f.who["*"] = &apitype.WhoIsResponse{UserProfile: &tailcfg.UserProfile{LoginName: alice}}
		},
		"peer gone": func(f *fakeClient) { delete(f.who, "*") },
		"own login": func(f *fakeClient) { f.status = testStatus("bob@example.com", "Running", false) },
		"both logins": func(f *fakeClient) {
			f.who["*"], f.status = whoIs("bob@example.com", nil), testStatus("bob@example.com", "Running", false)
		},
		"own login expired":   func(f *fakeClient) { f.status = testStatus(alice, "Running", true) },
		"this machine is off": func(f *fakeClient) { f.status = testStatus(alice, "Stopped", false) },
		"status unavailable": func(f *fakeClient) {
			f.onStatus = func(context.Context) (*ipnstate.Status, error) { return nil, fmt.Errorf("down") }
		},
	}
	if len(changes) != 13 {
		t.Fatalf("%d changes", len(changes))
	}
	for name, change := range changes {
		for _, reading := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s, peer reads %v", name, reading), func(t *testing.T) {
				t.Parallel()
				coreEnded := make(chan struct{})
				core := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					c, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
					if err != nil {
						return
					}
					defer close(coreEnded)
					defer c.CloseNow()
					_ = c.Write(r.Context(), websocket.MessageText, []byte("hello"))
					for {
						if _, _, err := c.Read(r.Context()); err != nil {
							return
						}
					}
				}))
				defer core.Close()
				fc := &fakeClient{status: testStatus(alice, "Running", false), who: map[string]*apitype.WhoIsResponse{"*": whoIs(alice, nil)}}
				tracker, err := newNodeTracker("")
				if err != nil {
					t.Fatal(err)
				}
				root, stop := context.WithCancel(context.Background())
				defer stop()
				h := &helper{rootCtx: root, cfg: config{HelperToken: "t"}, client: fc, tracker: tracker, now: time.Now, coreWSBase: "ws" + strings.TrimPrefix(core.URL, "http")}
				ended := make(chan struct{})
				srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					defer close(ended)
					h.tailnetHandler().ServeHTTP(w, r)
				}))
				defer srv.Close()
				conn, _, err := websocket.Dial(context.Background(), "ws"+strings.TrimPrefix(srv.URL, "http")+"/api/m/local", nil)
				if err != nil {
					t.Fatalf("dial: %v", err)
				}
				defer conn.CloseNow()
				if _, _, err := conn.Read(context.Background()); err != nil {
					t.Fatalf("read hello: %v", err)
				}
				if reading {
					go func() { _, _, _ = conn.Read(context.Background()) }()
				}
				if change == nil {
					select {
					case <-ended:
						t.Fatal("a peer nothing changed about was cut")
					case <-time.After(2500 * time.Millisecond):
					}
					stop()
					<-ended
					return
				}
				fc.mu.Lock()
				change(fc)
				fc.mu.Unlock()
				// One recheck interval, then nothing to wait for; a close handshake alone would take 5 s.
				limit := time.After(4 * time.Second)
				for what, done := range map[string]chan struct{}{"the relay": ended, "Core's end": coreEnded} {
					select {
					case <-done:
					case <-limit:
						t.Fatalf("%s was still open 4 s on", what)
					}
				}
			})
		}
	}
}

// TestI50LoginServesOnlyItsOwnRoundsURL (B589), exhaustive over when an older URL is pushed × what the read before the login and the two polls after it return: /login never answers with a URL known before its round started, and answers with one that a push or a poll of the round gave.
func TestI50LoginServesOnlyItsOwnRoundsURL(t *testing.T) {
	var byPush, byPoll, cases atomic.Int32
	t.Cleanup(func() {
		if cases.Load() != 81 || byPush.Load() == 0 || byPoll.Load() == 0 {
			t.Errorf("%d cases, served by a push of the round in %d, by a first poll in %d", cases.Load(), byPush.Load(), byPoll.Load())
		}
	})
	const older, known, fresh = "https://login.tailscale.com/a/older", "https://login.tailscale.com/a/known", "https://login.tailscale.com/a/fresh"
	reads := []string{"", older, known}
	for _, push := range []string{"never", "before", "during the read"} {
		for n := 0; n < 27; n++ {
			first, polls := reads[n%3], []string{reads[n/3%3], reads[n/9]}
			t.Run(fmt.Sprintf("pushed %s, reads %d", push, n), func(t *testing.T) {
				t.Parallel()
				tracker, err := newNodeTracker("")
				if err != nil {
					t.Fatal(err)
				}
				before := map[string]bool{first: true}
				if push != "never" {
					before[known] = true
				}
				done := 0
				polled, came := map[string]bool{}, false // what this round's polls gave, and whether fresh was pushed
				fc := &fakeClient{}
				fc.onStatus = func(context.Context) (*ipnstate.Status, error) {
					st := testStatus("", "NeedsLogin", false)
					fc.mu.Lock()
					n := done
					done++
					fc.mu.Unlock()
					switch {
					case n == 0:
						st.AuthURL = first
						if push == "during the read" {
							tracker.noteAuthURL(known)
						}
					case n <= len(polls):
						st.AuthURL = polls[n-1]
						fc.mu.Lock()
						polled[st.AuthURL] = true
						fc.mu.Unlock()
					case n == len(polls)+1:
						fc.mu.Lock()
						came = true
						fc.mu.Unlock()
						tracker.noteAuthURL(fresh)
						st.AuthURL = polls[1]
					}
					return st, nil
				}
				if push == "before" {
					tracker.noteAuthURL(known)
				}
				h := &helper{rootCtx: context.Background(), cfg: config{HelperToken: "t"}, client: fc, tracker: tracker, now: time.Now}
				rec := httptest.NewRecorder()
				req := httptest.NewRequest(http.MethodPost, "/login", nil)
				req.Header.Set("Authorization", "Bearer t")
				h.loopbackHandler().ServeHTTP(rec, req)
				var got loginReply
				if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil || got.Login == nil {
					t.Fatalf("status %d: %s: %v", rec.Code, rec.Body.String(), err)
				}
				if before[*got.Login] {
					t.Fatalf("read %q, polls %q: served %q, known before the round", first, polls, *got.Login)
				}
				fc.mu.Lock()
				gave, came := polled[*got.Login], came
				fc.mu.Unlock()
				switch {
				case *got.Login == fresh && came:
					byPush.Add(1)
				case gave:
					byPoll.Add(1)
				default:
					t.Fatalf("read %q, polls %q: served %q, which nothing in the round gave", first, polls, *got.Login)
				}
				cases.Add(1)
			})
		}
	}
}
