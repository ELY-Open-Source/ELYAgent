package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/coder/websocket"
	"tailscale.com/ipn/ipnstate"
)

type helper struct {
	rootCtx    context.Context
	cfg        config
	client     tailnetClient
	dial       dialFn
	tracker    *nodeTracker
	now        func() time.Time
	coreWSBase string
}

func (h *helper) loopbackHandler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /status", h.handleStatus)
	mux.HandleFunc("POST /login", h.handleLogin)
	mux.HandleFunc("GET /api/machines", h.handleMachines)
	mux.HandleFunc("GET /api/m/{id}", h.handleOutboundTunnel)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !authorized(r, h.cfg.HelperToken) {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		mux.ServeHTTP(w, r)
	})
}

func (h *helper) tailnetHandler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/m/local", h.handleIncomingTailnet)
	return mux
}

// writeError sends err to Core with its URLs redacted, as Core may show or log it.
func writeError(w http.ResponseWriter, code int, err error) {
	writeJSON(w, code, map[string]string{"error": redactURLs(err.Error())})
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	if err := json.NewEncoder(w).Encode(v); err != nil {
		log.Printf("tailnet: write JSON response: %v", err)
	}
}

func (h *helper) refreshStatus(ctx context.Context) (*ipnstate.Status, statusReply, error) {
	return refreshStatus(ctx, h.client, h.tracker, h.now)
}

func (h *helper) handleStatus(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), statusTimeout)
	defer cancel()
	_, snap, err := h.refreshStatus(ctx)
	if err != nil {
		log.Printf("tailnet: status failed: %v", err)
		writeError(w, http.StatusBadGateway, err)
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (h *helper) handleLogin(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), loginWaitTimeout)
	defer cancel()

	st, snap, err := h.refreshStatus(ctx)
	if err != nil {
		log.Printf("tailnet: pre-login status failed: %v", err)
		writeError(w, http.StatusBadGateway, err)
		return
	}
	if snap.Online {
		writeJSON(w, http.StatusOK, loginReply{Login: nil, User: snap.Login, Online: true})
		return
	}
	prevURL := strings.TrimSpace(st.AuthURL)
	if prevURL == "" {
		prevURL = snap.AuthURL
	}
	h.tracker.beginInteractiveLogin(prevURL)
	if err := h.client.StartLoginInteractive(ctx); err != nil {
		log.Printf("tailnet: StartLoginInteractive failed: %v", err)
		writeError(w, http.StatusBadGateway, err)
		return
	}

	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	for {
		snap = h.tracker.snapshot()
		if snap.Online {
			writeJSON(w, http.StatusOK, loginReply{Login: nil, User: snap.Login, Online: true})
			return
		}
		if validAuthURL(snap.AuthURL) {
			u := snap.AuthURL
			writeJSON(w, http.StatusOK, loginReply{Login: &u, User: snap.Login, Online: false})
			return
		}
		waitCh := h.tracker.waitSignal()
		select {
		case <-ctx.Done():
			writeJSON(w, http.StatusGatewayTimeout, map[string]string{"error": "timed out waiting for Tailscale login URL"})
			return
		case <-waitCh:
		case <-ticker.C:
			sctx, scancel := context.WithTimeout(ctx, statusTimeout)
			_, _, serr := h.refreshStatus(sctx)
			scancel()
			if serr != nil && ctx.Err() == nil {
				log.Printf("tailnet: login poll status failed: %v", serr)
			}
		}
	}
}

func validAuthURL(u string) bool {
	return strings.HasPrefix(u, "https://") || strings.HasPrefix(u, "http://")
}

func (h *helper) handleMachines(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), statusTimeout)
	defer cancel()
	st, snap, err := h.refreshStatus(ctx)
	if err != nil {
		log.Printf("tailnet: machines status failed: %v", err)
		http.Error(w, "status failed", http.StatusBadGateway)
		return
	}
	if snap.Expired {
		http.Error(w, "login expired", http.StatusUnauthorized)
		return
	}
	_, list, err := filterPeers(st, h.now())
	if err != nil {
		log.Printf("tailnet: machines filter failed: %v", err)
		http.Error(w, err.Error(), http.StatusServiceUnavailable)
		return
	}
	if list == nil {
		list = []machine{}
	}
	writeJSON(w, http.StatusOK, list)
}

func (h *helper) handleOutboundTunnel(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !validMachineID(id) {
		http.Error(w, "invalid machine id", http.StatusBadRequest)
		return
	}
	sctx, scancel := context.WithTimeout(r.Context(), statusTimeout)
	st, snap, err := h.refreshStatus(sctx)
	scancel()
	if err != nil {
		log.Printf("tailnet: outbound tunnel status failed for %s: %v", id, err)
		http.Error(w, "status failed", http.StatusBadGateway)
		return
	}
	if snap.Expired {
		http.Error(w, "login expired", http.StatusUnauthorized)
		return
	}
	if !snap.Online {
		http.Error(w, "tailscale offline", http.StatusServiceUnavailable)
		return
	}
	peer, exists, online := lookupPeer(st, id, h.now())
	if !exists {
		http.Error(w, "machine not found", http.StatusNotFound)
		return
	}
	if !online {
		http.Error(w, "machine offline", http.StatusServiceUnavailable)
		return
	}
	target := net.JoinHostPort(peer.TailscaleIPs[0].String(), strconv.Itoa(h.cfg.Port))
	url := fmt.Sprintf("ws://%s/api/m/local", target)
	httpClient := &http.Client{
		Transport: &http.Transport{
			DialContext:       h.dial,
			DisableKeepAlives: true,
		},
	}
	dctx, dcancel := context.WithTimeout(r.Context(), dialTimeout)
	upstream, resp, err := websocket.Dial(dctx, url, &websocket.DialOptions{HTTPClient: httpClient})
	dcancel()
	if err != nil {
		code := http.StatusServiceUnavailable
		if resp != nil && (resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden) {
			code = http.StatusUnauthorized
		}
		log.Printf("tailnet: dial peer %s (%s) failed: %v", id, target, err)
		http.Error(w, "peer dial failed", code)
		return
	}
	upstream.SetReadLimit(maxWSBytes)

	client, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		_ = upstream.Close(websocket.StatusInternalError, "accept failed")
		return
	}
	client.SetReadLimit(maxWSBytes)
	relayWS(h.rootCtx, client, upstream)
}

func lookupPeer(st *ipnstate.Status, id string, now time.Time) (peer *ipnstate.PeerStatus, exists bool, online bool) {
	if st == nil || st.Self == nil || st.BackendState != "Running" || detectExpired(st, false, now) {
		return nil, false, false
	}
	selfLogin := selfLoginName(st)
	selfID := peerNodeID(st.Self)
	if selfLogin == "" || !strings.HasPrefix(id, "ely-") || id == selfID {
		return nil, false, false
	}
	for _, p := range st.Peer {
		if p == nil || p.ShareeNode || p.IsTagged() || p.Expired || len(p.TailscaleIPs) == 0 {
			continue
		}
		if p.KeyExpiry != nil && !p.KeyExpiry.IsZero() && now.After(*p.KeyExpiry) {
			continue
		}
		u, ok := st.User[p.UserID]
		if !ok || strings.TrimSpace(u.LoginName) != selfLogin {
			continue
		}
		if peerNodeID(p) == id {
			return p, true, p.Online
		}
	}
	return nil, false, false
}

type incomingPeer struct {
	peerLogin string
	selfLogin string
	peerName  string
}

func (h *helper) checkIncomingPeer(ctx context.Context, remoteAddr string, expectedPeerLogin string) (incomingPeer, int, error) {
	who, err := h.client.WhoIs(ctx, remoteAddr)
	if err != nil || who == nil || who.Node == nil || who.UserProfile == nil {
		return incomingPeer{}, http.StatusForbidden, fmt.Errorf("WhoIs rejected %s: %v", remoteAddr, err)
	}
	name := strings.TrimSpace(who.Node.ComputedName)
	if who.Node.IsTagged() || who.Node.Expired || (!who.Node.KeyExpiry.IsZero() && h.now().After(who.Node.KeyExpiry)) {
		return incomingPeer{}, http.StatusForbidden, fmt.Errorf("tagged or expired peer %s", name)
	}
	peerLogin := strings.TrimSpace(who.UserProfile.LoginName)
	if peerLogin == "" || strings.ContainsAny(peerLogin, "\r\n\x00") {
		return incomingPeer{}, http.StatusForbidden, fmt.Errorf("invalid login for peer %s", name)
	}
	if expectedPeerLogin != "" && peerLogin != expectedPeerLogin {
		return incomingPeer{}, http.StatusForbidden, fmt.Errorf("peer %s login changed (%s -> %s)", name, expectedPeerLogin, peerLogin)
	}
	_, snap, serr := h.refreshStatus(ctx)
	if serr != nil {
		return incomingPeer{}, http.StatusServiceUnavailable, fmt.Errorf("local status unavailable for peer %s: %v", name, serr)
	}
	if !snap.Online || snap.Login == "" {
		return incomingPeer{}, http.StatusForbidden, fmt.Errorf("local node %s (expired=%v) for peer %s", snap.State, snap.Expired, name)
	}
	if peerLogin != snap.Login {
		return incomingPeer{}, http.StatusForbidden, fmt.Errorf("peer %s login mismatch (peer=%s self=%s)", name, peerLogin, snap.Login)
	}
	return incomingPeer{peerLogin: peerLogin, selfLogin: snap.Login, peerName: name}, http.StatusOK, nil
}

func (h *helper) handleIncomingTailnet(w http.ResponseWriter, r *http.Request) {
	if h.coreWSBase == "" {
		http.Error(w, "core unavailable", http.StatusServiceUnavailable)
		return
	}
	wctx, wcancel := context.WithTimeout(r.Context(), incomingCheckTimeout)
	peer, status, err := h.checkIncomingPeer(wctx, r.RemoteAddr, "")
	wcancel()
	if err != nil {
		log.Printf("tailnet: rejected incoming peer: %v", err)
		http.Error(w, strings.ToLower(http.StatusText(status)), status)
		return
	}

	// Forward peer and fresh local login to Core's loopback /api/tailnet; Core also enforces same-login access control.
	headers := http.Header{}
	headers.Set("Authorization", "Bearer "+h.cfg.HelperToken)
	headers.Set("X-Ely-Tailnet-Login", peer.peerLogin)
	headers.Set("X-Ely-Tailnet-Self-Login", peer.selfLogin)
	if peer.peerName != "" {
		headers.Set("X-Ely-Tailnet-Peer", peer.peerName)
	}
	dctx, dcancel := context.WithTimeout(r.Context(), dialTimeout)
	coreConn, resp, err := websocket.Dial(dctx, h.coreWSBase, &websocket.DialOptions{HTTPHeader: headers})
	dcancel()
	if err != nil {
		code := http.StatusBadGateway
		if resp != nil && (resp.StatusCode == http.StatusForbidden || resp.StatusCode == http.StatusUnauthorized) {
			code = http.StatusForbidden
		}
		log.Printf("tailnet: core rejected incoming peer %s (login=%s, status=%d): %v", peer.peerName, peer.peerLogin, code, err)
		http.Error(w, "forbidden", code)
		return
	}
	coreConn.SetReadLimit(maxWSBytes)

	peerConn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		_ = coreConn.CloseNow()
		return
	}
	peerConn.SetReadLimit(maxWSBytes)

	relayCtx, relayCancel := context.WithCancel(h.rootCtx)
	defer relayCancel()
	recheckDone := make(chan struct{})
	go func() {
		defer close(recheckDone)
		ticker := time.NewTicker(incomingCheckInterval)
		defer ticker.Stop()
		for {
			select {
			case <-relayCtx.Done():
				return
			case <-ticker.C:
				cctx, ccancel := context.WithTimeout(relayCtx, incomingCheckTimeout)
				_, _, cerr := h.checkIncomingPeer(cctx, r.RemoteAddr, peer.peerLogin)
				ccancel()
				if cerr != nil {
					if relayCtx.Err() == nil {
						log.Printf("tailnet: closing incoming peer %s (%s): %v", peer.peerName, peer.peerLogin, cerr)
					}
					relayCancel()
					return
				}
			}
		}
	}()
	relayWS(relayCtx, peerConn, coreConn)
	relayCancel()
	<-recheckDone
}

func relayWS(parent context.Context, a, b *websocket.Conn) {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	done := make(chan error, 2)
	pipe := func(dst, src *websocket.Conn) {
		for {
			typ, data, err := src.Read(ctx)
			if err != nil {
				done <- err
				return
			}
			if err := dst.Write(ctx, typ, data); err != nil {
				done <- err
				return
			}
		}
	}
	go pipe(b, a)
	go pipe(a, b)
	var err error
	forced := false
	select {
	case err = <-done:
		forced = parent.Err() != nil
	case <-parent.Done():
		forced = true
		_ = a.CloseNow()
		_ = b.CloseNow()
		err = <-done
	}
	cancel()
	if forced {
		_ = a.CloseNow()
		_ = b.CloseNow()
	} else {
		code := websocket.StatusNormalClosure
		var closeErr websocket.CloseError
		if errors.As(err, &closeErr) && closeErr.Code != 0 && closeErr.Code != websocket.StatusNoStatusRcvd {
			code = closeErr.Code
		}
		_ = a.Close(code, "")
		_ = b.Close(code, "")
	}
	<-done
}
