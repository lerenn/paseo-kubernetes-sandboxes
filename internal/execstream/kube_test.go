package execstream

import (
	"bytes"
	"context"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

type frameRecordingConn struct {
	net.Conn
	record  bool
	headers []byte
}

func (c *frameRecordingConn) Write(data []byte) (int, error) {
	if c.record && len(data) > 0 {
		c.headers = append(c.headers, data[0])
	}
	return c.Conn.Write(data)
}

func TestKubeStdinUsesCompleteChannelFrames(t *testing.T) {
	reply := make(chan error, 1)
	want := [][]byte{
		bytes.Repeat([]byte("a"), 4095),
		append(bytes.Repeat([]byte("b"), 4095), '\n'),
		bytes.Repeat([]byte("c"), maxKubeStdin),
		bytes.Repeat([]byte("d"), maxKubeStdin),
		[]byte("\n"),
	}
	upgrader := websocket.Upgrader{Subprotocols: []string{channelProtocol}}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			reply <- err
			return
		}
		defer conn.Close()
		_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
		for i, expected := range want {
			kind, data, err := conn.ReadMessage()
			if err != nil || kind != websocket.BinaryMessage || len(data) == 0 ||
				data[0] != 0 || !bytes.Equal(data[1:], expected) {
				reply <- fmt.Errorf("stdin message %d: type %d, got %d bytes, want %d channel-prefixed bytes: %v",
					i, kind, len(data), len(expected)+1, err)
				return
			}
		}
		kind, data, err := conn.ReadMessage()
		if err != nil || kind != websocket.BinaryMessage || !bytes.Equal(data, []byte{255, 0}) {
			reply <- fmt.Errorf("invalid stdin close message: type %d, %v, %v", kind, data, err)
			return
		}
		reply <- nil
	}))
	defer server.Close()

	var wire *frameRecordingConn
	dialer := kubeDialer(nil)
	dialer.NetDialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
		conn, err := (&net.Dialer{}).DialContext(ctx, network, addr)
		if err != nil {
			return nil, err
		}
		wire = &frameRecordingConn{Conn: conn}
		return wire, nil
	}
	conn, _, err := dialer.Dial("ws"+strings.TrimPrefix(server.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	wire.record = true

	socket := kubeSocket{conn}
	for _, data := range [][]byte{want[0], want[1], bytes.Join(want[2:], nil)} {
		if err := socket.Send(0, data); err != nil {
			t.Fatal(err)
		}
	}
	if err := socket.Send(255, []byte{0}); err != nil {
		t.Fatal(err)
	}

	// Gorilla's ReadMessage reassembles fragments, so verify the wire as well.
	// Kubernetes' channel decoder can receive a continuation as its own message.
	for i, header := range wire.headers {
		if header != 0x80|websocket.BinaryMessage {
			t.Fatalf("WebSocket frame %d was not a final binary frame: header %#02x", i, header)
		}
	}
	if err := <-reply; err != nil {
		t.Fatal(err)
	}
}
