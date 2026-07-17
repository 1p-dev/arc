package broker

import (
	"bytes"
	"crypto"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/pem"
	"errors"

	"github.com/agency-agent/easy/native/easy-vault/internal/contract"
	"github.com/agency-agent/easy/native/easy-vault/internal/opaque"
	"github.com/agency-agent/easy/native/easy-vault/internal/wire"
)

func signSSH(policy contract.SSHPolicy, request wire.SSHSignRequest, data []byte, privateKey *opaque.Bytes) (wire.SSHSignature, error) {
	if request.Host != policy.Host || request.Port != policy.Port || request.User != policy.User || request.HostKeySHA256 != policy.HostKeySHA256 || len(data) == 0 || int64(len(data)) > policy.MaxDataBytes || privateKey == nil {
		return wire.SSHSignature{}, errors.New("SSH signing request is denied")
	}
	var result wire.SSHSignature
	err := privateKey.Use(func(value []byte) error {
		signer, err := parseSigner(value)
		if err != nil {
			return err
		}
		public, err := x509.MarshalPKIXPublicKey(signer.Public())
		if err != nil {
			return err
		}
		digest := sha256.Sum256(data)
		var signature []byte
		switch key := signer.(type) {
		case *rsa.PrivateKey:
			signature, err = rsa.SignPSS(rand.Reader, key, crypto.SHA256, digest[:], &rsa.PSSOptions{SaltLength: rsa.PSSSaltLengthEqualsHash})
			result.Algorithm = "rsa-sha2-256"
		case *ecdsa.PrivateKey:
			signature, err = ecdsa.SignASN1(rand.Reader, key, digest[:])
			result.Algorithm = "ecdsa-sha2-nistp256"
		case ed25519.PrivateKey:
			signature, err = key.Sign(rand.Reader, data, crypto.Hash(0))
			result.Algorithm = "ssh-ed25519"
		default:
			return errors.New("private key type is unsupported")
		}
		if err != nil {
			clear(signature)
			clear(public)
			return err
		}
		result.PublicKey, result.Signature = public, signature
		return nil
	})
	return result, err
}

func parseSigner(value []byte) (crypto.Signer, error) {
	block, rest := pem.Decode(value)
	if block == nil || len(bytes.TrimSpace(rest)) != 0 {
		return nil, errors.New("private key encoding is unsupported")
	}
	if key, err := x509.ParsePKCS8PrivateKey(block.Bytes); err == nil {
		if signer, ok := key.(crypto.Signer); ok {
			return signer, nil
		}
	}
	if key, err := x509.ParsePKCS1PrivateKey(block.Bytes); err == nil {
		return key, nil
	}
	if key, err := x509.ParseECPrivateKey(block.Bytes); err == nil {
		return key, nil
	}
	return nil, errors.New("private key encoding is unsupported")
}
