package broker

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"encoding/pem"
	"testing"

	"github.com/agency-agent/easy/native/easy-vault/internal/contract"
	"github.com/agency-agent/easy/native/easy-vault/internal/opaque"
	"github.com/agency-agent/easy/native/easy-vault/internal/wire"
)

func TestSSHSigningBindsDestinationAndNeverReturnsPrivateKey(t *testing.T) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	encoded := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})
	privateKey := opaque.New(encoded)
	defer privateKey.Destroy()
	policy := contract.SSHPolicy{Host: "git.example.com", Port: 22, User: "deploy", HostKeySHA256: "SHA256:known-host-key", MaxDataBytes: 1024}
	request := wire.SSHSignRequest{Host: policy.Host, Port: policy.Port, User: policy.User, HostKeySHA256: policy.HostKeySHA256}
	signature, err := signSSH(policy, request, []byte("session exchange"), privateKey)
	if err != nil {
		t.Fatal(err)
	}
	if len(signature.Signature) == 0 || len(signature.PublicKey) == 0 || string(signature.Signature) == string(encoded) || string(signature.PublicKey) == string(encoded) {
		t.Fatal("private key was returned")
	}
	request.Host = "other.example.com"
	if _, err := signSSH(policy, request, []byte("session exchange"), privateKey); err == nil {
		t.Fatal("destination bypass was signed")
	}
}
