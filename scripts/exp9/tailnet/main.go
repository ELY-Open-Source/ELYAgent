package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"net"
	"os"
	"strings"

	"tailscale.com/client/local"
	"tailscale.com/tsnet"
)

func main() {
	control := flag.String("control", "", "control server URL")
	dir := flag.String("dir", "", "node state directory")
	flag.Parse()
	host, err := os.Hostname()
	if err != nil {
		log.Fatalf("hostname: %v", err)
	}
	name := "ely-" + strings.ToLower(strings.Split(host, ".")[0])
	s := &tsnet.Server{Hostname: name, Dir: *dir, ControlURL: *control, AuthKey: os.Getenv("TS_AUTHKEY"), Logf: func(string, ...any) {}, UserLogf: log.Printf}
	ctx := context.Background()
	st, err := s.Up(ctx)
	if err != nil {
		log.Fatalf("up: %v", err)
	}
	log.Printf("up %s ips=%v login=%s", name, st.TailscaleIPs, st.User[st.Self.UserID].LoginName)
	lc, err := s.LocalClient()
	if err != nil {
		log.Fatalf("local client: %v", err)
	}
	ln, err := s.Listen("tcp", ":7710")
	if err != nil {
		log.Fatalf("listen: %v", err)
	}
	for {
		c, err := ln.Accept()
		if err != nil {
			log.Fatalf("accept: %v", err)
		}
		go serve(ctx, lc, name, c)
	}
}

func serve(ctx context.Context, lc *local.Client, name string, c net.Conn) {
	defer c.Close()
	who, err := lc.WhoIs(ctx, c.RemoteAddr().String())
	if err != nil {
		log.Printf("whois %s: %v", c.RemoteAddr(), err)
		return
	}
	log.Printf("peer %s node=%s login=%s", c.RemoteAddr(), who.Node.ComputedName, who.UserProfile.LoginName)
	if _, err := fmt.Fprintf(c, "%s %s\n", name, who.UserProfile.LoginName); err != nil {
		log.Printf("write %s: %v", c.RemoteAddr(), err)
	}
}
