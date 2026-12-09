package main

import (
	"bytes"
	"compress/gzip"
	"os"
	"path/filepath"
	"testing"
)

func TestReceiveDiskPublishesOnlyCompleteImage(t *testing.T) {
	dir := t.TempDir()
	disk := filepath.Join(dir, "test.ext4")
	compressed := func(content string) *bytes.Buffer {
		t.Helper()
		var data bytes.Buffer
		writer := gzip.NewWriter(&data)
		if _, err := writer.Write([]byte(content)); err != nil {
			t.Fatal(err)
		}
		if err := writer.Close(); err != nil {
			t.Fatal(err)
		}
		return &data
	}
	for _, size := range []int64{2, 4} {
		if err := receiveDisk(dir, "test", size, compressed("abc")); err == nil {
			t.Fatalf("accepted image with declared size %d", size)
		}
		if _, err := os.Stat(disk); !os.IsNotExist(err) {
			t.Fatalf("disk was published after a failed transfer: %v", err)
		}
	}
	if err := receiveDisk(dir, "test", 3, compressed("abc")); err != nil {
		t.Fatal(err)
	}
	if err := receiveDisk(dir, "test", 3, compressed("xyz")); err == nil {
		t.Fatal("retry replaced the published image")
	}
	if data, err := os.ReadFile(disk); err != nil || string(data) != "abc" {
		t.Fatalf("unexpected image: %q, %v", data, err)
	}
}
