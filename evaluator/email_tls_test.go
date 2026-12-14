package main

import (
	"crypto/tls"
	"crypto/x509"
	"net"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// A port-465 relay expects TLS from the first byte. sendEmail dialled plain TCP
// and waited for a greeting that never came, so alert mail failed after the
// timeout while PocketBase's own mail on the same settings worked (#741). The test
// cannot bind 465 without root, so it names the sink's port as the implicit one.
func TestSendEmailImplicitTLS(t *testing.T) {
	ts := httptest.NewTLSServer(nil) // only for its certificate, valid for 127.0.0.1
	defer ts.Close()
	ln, err := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{Certificates: ts.TLS.Certificates})
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer ln.Close()
	captured := make(chan []byte, 1)
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		captured <- serveSMTP(conn)
	}()
	host, port, err := net.SplitHostPort(ln.Addr().String())
	if err != nil {
		t.Fatalf("split addr: %v", err)
	}

	oldPort, oldRoots := implicitTLSPort, smtpRootCAs
	defer func() { implicitTLSPort, smtpRootCAs = oldPort, oldRoots }()
	implicitTLSPort, smtpRootCAs = port, x509.NewCertPool()
	smtpRootCAs.AddCert(ts.Certificate())

	cfg := alertConfig{smtpHost: host, smtpPort: port, smtpUser: "user", smtpPass: "pass", smtpFrom: "alerts@nabz.sh"}
	done := make(chan error, 1)
	go func() { done <- sendEmail(cfg, "dev@example.com", "subject", "over implicit TLS") }()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("sendEmail: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("sendEmail did not finish: it is waiting for a plain-text greeting on a TLS port")
	}
	select {
	case raw := <-captured:
		if !strings.Contains(string(raw), "over implicit TLS") {
			t.Fatalf("captured message lacks the body: %q", raw)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("sink captured no message")
	}
}
