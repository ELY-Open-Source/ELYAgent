package main

import (
	"math/rand"
	"net/netip"
	"slices"
	"testing"
	"time"

	"tailscale.com/ipn/ipnstate"
	"tailscale.com/types/key"
	"tailscale.com/types/views"
)

// TestI50AnOnlineNodeOfANameIsTheOneReached (B688): where several nodes share a name, an online node of this login is the one reached and the machine list names each name once, with this login, online only while one of its nodes is (B751); a node of another login, tagged, shared in, expired or without an address is not reached.
func TestI50AnOnlineNodeOfANameIsTheOneReached(t *testing.T) {
	now := time.Now()
	past := now.Add(-time.Minute)
	var twins, offline, barred int
	for seed := int64(1); seed <= 3000; seed++ {
		rng := rand.New(rand.NewSource(seed))
		st := testStatus("alice@example.com", "Running", false)
		st.Peer = map[key.NodePublic]*ipnstate.PeerStatus{}
		usable := map[string][]*ipnstate.PeerStatus{}
		names := []string{"ely-a", "ely-b", "ely-c"}
		for i := range rng.Intn(7) {
			name := names[rng.Intn(3)]
			peer := &ipnstate.PeerStatus{HostName: name, UserID: st.Self.UserID, Online: rng.Intn(2) == 0, TailscaleIPs: []netip.Addr{netip.AddrFrom4([4]byte{100, 64, 1, byte(i)})}}
			ok := false
			switch rng.Intn(10) {
			case 0:
				peer.UserID = 20
			case 1:
				tags := views.SliceOf([]string{"tag:server"})
				peer.Tags = &tags
			case 2:
				peer.ShareeNode = true
			case 3:
				peer.Expired = true
			case 4:
				peer.KeyExpiry = &past
			case 5:
				peer.TailscaleIPs = nil
			default:
				ok = true
			}
			if ok {
				usable[name] = append(usable[name], peer)
			} else {
				barred++
			}
			st.Peer[makeKey(0)] = peer
		}
		var want []machine
		for _, name := range names {
			nodes := usable[name]
			isUp := func(p *ipnstate.PeerStatus) bool { return p.Online }
			anyUp := slices.ContainsFunc(nodes, isUp)
			if len(nodes) > 0 {
				want = append(want, machine{ID: name, Name: name[len("ely-"):], Online: anyUp, Login: "alice@example.com"})
			}
			// The nodes come in another order each time.
			for range 4 {
				peer, exists, online := lookupPeer(st, name, now)
				if exists != (len(nodes) > 0) || online != anyUp || (exists && (!slices.Contains(nodes, peer) || peer.Online != anyUp)) {
					t.Fatalf("seed %d: %s with %d nodes, one online %v, gave %+v, %v, %v", seed, name, len(nodes), anyUp, peer, exists, online)
				}
				if online && slices.ContainsFunc(nodes, func(p *ipnstate.PeerStatus) bool { return !p.Online }) {
					twins++
				}
				if exists && !online {
					offline++
				}
			}
		}
		list, err := filterPeers(st, now)
		if err != nil {
			t.Fatal(err)
		}
		if !slices.Equal(list, want) {
			t.Fatalf("seed %d: listed %v, want %v", seed, list, want)
		}
	}
	t.Logf("online beside an offline twin %d, offline only %d, barred nodes %d", twins, offline, barred)
	if twins == 0 || offline == 0 || barred == 0 {
		t.Fatal("a situation was never met")
	}
}
