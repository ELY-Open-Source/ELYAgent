//go:build android

package main

import "C"

import (
	"os"

	_ "tailscale.com/feature/androidbin"
)

//export ely_tailscale_setenv
func ely_tailscale_setenv(key, value *C.char) C.int {
	if err := os.Setenv(C.GoString(key), C.GoString(value)); err != nil {
		return -1
	}
	return 0
}
