#!/bin/sh
# Put workerd and the counter Durable Object on a production machine: ./setup.sh MACHINE
# Needs VMTOKEN (spikes/vm-disk/.env). Writes the guest files through /exec, then runs install.sh there.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
M=${1:?machine name}
BASE=${BASE:-https://pagedb-vm-disk.do-pool-lab.workers.dev}
: "${VMTOKEN:?set VMTOKEN}"
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
ex() { curl -sS -X POST --data-binary "@$1" -H "authorization: Bearer $VMTOKEN" "$BASE/exec?m=$M&timeout=290000"; }

# The glibc files, extracted here from Debian's libc6 (see install.sh). unxz in the guest can take a
# Durable Object over its memory limit, and a command is at most 64 KB, so they go up in pieces.
LIBC6=$(sed -n 's/^LIBC6=//p' "$here/install.sh")
curl -sSfL -o "$tmp/libc6.deb" "https://deb.debian.org/debian/pool/main/g/glibc/libc6_${LIBC6}_arm64.deb"
(cd "$tmp" && ar x libc6.deb && mkdir root && tar -xf data.tar.* -C root)
mkdir "$tmp/glibc"
for f in ld-linux-aarch64.so.1 libc.so.6 libdl.so.2 libm.so.6 libpthread.so.0 librt.so.1; do
  cp -L "$tmp/root/usr/lib/aarch64-linux-gnu/$f" "$tmp/glibc/"
done
tar -czf "$tmp/glibc.tar.gz" -C "$tmp/glibc" .
base64 -i "$tmp/glibc.tar.gz" | tr -d '\n' | split -b 49152 - "$tmp/b64."
echo "mkdir -p /root/do && rm -f /root/do/glibc.b64" > "$tmp/cmd"; ex "$tmp/cmd" >/dev/null
n=0
for part in "$tmp"/b64.*; do
  { printf "printf %%s '"; cat "$part"; printf "' >> /root/do/glibc.b64"; } > "$tmp/cmd"
  ex "$tmp/cmd" | grep -q '"code": 0' || { echo "piece $part failed" >&2; exit 1; }
  n=$((n + 1))
done
echo "sent glibc in $n pieces" >&2

{
  echo "base64 -d /root/do/glibc.b64 > /root/do/glibc.tar.gz && rm /root/do/glibc.b64"
  for f in config.capnp counter.js run install.sh serve.sh; do
    printf "cat > /root/do/%s <<'__WD_EOF__'\n" "$f"; cat "$here/$f"; printf "__WD_EOF__\n"
  done
  echo "chmod +x /root/do/run /root/do/install.sh && mv /root/do/serve.sh /root/serve.sh && /root/do/install.sh 2>&1 | tee /root/do/install.log"
} > "$tmp/cmd"
ex "$tmp/cmd"
echo
