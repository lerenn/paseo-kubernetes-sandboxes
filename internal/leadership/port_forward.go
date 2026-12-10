package leadership

import (
	"bufio"
	"context"
	"crypto/tls"
	"fmt"
	"net"
	"net/http"
	"os"
	"strings"

	"k8s.io/apimachinery/pkg/util/httpstream"
	"k8s.io/apimachinery/pkg/util/httpstream/spdy"
)

// OpenPortForward opens the Kubernetes streaming connection for a single pod.
func (k *KubeClient) OpenPortForward(ctx context.Context, pod string) (httpstream.Connection, error) {
	const protocol = "portforward.k8s.io"
	token, err := os.ReadFile(k.tokenFile)
	if err != nil {
		return nil, err
	}
	transport, ok := k.http.Transport.(*http.Transport)
	if !ok {
		return nil, fmt.Errorf("unsupported Kubernetes transport")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, k.origin+k.path("/api/v1", "pods", pod)+"/portforward", nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(string(token)))
	req.Header.Set(httpstream.HeaderProtocolVersion, protocol)
	req.Header.Set(httpstream.HeaderConnection, httpstream.HeaderUpgrade)
	req.Header.Set(httpstream.HeaderUpgrade, spdy.HeaderSpdy31)
	dialer := tls.Dialer{Config: transport.TLSClientConfig}
	raw, err := dialer.DialContext(ctx, "tcp", req.URL.Host)
	if err != nil {
		return nil, err
	}
	stop := context.AfterFunc(ctx, func() { _ = raw.Close() })
	defer stop()

	if err := req.Write(raw); err != nil {
		_ = raw.Close()
		return nil, err
	}
	reader := bufio.NewReader(raw)
	resp, err := http.ReadResponse(reader, req)
	if err != nil {
		_ = raw.Close()
		return nil, err
	}
	if resp.StatusCode != http.StatusSwitchingProtocols ||
		!strings.EqualFold(resp.Header.Get(httpstream.HeaderUpgrade), spdy.HeaderSpdy31) ||
		resp.Header.Get(httpstream.HeaderProtocolVersion) != protocol {
		_ = raw.Close()
		return nil, fmt.Errorf("Kubernetes port-forward upgrade rejected (HTTP %d)", resp.StatusCode)
	}
	if !stop() {
		_ = raw.Close()
		return nil, ctx.Err()
	}
	return spdy.NewClientConnection(bufferedPortForward{Conn: raw, reader: reader})
}

type bufferedPortForward struct {
	net.Conn
	reader *bufio.Reader
}

func (c bufferedPortForward) Read(data []byte) (int, error) {
	return c.reader.Read(data)
}
