//go:build linux || android

package rptsnet

import (
	// Enables Tailscale's Android netmon interface fallback, CA root discovery,
	// and DNS fallback when Android 11+ SELinux blocks NETLINK_ROUTE (netlinkrib).
	_ "tailscale.com/feature/androidbin"
)
