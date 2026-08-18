#!/bin/bash
# Cek update upstream (repo asli) untuk semua mirror di PHYTON.
# Tanpa argumen : lapor status semua repo (aman dijalankan manual).
# --quiet       : hanya print kalau ADA update atau ADA error konfigurasi
#                 (dipakai cron watchdog; stdout kosong = tidak ada update).
# --merge       : fetch + merge upstream ke branch aktif.
set -u

QUIET=0; MERGE=0
case "${1:-}" in
  --quiet) QUIET=1;;
  --merge) MERGE=1;;
  "") ;;
  *) echo "Argumen tidak dikenal: $1 (pakai --quiet atau --merge)"; exit 2;;
esac

# Root PHYTON diturunkan dari lokasi script ini (unicrit/scripts/check-upstream.sh),
# bukan path hardcode, supaya tetap jalan kalau folder dipindah.
SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
PHYTON_DIR=$(cd -- "$SCRIPT_DIR/../.." && pwd)

# Ref upstream yang dipakai untuk membandingkan.
# Branch lokal sering tidak punya pasangan di upstream (mis. codex/deepseek-auto-screener),
# jadi jatuh ke default branch upstream. Kalau tidak ada juga -> ERROR, bukan "sinkron".
resolve_upstream_ref() {
  local d=$1 branch=$2 ref
  for ref in "upstream/$branch" \
             "$(git -C "$d" symbolic-ref -q --short refs/remotes/upstream/HEAD 2>/dev/null)" \
             "upstream/main" "upstream/master"; do
    [ -n "$ref" ] || continue
    if git -C "$d" rev-parse --verify -q "$ref^{commit}" >/dev/null; then
      echo "$ref"
      return 0
    fi
  done
  return 1
}

for repo in unicrit fees-maxi; do
  d="$PHYTON_DIR/$repo"
  [ -d "$d/.git" ] || continue

  if ! git -C "$d" remote get-url upstream >/dev/null 2>&1; then
    echo "$repo: remote 'upstream' belum diset — git -C $d remote add upstream <url>"
    continue
  fi

  if ! git -C "$d" fetch upstream -q 2>/dev/null; then
    # Kegagalan fetch biasanya cuma koneksi, jadi tetap diam di mode quiet.
    [ "$QUIET" = 0 ] && echo "$repo: FETCH upstream GAGAL (cek koneksi)"
    continue
  fi

  branch=$(git -C "$d" symbolic-ref --short HEAD 2>/dev/null || echo main)

  if ! up=$(resolve_upstream_ref "$d" "$branch"); then
    # Ini bug konfigurasi, bukan gangguan sesaat — selalu dilaporkan.
    echo "$repo: TIDAK ADA ref upstream yang cocok untuk branch '$branch' — cek 'git -C $d branch -r'"
    continue
  fi

  # Tandai kalau yang dibandingkan bukan branch dengan nama sama.
  note=""
  [ "$up" = "upstream/$branch" ] || note=" [branch lokal '$branch' tidak ada di upstream]"

  behind=$(git -C "$d" rev-list --count "HEAD..$up") || {
    echo "$repo: GAGAL hitung selisih terhadap $up"
    continue
  }

  if [ "${behind:-0}" -gt 0 ]; then
    if [ "$MERGE" = 1 ]; then
      if git -C "$d" merge "$up" -m "Merge $up ($behind commit)" >/dev/null 2>&1; then
        echo "$repo: merged $behind commit dari $up ke '$branch'$note"
      else
        echo "$repo: MERGE GAGAL/konflik — selesaikan manual: cd $d && git status"
      fi
    else
      echo "$repo: $behind commit BARU di $up (branch lokal '$branch')$note"
      echo "  Update: bash $SCRIPT_DIR/check-upstream.sh --merge"
    fi
  else
    [ "$QUIET" = 0 ] && echo "$repo: sudah sinkron dengan $up (branch lokal '$branch')$note"
  fi
done
