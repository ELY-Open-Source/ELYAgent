package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"tailscale.com/ipn/ipnstate"
)

// TestI50StaleStatusNeverChangesTheAuthURL runs seeded interleavings of login starts, noted auth URLs, status reads begun and status snapshots landing; a snapshot read before the latest auth change leaves everything /status and /login serve as it was, a noted URL is the one served, a polled URL seen before never becomes the served one, and a fresh online snapshot clears it.
func TestI50StaleStatusNeverChangesTheAuthURL(t *testing.T) {
	urls := []string{"https://login.tailscale.com/a/one", "https://login.tailscale.com/a/two", "https://login.tailscale.com/a/three"}
	for seed := int64(1); seed <= 600; seed++ {
		rng := rand.New(rand.NewSource(seed))
		tracker, err := newNodeTracker("")
		if err != nil {
			t.Fatalf("newNodeTracker: %v", err)
		}
		var reads []uint64
		var steps []string
		seen := map[string]bool{}
		for step := 0; step < 30; step++ {
			switch rng.Intn(4) {
			case 0:
				tracker.beginInteractiveLogin()
				steps = append(steps, "begin")
			case 1:
				u := urls[rng.Intn(len(urls))]
				tracker.noteAuthURL(u)
				seen[u] = true
				steps = append(steps, "note "+u[len(u)-3:])
				if got := tracker.snapshot().AuthURL; got != u {
					t.Fatalf("seed %d after %v: noted %q, serves %q", seed, steps, u, got)
				}
			case 2:
				reads = append(reads, tracker.authGeneration())
				steps = append(steps, "read")
			default:
				if len(reads) == 0 {
					continue
				}
				i := rng.Intn(len(reads))
				started := reads[i]
				reads = append(reads[:i], reads[i+1:]...)
				state := []string{"Running", "NeedsLogin"}[rng.Intn(2)]
				login := []string{"", "alice@example.com"}[rng.Intn(2)]
				st := testStatus(login, state, false)
				if rng.Intn(2) == 0 {
					st.AuthURL = urls[rng.Intn(len(urls))]
				}
				before, seq := tracker.snapshot(), tracker.authGeneration()
				known := seen[st.AuthURL]
				if st.AuthURL != "" {
					seen[st.AuthURL] = true
				}
				tracker.applyStatus(st, time.Now(), started)
				steps = append(steps, fmt.Sprintf("land %s/%q/%q fresh=%v", state, login, st.AuthURL, started == seq))
				got := tracker.snapshot()
				if started != seq && got != before {
					t.Fatalf("seed %d after %v: a stale snapshot changed %+v to %+v", seed, steps, before, got)
				}
				if started == seq && known && got.AuthURL != before.AuthURL && got.AuthURL != "" {
					t.Fatalf("seed %d after %v: a polled URL seen before replaced %q with %q", seed, steps, before.AuthURL, got.AuthURL)
				}
				if started == seq && state == "Running" && login != "" && got.AuthURL != "" {
					t.Fatalf("seed %d after %v: a fresh online snapshot left the auth URL %q", seed, steps, got.AuthURL)
				}
			}
		}
	}
}

// TestI50RedactionLeavesNoURLToken builds seeded error texts of words, separators and http or https URLs in any letter case carrying random tokens; what the helper log and an error reply to Core carry holds no token and no scheme, and the log keeps every word that is not part of a URL.
func TestI50RedactionLeavesNoURLToken(t *testing.T) {
	const letters = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
	seps := []string{" ", "\t", "\n", "\r\n", "  "}
	for seed := int64(1); seed <= 2000; seed++ {
		rng := rand.New(rand.NewSource(seed))
		var line strings.Builder
		var tokens, words []string
		for part := rng.Intn(8); part >= 0; part-- {
			if rng.Intn(2) == 0 {
				token := make([]byte, 12)
				for i := range token {
					token[i] = letters[rng.Intn(len(letters))]
				}
				scheme := []byte([]string{"https://", "http://"}[rng.Intn(2)])
				for i := range scheme {
					if rng.Intn(3) == 0 && scheme[i] >= 'a' {
						scheme[i] -= 'a' - 'A'
					}
				}
				tokens = append(tokens, string(token))
				line.WriteString(string(scheme) + "login.example.com/a/" + string(token) + []string{"", "?k=v", "\"", ","}[rng.Intn(4)])
			} else {
				word := fmt.Sprintf("w%d·é", rng.Intn(1000))
				words = append(words, word)
				line.WriteString(word)
			}
			line.WriteString(seps[rng.Intn(len(seps))])
		}
		err := errors.New(line.String())
		var logged bytes.Buffer
		log.New(redactingWriter{&logged}, "", 0).Printf("tailnet: StartLoginInteractive failed: %v", err)
		rec := httptest.NewRecorder()
		writeError(rec, 502, err)
		var reply map[string]string
		if jerr := json.Unmarshal(rec.Body.Bytes(), &reply); jerr != nil {
			t.Fatalf("seed %d: error reply %q: %v", seed, rec.Body.String(), jerr)
		}
		for _, out := range []string{logged.String(), reply["error"]} {
			lower := strings.ToLower(out)
			if strings.Contains(lower, "http://") || strings.Contains(lower, "https://") {
				t.Fatalf("seed %d: %q comes out as %q, which keeps a scheme", seed, line.String(), out)
			}
			for _, token := range tokens {
				if strings.Contains(out, token) {
					t.Fatalf("seed %d: %q comes out as %q, which keeps %q", seed, line.String(), out, token)
				}
			}
		}
		for _, word := range words {
			if !strings.Contains(logged.String(), word) {
				t.Fatalf("seed %d: %q is logged as %q, which loses %q", seed, line.String(), logged.String(), word)
			}
		}
	}
}

// TestV65LoginNeverServesTheURLKnownBeforeIt: B is pushed before /login or during its first status read, which returns the older A, later reads alternate B and A; /login must wait for the URL its own round pushes.
func TestV65LoginNeverServesTheURLKnownBeforeIt(t *testing.T) {
	const (
		a = "https://login.tailscale.com/a/older"
		b = "https://login.tailscale.com/a/known"
		c = "https://login.tailscale.com/a/fresh"
	)
	for _, pushDuringRead := range []bool{false, true} {
		t.Run(fmt.Sprintf("push during read %v", pushDuringRead), func(t *testing.T) {
			tracker, err := newNodeTracker("")
			if err != nil {
				t.Fatalf("newNodeTracker: %v", err)
			}
			var mu sync.Mutex
			reads := 0
			fc := &fakeClient{onStatus: func(context.Context) (*ipnstate.Status, error) {
				mu.Lock()
				reads++
				n := reads
				mu.Unlock()
				st := testStatus("", "NeedsLogin", false)
				st.AuthURL = a
				if n == 1 && pushDuringRead {
					tracker.noteAuthURL(b)
				}
				if n%2 == 0 {
					st.AuthURL = b
				}
				return st, nil
			}}
			fc.onLogin = func() {
				go func() {
					time.Sleep(700 * time.Millisecond)
					tracker.noteAuthURL(c)
				}()
			}
			if !pushDuringRead {
				tracker.noteAuthURL(b)
			}
			tok := "0123456789abcdef0123456789abcdef"
			h := &helper{rootCtx: context.Background(), cfg: config{HelperToken: tok, Port: defaultTailnetPort}, client: fc, tracker: tracker, now: time.Now}
			srv := httptest.NewServer(h.loopbackHandler())
			defer srv.Close()
			req, _ := http.NewRequest(http.MethodPost, srv.URL+"/login", nil)
			req.Header.Set("Authorization", "Bearer "+tok)
			res, err := http.DefaultClient.Do(req)
			if err != nil || res.StatusCode != http.StatusOK {
				t.Fatalf("POST /login: %v %v", res, err)
			}
			defer res.Body.Close()
			var lr loginReply
			if err := json.NewDecoder(res.Body).Decode(&lr); err != nil {
				t.Fatalf("decode: %v", err)
			}
			mu.Lock()
			defer mu.Unlock()
			got := "none"
			if lr.Login != nil {
				got = *lr.Login
			}
			if got != c {
				t.Fatalf("push during read %v: /login served %q (online %v) after %d status reads, want the new round's %q", pushDuringRead, got, lr.Online, reads, c)
			}
		})
	}
}
