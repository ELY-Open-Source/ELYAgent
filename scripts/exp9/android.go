//go:build android

// Android denies NETLINK_ROUTE to apps (androidbin supplies interfaces and DNS), and Go copies the environment before the app sets HOME and TMPDIR.
package main

import "C"

import (
	"os"

	_ "tailscale.com/feature/androidbin"
)

//export tailscale_exp9_setenv
func tailscale_exp9_setenv(key, value *C.char) C.int {
	if err := os.Setenv(C.GoString(key), C.GoString(value)); err != nil {
		return -1
	}
	return 0
}
