package tlsfiles

import (
	"crypto/tls"
	"path/filepath"
)

// LoadProjectedKeyPair reads both cert and key from one projected Secret
// revision. Kubernetes can atomically replace ..data between ordinary reads.
func LoadProjectedKeyPair(directory string) (tls.Certificate, error) {
	revision, err := filepath.EvalSymlinks(filepath.Join(directory, "..data"))
	if err != nil {
		return tls.Certificate{}, err
	}
	return tls.LoadX509KeyPair(filepath.Join(revision, "tls.crt"), filepath.Join(revision, "tls.key"))
}
