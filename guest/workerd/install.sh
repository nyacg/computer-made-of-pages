#!/bin/sh
# Install workerd (Cloudflare's runtime, a glibc build) on Alpine, with Debian's glibc loader beside it.
# Run as root; /root/do holds config.capnp, counter.js and run. Downloads go to disk (/tmp is RAM).
# Safe to rerun: a step that's done is skipped.
set -eu
WORKERD=v1.20261203.1
LIBC6=2.41-12+deb13u5
DL=/opt/workerd/dl
LD="/opt/glibc/ld-linux-aarch64.so.1 --library-path /opt/glibc"

# A .deb is an ar archive; busybox has no ar, so print its data.tar.* member by hand.
deb_data() {
  off=8
  while :; do
    name=$(dd if="$1" bs=1 skip=$off count=16 2>/dev/null | tr -d ' /')
    size=$(dd if="$1" bs=1 skip=$((off + 48)) count=10 2>/dev/null | tr -d ' ')
    [ -n "$size" ] || { echo "no data.tar in $1" >&2; return 1; }
    off=$((off + 60))
    case $name in data.tar*) tail -c +$((off + 1)) "$1" | head -c "$size"; return ;; esac
    off=$((off + size + size % 2))
  done
}

mkdir -p /opt/glibc /root/do/data "$DL"
cd "$DL"

if [ -f /root/do/glibc.tar.gz ]; then
  # setup.sh sends the six files ready-made: unxz in a Durable Object's guest can take the
  # object over its 128 MB memory limit.
  tar -xzf /root/do/glibc.tar.gz -C /opt/glibc && rm /root/do/glibc.tar.gz
elif [ ! -x /opt/glibc/ld-linux-aarch64.so.1 ]; then
  echo "fetching glibc $LIBC6…"
  wget -q -O libc6.deb "https://deb.debian.org/debian/pool/main/g/glibc/libc6_${LIBC6}_arm64.deb"
  deb_data libc6.deb | unxz -c | tar -x
  for f in ld-linux-aarch64.so.1 libc.so.6 libdl.so.2 libm.so.6 libpthread.so.0 librt.so.1; do
    cp -L "usr/lib/aarch64-linux-gnu/$f" /opt/glibc/
  done
fi

if $LD /opt/workerd/workerd --version 2>/dev/null | grep -q '^workerd'; then
  echo "workerd already there"
else
  echo "fetching workerd $WORKERD…"
  wget -q -O workerd.gz "https://github.com/cloudflare/workerd/releases/download/$WORKERD/workerd-linux-arm64.gz"
  echo "unpacking workerd…"
  gunzip -c workerd.gz > ../workerd.new && rm workerd.gz
  chmod +x ../workerd.new && mv ../workerd.new ../workerd
fi
cd / && rm -rf "$DL"
$LD /opt/workerd/workerd --version
