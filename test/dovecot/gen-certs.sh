#!/bin/sh
# Generates a throwaway CA and a server certificate for the test IMAP server.
# Output goes to test/dovecot/certs/ (git-ignored). Never use these elsewhere.
set -eu
dir="$(cd "$(dirname "$0")" && pwd)/certs"
mkdir -p "$dir"
cd "$dir"
[ -f server.crt ] && [ -f ca.crt ] && exit 0
openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj "/CN=imap-mcp test CA" \
  -keyout ca.key -out ca.crt 2>/dev/null
openssl req -newkey rsa:2048 -nodes -subj "/CN=localhost" -keyout server.key -out server.csr 2>/dev/null
printf 'subjectAltName=DNS:localhost,DNS:dovecot,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n' > ext.cnf
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 30 \
  -extfile ext.cnf -out server.crt 2>/dev/null
# A second, unrelated CA used to test that untrusted certificates are rejected.
openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj "/CN=untrusted CA" \
  -keyout other-ca.key -out other-ca.crt 2>/dev/null
chmod 644 server.key
rm -f server.csr ext.cnf ca.srl
