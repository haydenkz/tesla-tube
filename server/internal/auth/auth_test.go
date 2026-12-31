package auth

import (
	"testing"
	"time"
)

func TestPinAndSessionTokens(t *testing.T) {
	if !VerifyPin("1234", "1234") {
		t.Fatal("expected matching PIN to verify")
	}
	if VerifyPin("1234", "1235") || VerifyPin("1234", "") {
		t.Fatal("expected mismatched PIN to fail")
	}

	secret := "0123456789abcdef0123456789abcdef"
	now := time.Now()
	tok := CreateSessionToken(secret, now)

	if !VerifySessionToken(tok, secret, now.Add(time.Hour)) {
		t.Fatal("expected freshly created token to be valid")
	}
	if VerifySessionToken(tok+"a", secret, now) {
		t.Fatal("expected tampered token to fail")
	}
	if VerifySessionToken(tok, "wrong-secret-000000000000000000", now) {
		t.Fatal("expected wrong secret to fail")
	}
	if VerifySessionToken(tok, secret, now.Add(31*24*time.Hour)) {
		t.Fatal("expected expired token to fail")
	}
}

func TestRateLimiter(t *testing.T) {
	rl := NewRateLimiter()
	now := time.Now()
	for i := 0; i < maxFailedAttempts; i++ {
		if rl.IsBlocked("1.2.3.4", now) {
			t.Fatalf("blocked too early at attempt %d", i)
		}
		rl.RecordFailure("1.2.3.4", now)
	}
	if !rl.IsBlocked("1.2.3.4", now) {
		t.Fatal("expected IP to be blocked after max attempts")
	}
	if rl.IsBlocked("1.2.3.4", now.Add(2*time.Minute)) {
		t.Fatal("expected block to expire after rate window")
	}
	rl.RecordFailure("5.6.7.8", now)
	rl.Clear("5.6.7.8")
	if rl.IsBlocked("5.6.7.8", now) {
		t.Fatal("expected cleared IP not to be blocked")
	}
}
