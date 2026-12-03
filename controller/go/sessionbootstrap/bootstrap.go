// Package sessionbootstrap prepares the retained claim layout before the
// controller starts. It must run with the session claim mounted at /claim.
package sessionbootstrap

import (
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

const ControllerUID = 10001

// Prepare migrates a drained legacy claim and validates the data directory.
func Prepare(root string, uid, gid int) error {
	for _, name := range []string{"slots", "bindings"} {
		path := filepath.Join(root, name)
		info, err := os.Stat(path)
		switch {
		case os.IsNotExist(err):
			continue
		case err != nil:
			return fmt.Errorf("inspect legacy %s directory: %w", name, err)
		case !info.IsDir():
			continue
		}
		entries, err := os.ReadDir(path)
		if err != nil {
			return fmt.Errorf("cannot read the claim root's %s directory: %w", name, err)
		}
		if len(entries) != 0 {
			return fmt.Errorf("legacy %s directory is still in use; drain the backend before migrating sessions", name)
		}
	}
	data := filepath.Join(root, "data")
	info, err := os.Lstat(data)
	if os.IsNotExist(err) {
		if err := os.Mkdir(data, 0700); err != nil {
			return fmt.Errorf("UID %d cannot create data directory; prepare it with GID %d and mode 2700: %w", uid, gid, err)
		}
		info, err = os.Lstat(data)
	}
	if err != nil {
		return err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || !info.IsDir() || int(stat.Uid) != uid {
		return fmt.Errorf("data must be a directory owned by UID %d", uid)
	}
	if err := os.Chown(data, -1, gid); err != nil {
		return fmt.Errorf("set data group to GID %d: %w", gid, err)
	}
	if err := os.Chmod(data, os.ModeSetgid|0700); err != nil {
		return fmt.Errorf("set data mode to 2700: %w", err)
	}
	info, err = os.Lstat(data)
	if err != nil {
		return err
	}
	stat, ok = info.Sys().(*syscall.Stat_t)
	if !ok || !info.IsDir() || int(stat.Uid) != uid || int(stat.Gid) != gid || info.Mode()&os.ModePerm != 0700 || info.Mode()&os.ModeSetgid == 0 {
		return fmt.Errorf("data must be UID %d, GID %d, mode 2700", uid, gid)
	}
	for _, name := range []string{"workspaces", "slots", "bindings"} {
		from, to := filepath.Join(root, name), filepath.Join(data, name)
		if _, err := os.Lstat(from); os.IsNotExist(err) {
			continue
		} else if err != nil {
			return err
		}
		if _, err := os.Lstat(to); err == nil {
			return fmt.Errorf("both %s and data/%s exist; merge them by hand", name, name)
		} else if !os.IsNotExist(err) {
			return err
		}
		if err := os.Rename(from, to); err != nil {
			return fmt.Errorf("move legacy %s: %w", name, err)
		}
	}
	return nil
}
