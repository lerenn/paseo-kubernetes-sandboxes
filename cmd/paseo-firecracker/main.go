package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"strconv"
	"sync"
	"syscall"
	"time"
)

const state = "/run/paseo-firecracker"

var guestName = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$`)

type guest struct {
	process *os.Process
	tap     string
}

type supervisor struct {
	mu     sync.Mutex
	guests map[string]guest
}

func main() {
	if err := run(os.Args[1:]); err != nil {
		log.Fatal(err)
	}
}

func run(args []string) error {
	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer cancel()
	if len(args) == 2 && args[0] == "await-guest" && guestName.MatchString(args[1]) {
		if err := waitForDisk(ctx, args[1]); err != nil {
			return err
		}
		return runGuest(ctx, args[1])
	}
	if len(args) == 3 && args[0] == "receive-disk" && guestName.MatchString(args[1]) {
		size, err := strconv.ParseInt(args[2], 10, 64)
		if err != nil || size <= 0 || size > maxDiskSize {
			return errors.New("invalid Firecracker disk size")
		}
		return receiveDisk(filepath.Join(state, "images"), args[1], size, os.Stdin)
	}
	if len(args) == 1 && args[0] == "connect-ssh" {
		return connectSSH(ctx)
	}
	if len(args) != 0 {
		return errors.New("usage: paseo-firecracker [await-guest NAME | receive-disk NAME SIZE | connect-ssh]")
	}

	// Keep the socket in a directory owned by the sidecar. The runner group
	// can connect without being able to replace the socket.
	control := filepath.Join(state, "control")
	if err := os.Mkdir(control, 0750); err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}
	info, err := os.Lstat(control)
	if err != nil || !info.IsDir() || info.Sys().(*syscall.Stat_t).Uid != uint32(os.Getuid()) || info.Mode().Perm() != 0750 {
		return errors.New("Firecracker control directory must be owned by the supervisor with mode 0750")
	}
	socket := filepath.Join(control, "supervisor.sock")
	if err := os.Remove(socket); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	listener, err := net.Listen("unix", socket)
	if err != nil {
		return err
	}
	defer listener.Close()
	if err := os.Chmod(socket, 0660); err != nil {
		return err
	}

	s := supervisor{guests: make(map[string]guest)}
	mux := http.NewServeMux()
	mux.HandleFunc("PUT /guests/{name}", s.start)
	mux.HandleFunc("GET /guests/{name}", s.status)
	mux.HandleFunc("DELETE /guests/{name}", s.stop)
	server := http.Server{Handler: mux, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 5 * time.Second, WriteTimeout: 10 * time.Second}
	go func() {
		<-ctx.Done()
		shutdown, done := context.WithTimeout(context.Background(), 3*time.Second)
		defer done()
		if err := server.Shutdown(shutdown); err != nil {
			log.Print(err)
		}
	}()
	err = server.Serve(listener)
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, vm := range s.guests {
		_ = vm.process.Kill()
		_ = ip("tuntap", "del", "dev", vm.tap, "mode", "tap")
	}
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

func ip(args ...string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if output, err := exec.CommandContext(ctx, "/usr/sbin/ip", args...).CombinedOutput(); err != nil {
		return fmt.Errorf("ip %v: %w: %s", args, err, output)
	}
	return nil
}

func (s *supervisor) start(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	if !guestName.MatchString(name) {
		http.Error(w, "invalid guest name", http.StatusBadRequest)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.guests[name]; ok {
		http.Error(w, "guest already running", http.StatusConflict)
		return
	}
	slot, err := strconv.Atoi(r.URL.Query().Get("slot"))
	if err != nil || slot < 1 || slot > 4 {
		http.Error(w, "slot must be between 1 and 4", http.StatusBadRequest)
		return
	}
	tap := fmt.Sprintf("pfc%d", slot)
	for _, vm := range s.guests {
		if vm.tap == tap {
			http.Error(w, "guest slot already running", http.StatusConflict)
			return
		}
	}
	host := fmt.Sprintf("198.18.0.%d", 4*(slot-1)+1)
	address := fmt.Sprintf("198.18.0.%d", 4*(slot-1)+2)
	if err := s.launch(name, tap, host); err != nil {
		log.Printf("start %s: %v", name, err)
		http.Error(w, "guest start failed", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]string{"address": address, "host": host})
}

func (s *supervisor) launch(name, tap, host string) error {
	cmd, config, err := startGuest(name, tap, host)
	if err != nil {
		return err
	}
	s.guests[name] = guest{cmd.Process, tap}
	go func() {
		if err := cmd.Wait(); err != nil {
			log.Printf("guest %s: %v", name, err)
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		cleanupGuest(tap, config)
		delete(s.guests, name)
	}()
	return nil
}

// runGuest keeps the container alive for exactly one VM. Each Kubernetes Job
// pod has its own network namespace, so its guest can use the first subnet.
func runGuest(ctx context.Context, name string) error {
	for ctx.Err() == nil {
		if err := runGuestBoot(ctx, name); err != nil {
			return err
		}
		// On x86 the guest reset exits Firecracker successfully. Restart
		// in the same worker to retain the staged disk and device allocation.
		timer := time.NewTimer(time.Second)
		select {
		case <-ctx.Done():
		case <-timer.C:
		}
		timer.Stop()
	}
	return nil
}

func runGuestBoot(ctx context.Context, name string) error {
	const tap = "pfc1"
	cmd, config, err := startGuest(name, tap, "198.18.0.1")
	if err != nil {
		return err
	}
	defer cleanupGuest(tap, config)

	exited := make(chan error, 1)
	go func() { exited <- cmd.Wait() }()
	select {
	case err := <-exited:
		return err
	case <-ctx.Done():
		if err := cmd.Process.Kill(); err != nil && !errors.Is(err, os.ErrProcessDone) {
			return err
		}
		<-exited
		return nil
	}
}

func cleanupGuest(tap, config string) {
	if err := os.Remove(config); err != nil {
		log.Print(err)
	}
	if err := ip("tuntap", "del", "dev", tap, "mode", "tap"); err != nil {
		log.Print(err)
	}
}

func startGuest(name, tap, host string) (*exec.Cmd, string, error) {
	// Accept a rootfs image only. Keep the kernel, process arguments, TAP
	// configuration and Firecracker API mode under supervisor control.
	disk, err := os.OpenRoot(filepath.Join(state, "images"))
	if err != nil {
		return nil, "", err
	}
	defer disk.Close()
	file, err := disk.OpenFile(name+".ext4", os.O_RDWR|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, "", err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return nil, "", err
	}
	if !info.Mode().IsRegular() {
		return nil, "", errors.New("guest rootfs must be a regular file")
	}
	if err := ip("tuntap", "add", "dev", tap, "mode", "tap"); err != nil {
		return nil, "", err
	}
	success := false
	defer func() {
		if !success {
			_ = ip("tuntap", "del", "dev", tap, "mode", "tap")
		}
	}()
	if err := ip("addr", "add", host+"/30", "dev", tap); err != nil {
		return nil, "", err
	}
	if err := ip("link", "set", "dev", tap, "up"); err != nil {
		return nil, "", err
	}
	config, err := os.CreateTemp("", "firecracker-*.json")
	if err != nil {
		return nil, "", err
	}
	defer config.Close()
	defer func() {
		if !success {
			_ = os.Remove(config.Name())
		}
	}()
	err = json.NewEncoder(config).Encode(map[string]any{
		"boot-source":        map[string]any{"kernel_image_path": "/opt/firecracker/vmlinux", "boot_args": "console=ttyS0 reboot=k panic=1 psi=1"},
		"drives":             []any{map[string]any{"drive_id": "rootfs", "path_on_host": "/proc/self/fd/3", "is_root_device": true, "is_read_only": false, "cache_type": "Writeback"}},
		"machine-config":     map[string]any{"vcpu_count": 2, "mem_size_mib": 768},
		"network-interfaces": []any{map[string]any{"iface_id": "eth0", "guest_mac": "06:00:00:00:00:01", "host_dev_name": tap}},
	})
	if err != nil {
		return nil, "", err
	}
	cmd := exec.Command("/usr/local/bin/firecracker", "--enable-pci", "--no-api", "--config-file", config.Name())
	cmd.ExtraFiles = []*os.File{file}
	cmd.Stdout = log.Writer()
	cmd.Stderr = log.Writer()
	if err := cmd.Start(); err != nil {
		return nil, "", err
	}
	success = true
	return cmd, config.Name(), nil
}

func (s *supervisor) status(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.guests[r.PathValue("name")]; !ok {
		http.NotFound(w, r)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *supervisor) stop(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if vm, ok := s.guests[r.PathValue("name")]; ok {
		if err := vm.process.Kill(); err != nil && !errors.Is(err, os.ErrProcessDone) {
			log.Print(err)
			http.Error(w, "guest stop failed", http.StatusInternalServerError)
			return
		}
		w.WriteHeader(http.StatusAccepted)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
