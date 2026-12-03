package execstream

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/gorilla/websocket"
)

const channelProtocol = "v5.channel.k8s.io"

type kubeSocket struct{ *websocket.Conn }

func (s kubeSocket) Read() (byte, []byte, error) {
	for {
		kind, message, err := s.ReadMessage()
		if err != nil {
			return 0, nil, err
		}
		if kind == websocket.BinaryMessage && len(message) > 0 {
			return message[0], message[1:], nil
		}
	}
}
func (s kubeSocket) Send(channel byte, data []byte) error {
	message := make([]byte, len(data)+1)
	message[0] = channel
	copy(message[1:], data)
	return s.WriteMessage(websocket.BinaryMessage, message)
}

func InCluster(namespace string) (Opener, error) {
	const serviceAccount = "/var/run/secrets/kubernetes.io/serviceaccount"
	host, port := os.Getenv("KUBERNETES_SERVICE_HOST"), os.Getenv("KUBERNETES_SERVICE_PORT_HTTPS")
	if port == "" {
		port = os.Getenv("KUBERNETES_SERVICE_PORT")
	}
	if port == "" {
		port = "443"
	}
	if host == "" || namespace == "" {
		return nil, errors.New("Kubernetes service host and namespace are required")
	}
	ca, err := os.ReadFile(filepath.Join(serviceAccount, "ca.crt"))
	if err != nil {
		return nil, err
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(ca) {
		return nil, errors.New("invalid Kubernetes CA")
	}
	dialer := websocket.Dialer{
		Subprotocols: []string{channelProtocol}, HandshakeTimeout: 10 * time.Second,
		TLSClientConfig: &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12},
	}
	base := "wss://" + net.JoinHostPort(host, port) + "/api/v1/namespaces/" + url.PathEscape(namespace) + "/pods/"
	return func(ctx context.Context, command PodCommand) (Socket, error) {
		token, err := os.ReadFile(filepath.Join(serviceAccount, "token"))
		if err != nil {
			return nil, err
		}
		query := url.Values{
			"container": {"main"}, "command": command.Args, "stdout": {"true"},
			"stdin": {strconv.FormatBool(command.Stdin)}, "tty": {strconv.FormatBool(command.TTY)},
			"stderr": {strconv.FormatBool(!command.TTY)},
		}
		socket, response, err := dialer.DialContext(ctx, base+url.PathEscape(command.Pod)+"/exec?"+query.Encode(),
			http.Header{"Authorization": {"Bearer " + strings.TrimSpace(string(token))}})
		if err != nil {
			if response != nil {
				_ = response.Body.Close()
			}
			return nil, err
		}
		if socket.Subprotocol() != channelProtocol {
			_ = socket.Close()
			return nil, errors.New("Kubernetes exec did not negotiate the required channel protocol")
		}
		socket.SetReadLimit(8 * maxFrame)
		return kubeSocket{socket}, nil
	}, nil
}
