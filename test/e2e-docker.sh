#!/usr/bin/env bash
# End-to-end check in a REAL n8n (Docker): installs the built package the way n8n loads community nodes
# (~/.n8n/nodes/node_modules/n8n-nodes-skavio), imports a credential pointing at test/mock_skavio.js on the host
# and runs 3 workflows with `n8n execute`: Wallet → Get Balance, HTTP file → Invoice → Extract Data,
# HTTP file → Audio and Video → Transcribe (SRT, polling). No key, no network beyond pulling the image.
#   test/e2e-docker.sh            (N8N_IMAGE=n8nio/n8n:2.49.8, DOCKER="docker" by default; KEEP=1 keeps .e2e/)
set -euo pipefail
cd "$(dirname "$0")/.."
IMAGE=${N8N_IMAGE:-n8nio/n8n:2.49.8}; DOCKER=${DOCKER:-docker}; E=$PWD/.e2e
npm run build >/dev/null
rm -rf "$E" && mkdir -p "$E/home/.n8n/nodes/node_modules/n8n-nodes-skavio"
cp -r package.json dist "$E/home/.n8n/nodes/node_modules/n8n-nodes-skavio/"
echo '{"name":"installed-nodes","private":true,"dependencies":{"n8n-nodes-skavio":"0.1.0"}}' > "$E/home/.n8n/nodes/package.json"
node test/e2e-setup.js "$E" & MOCK=$!
trap 'kill $MOCK 2>/dev/null || true; [ -n "${KEEP:-}" ] || rm -rf "$E"' EXIT
for _ in $(seq 50); do [ -f "$E/home/creds.json" ] && break; sleep 0.1; done
cat > "$E/run.sh" <<'R'
set -e
n8n import:credentials --input=/work/creds.json >/dev/null
for w in wfWallet000001 wfInvoice00001 wfTranscr00001; do n8n import:workflow --input=/work/$w.json >/dev/null; done
for w in wfWallet000001 wfInvoice00001 wfTranscr00001; do n8n execute --id=$w --rawOutput > /home/node/.n8n/out-$w.json 2>&1 || true; done
R
$DOCKER run --rm --network host -m 1500m -e N8N_DIAGNOSTICS_ENABLED=false -e N8N_RUNNERS_ENABLED=false \
  -e N8N_ENCRYPTION_KEY=e2e-only-not-a-secret-0123456789 -v "$E/home/.n8n:/home/node/.n8n" -v "$E/home:/work:ro" \
  -v "$E/run.sh:/run.sh:ro" --entrypoint sh "$IMAGE" /run.sh >"$E/n8n.log" 2>&1
node test/e2e-setup.js "$E" --check
