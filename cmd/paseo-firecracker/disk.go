package main

import (
	"compress/gzip"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"time"
)

const maxDiskSize = 8 << 30

func waitForDisk(ctx context.Context, name string) error {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()
	disk := filepath.Join(state, "images", name+".ext4")
	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	for {
		if _, err := os.Lstat(disk); !errors.Is(err, os.ErrNotExist) {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
		}
	}
}

// receiveDisk accepts a size-bounded gzip stream and publishes the completed
// image atomically. Creating a hard link also prevents replacement on retry.
func receiveDisk(dir, name string, size int64, src io.Reader) error {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	input, err := gzip.NewReader(src)
	if err != nil {
		return err
	}
	defer input.Close()
	file, err := os.OpenFile(filepath.Join(dir, name+".pending"), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	defer file.Close()
	if _, err := io.CopyN(file, input, size); err != nil {
		return err
	}
	var extra [1]byte
	if n, err := io.ReadFull(input, extra[:]); n != 0 || err != io.EOF {
		return errors.New("Firecracker disk size or checksum mismatch")
	}
	if err := file.Close(); err != nil {
		return err
	}
	return os.Link(file.Name(), filepath.Join(dir, name+".ext4"))
}
