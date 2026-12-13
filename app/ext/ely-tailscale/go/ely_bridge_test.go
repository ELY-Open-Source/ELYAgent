//go:build unix

package main

import (
	"sync"
	"testing"

	"tailscale.com/tsnet"
	"tailscale.com/types/logger"
)

func TestConcurrentDialAndStatusRaceFree(t *testing.T) {
	s := &server{
		s: &tsnet.Server{
			Dir:        t.TempDir(),
			Hostname:   "phone-race-test",
			ControlURL: "http://127.0.0.1:1",
			Logf:       logger.Discard,
			UserLogf:   logger.Discard,
		},
	}
	if err := s.s.Start(); err != nil {
		t.Fatalf("start tsnet server: %v", err)
	}
	s.started = true
	defer s.s.Close()

	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(2)
		go func() {
			defer wg.Done()
			if _, err := elyStatusJSON(s); err != nil {
				t.Errorf("elyStatusJSON failed: %v", err)
			}
		}()
		go func() {
			defer wg.Done()
			_ = elyDialTimeout(s, "tcp", "100.64.0.1:7710", 50, nil)
		}()
	}
	wg.Wait()
}
