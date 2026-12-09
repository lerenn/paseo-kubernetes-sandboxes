package main

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestStartRejectsInvalidRequestsBeforeTouchingDevices(t *testing.T) {
	s := supervisor{guests: map[string]guest{"machine-a": {tap: "pfc1"}}}
	mux := http.NewServeMux()
	mux.HandleFunc("PUT /guests/{name}", s.start)
	for _, tc := range []struct {
		path string
		want int
	}{
		{"/guests/bad.name?slot=2", http.StatusBadRequest},
		{"/guests/machine-b?slot=5", http.StatusBadRequest},
		{"/guests/machine-a?slot=2", http.StatusConflict},
		{"/guests/machine-b?slot=1", http.StatusConflict},
	} {
		got := httptest.NewRecorder()
		mux.ServeHTTP(got, httptest.NewRequest(http.MethodPut, tc.path, nil))
		if got.Code != tc.want {
			t.Errorf("%s returned %d, want %d", tc.path, got.Code, tc.want)
		}
	}
}
