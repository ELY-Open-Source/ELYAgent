//go:build unix

package main

//#include <errno.h>
import "C"

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"tailscale.com/ipn/ipnstate"
	"tailscale.com/types/logger"
)

type elyLoginResult struct {
	Online  bool   `json:"online"`
	AuthURL string `json:"auth_url"`
	Login   string `json:"login"`
}

func elyValidAuthURL(u string) bool {
	return strings.HasPrefix(u, "https://") || strings.HasPrefix(u, "http://")
}

func elySelfState(st *ipnstate.Status, now time.Time) (online bool, login string) {
	if st == nil || st.Self == nil || st.Self.IsTagged() {
		return false, ""
	}
	if u, ok := st.User[st.Self.UserID]; ok {
		login = strings.TrimSpace(u.LoginName)
	}
	expired := st.Self.Expired || (st.Self.KeyExpiry != nil && !st.Self.KeyExpiry.IsZero() && now.After(*st.Self.KeyExpiry))
	online = st.BackendState == "Running" && !expired && login != ""
	return online, login
}

func setErrOut(errOut **C.char, err error) C.int {
	if errOut != nil && err != nil {
		*errOut = C.CString(err.Error())
	}
	return -1
}

func elyStatusJSON(s *server) ([]byte, error) {
	lc, err := s.s.LocalClient()
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	st, err := lc.Status(ctx)
	if err != nil {
		return nil, err
	}
	return json.Marshal(st)
}

func elyDialTimeout(s *server, network, addr string, timeoutMs int, connOut *C.int) error {
	ms := timeoutMs
	if ms <= 0 {
		ms = 10000
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(ms)*time.Millisecond)
	defer cancel()
	netConn, err := s.s.Dial(ctx, network, addr)
	if err != nil {
		return err
	}
	if err := newConn(s, netConn, connOut); err != nil {
		_ = netConn.Close()
		return err
	}
	return nil
}

func elyLogin(s *server, timeoutMs int) (elyLoginResult, error) {
	ms := timeoutMs
	if ms <= 0 {
		ms = 15000
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(ms)*time.Millisecond)
	defer cancel()

	lc, err := s.s.LocalClient()
	if err != nil {
		return elyLoginResult{}, err
	}
	st, err := lc.Status(ctx)
	if err != nil {
		return elyLoginResult{}, err
	}
	if online, login := elySelfState(st, time.Now()); online {
		return elyLoginResult{Online: true, Login: login}, nil
	}
	preCallURL := strings.TrimSpace(st.AuthURL)

	watcher, err := lc.WatchIPNBus(ctx, 0)
	if err != nil {
		return elyLoginResult{}, err
	}
	defer watcher.Close()

	urlCh := make(chan string, 4)
	doneCh := make(chan struct{}, 1)
	go func() {
		for {
			n, werr := watcher.Next()
			if werr != nil {
				return
			}
			if n.BrowseToURL != nil {
				if u := strings.TrimSpace(*n.BrowseToURL); elyValidAuthURL(u) {
					select {
					case urlCh <- u:
					default:
					}
				}
			}
			if n.LoginFinished != nil || n.State != nil {
				select {
				case doneCh <- struct{}{}:
				default:
				}
			}
		}
	}()

	if err := lc.StartLoginInteractive(ctx); err != nil {
		return elyLoginResult{}, err
	}

	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case u := <-urlCh:
			_, login := elySelfState(st, time.Now())
			return elyLoginResult{Online: false, AuthURL: u, Login: login}, nil
		case <-doneCh:
		case <-ticker.C:
		case <-ctx.Done():
			return elyLoginResult{}, errors.New("timed out waiting for Tailscale login URL")
		}
		cur, serr := lc.Status(ctx)
		if serr != nil {
			if ctx.Err() != nil {
				return elyLoginResult{}, errors.New("timed out waiting for Tailscale login URL")
			}
			continue
		}
		st = cur
		if online, login := elySelfState(cur, time.Now()); online {
			return elyLoginResult{Online: true, Login: login}, nil
		}
		if u := strings.TrimSpace(cur.AuthURL); elyValidAuthURL(u) && u != preCallURL {
			_, login := elySelfState(cur, time.Now())
			return elyLoginResult{Online: false, AuthURL: u, Login: login}, nil
		}
	}
}

//export ely_tailscale_configure_logging
func ely_tailscale_configure_logging(sd C.int) C.int {
	s := getServer(sd)
	if s == nil {
		return C.EBADF
	}
	s.s.Logf = logger.Discard
	s.s.UserLogf = logger.Discard
	return 0
}

//export ely_tailscale_status_json
func ely_tailscale_status_json(sd C.int, jsonOut **C.char, errOut **C.char) C.int {
	if jsonOut == nil {
		panic("ely_tailscale_status_json passed nil jsonOut")
	}
	*jsonOut = nil
	if errOut != nil {
		*errOut = nil
	}
	s := getServer(sd)
	if s == nil {
		return C.EBADF
	}
	b, err := elyStatusJSON(s)
	if err != nil {
		return setErrOut(errOut, err)
	}
	*jsonOut = C.CString(string(b))
	return 0
}

//export ely_tailscale_dial_timeout
func ely_tailscale_dial_timeout(sd C.int, network, addr *C.char, timeoutMs C.int, connOut *C.int, errOut **C.char) C.int {
	if errOut != nil {
		*errOut = nil
	}
	s := getServer(sd)
	if s == nil {
		return C.EBADF
	}
	if err := elyDialTimeout(s, C.GoString(network), C.GoString(addr), int(timeoutMs), connOut); err != nil {
		return setErrOut(errOut, err)
	}
	return 0
}

//export ely_tailscale_login
func ely_tailscale_login(sd C.int, timeoutMs C.int, jsonOut **C.char, errOut **C.char) C.int {
	if jsonOut == nil {
		panic("ely_tailscale_login passed nil jsonOut")
	}
	*jsonOut = nil
	if errOut != nil {
		*errOut = nil
	}
	s := getServer(sd)
	if s == nil {
		return C.EBADF
	}
	res, err := elyLogin(s, int(timeoutMs))
	if err != nil {
		return setErrOut(errOut, err)
	}
	b, err := json.Marshal(res)
	if err != nil {
		return setErrOut(errOut, err)
	}
	*jsonOut = C.CString(string(b))
	return 0
}
