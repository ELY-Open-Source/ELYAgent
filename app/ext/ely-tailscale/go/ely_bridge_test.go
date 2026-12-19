//go:build unix

package main

import (
	"context"
	"errors"
	"net"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"testing"
	"time"
	"unsafe"

	"tailscale.com/net/netns"
	"tailscale.com/tsnet"
	"tailscale.com/tstest/integration"
	"tailscale.com/tstest/integration/testcontrol"
	"tailscale.com/types/logger"
)

// TestConcurrentDialAndStatusRaceFree runs status reads alongside dials that reach a real peer on an in-process control server, so each dial goes through newConn and hands out a socket that reads the peer's byte.
func TestConcurrentDialAndStatusRaceFree(t *testing.T) {
	netns.SetEnabled(false)
	t.Cleanup(func() { netns.SetEnabled(true) })
	dir, err := os.MkdirTemp(".", "ely-bridge-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.RemoveAll(dir); err != nil {
			t.Errorf("remove %s: %v", dir, err)
		}
	})
	control := &testcontrol.Server{DERPMap: integration.RunDERPAndSTUN(t, logger.Discard, "127.0.0.1")}
	control.HTTPTestServer = httptest.NewUnstartedServer(control)
	control.HTTPTestServer.Start()
	t.Cleanup(control.HTTPTestServer.Close)
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	node := func(name string) *tsnet.Server {
		n := &tsnet.Server{Dir: filepath.Join(dir, name), Hostname: name, ControlURL: control.HTTPTestServer.URL, Ephemeral: true, Logf: logger.Discard, UserLogf: logger.Discard}
		if _, err := n.Up(ctx); err != nil {
			t.Fatalf("%s up: %v", name, err)
		}
		t.Cleanup(func() {
			if err := n.Close(); err != nil {
				t.Errorf("%s close: %v", name, err)
			}
		})
		return n
	}
	peer := node("ely-peer")
	ln, err := peer.Listen("tcp", ":7710")
	if err != nil {
		t.Fatal(err)
	}
	served := make(chan error, 8)
	go func() {
		for i := 0; i < 8; i++ {
			c, err := ln.Accept()
			if err != nil {
				served <- err
				return
			}
			_, werr := c.Write([]byte("e"))
			served <- errors.Join(werr, c.Close())
		}
	}()
	ip4, _ := peer.TailscaleIPs()
	addr := net.JoinHostPort(ip4.String(), "7710")
	s := &server{s: node("phone"), started: true}

	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(2)
		go func() {
			defer wg.Done()
			if _, err := elyStatusJSON(s); err != nil {
				t.Errorf("elyStatusJSON: %v", err)
			}
		}()
		go func() {
			defer wg.Done()
			fd := int32(-1)
			if err := elyDialTimeout(s, "tcp", addr, 20000, (*_Ctype_int)(unsafe.Pointer(&fd))); err != nil {
				t.Errorf("dial %s: %v", addr, err)
				return
			}
			if fd < 0 {
				t.Errorf("dial %s succeeded without handing out an fd", addr)
				return
			}
			if err := syscall.SetsockoptTimeval(int(fd), syscall.SOL_SOCKET, syscall.SO_RCVTIMEO, &syscall.Timeval{Sec: 10}); err != nil {
				t.Errorf("fd %d is not a socket: %v", fd, err)
				return
			}
			buf := make([]byte, 1)
			n, rerr := syscall.Read(int(fd), buf)
			if rerr != nil || n != 1 || buf[0] != 'e' {
				t.Errorf("read from fd %d: %d %q %v", fd, n, buf, rerr)
			}
			if err := syscall.Close(int(fd)); err != nil {
				t.Errorf("close fd %d: %v", fd, err)
			}
		}()
	}
	wg.Wait()
	for i := 0; i < 8; i++ {
		select {
		case err := <-served:
			if err != nil {
				t.Errorf("peer conn %d: %v", i, err)
			}
		case <-time.After(10 * time.Second):
			t.Fatalf("peer served %d of 8 dials", i)
		}
	}
}
