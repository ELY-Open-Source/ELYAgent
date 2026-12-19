package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math/rand"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// TestI50StaleStatusNeverChangesTheAuthURL runs seeded interleavings of login starts, noted auth URLs, status reads begun and status snapshots landing; a snapshot read before the latest auth change leaves everything /status and /login serve as it was, a noted URL is the one served, and a fresh online snapshot clears it.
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
		for step := 0; step < 30; step++ {
			switch rng.Intn(4) {
			case 0:
				tracker.beginInteractiveLogin(tracker.snapshot().AuthURL)
				steps = append(steps, "begin")
			case 1:
				u := urls[rng.Intn(len(urls))]
				tracker.noteAuthURL(u)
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
				tracker.applyStatus(st, time.Now(), started)
				steps = append(steps, fmt.Sprintf("land %s/%q/%q fresh=%v", state, login, st.AuthURL, started == seq))
				got := tracker.snapshot()
				if started != seq && got != before {
					t.Fatalf("seed %d after %v: a stale snapshot changed %+v to %+v", seed, steps, before, got)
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
