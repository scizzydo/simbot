#!/bin/bash
# Usage: docker run --rm -v <dir>:/w debian:trixie-slim bash /w/simc-flags.sh  (results: results/simc-flags-*.txt)
# SimC build-flag benchmark: plain clang vs LTO+native vs LTO+native+PGO, same sim each.
set -e
apt-get update -qq && apt-get install -y -qq clang lld llvm make git ca-certificates time >/dev/null 2>&1
cd /w; [ -d simc ] || git clone -q --depth 1 https://github.com/simulationcraft/simc.git
cd simc; git log -1 --format='simc %h %ci'
PROFILE=$(ls profiles/*/*Rogue_Assassination*.simc 2>/dev/null | grep -v PTR | sort | tail -1)
echo "profile $PROFILE"
J=$(nproc)
build() { # name, make args...
  local name=$1; shift
  make -s -C engine clean >/dev/null 2>&1 || true
  local s=$(date +%s)
  make -s -C engine release CXX=clang++ SC_NO_NETWORKING=1 -j$J "$@" >/w/build-$name.log 2>&1 || { echo "$name build FAILED"; tail -5 /w/build-$name.log; return 1; }
  echo "$name build $(( $(date +%s)-s ))s"; cp engine/simc /w/simc-$name
}
run() { # name
  for i in 1 2 3; do
    /usr/bin/time -f "%e" -o /w/t.txt /w/simc-$1 "$PROFILE" iterations=20000 threads=$J target_error=0 >/dev/null 2>&1
    echo -n "$(cat /w/t.txt) "
  done; echo " <- $1 seconds (3 runs, 20k iterations)"
}
build plain && run plain
build lto LTO_THIN=1 MARCH_NATIVE=1 && run lto
make -s -C engine clean >/dev/null 2>&1; rm -f code-*.profraw
s=$(date +%s)
make -s -C engine release CXX=clang++ SC_NO_NETWORKING=1 -j$J LTO_THIN=1 MARCH_NATIVE=1 LLVM_PGO_GENERATE=1 >/w/build-pgo1.log 2>&1
LLVM_PROFILE_FILE="code-%p.profraw" ./engine/simc CI.simc single_actor_batch=1 iterations=100 >/dev/null 2>&1
llvm-profdata merge -output=engine/code.profdata code-*.profraw
build pgo LTO_THIN=1 MARCH_NATIVE=1 LLVM_PGO_USE=./code.profdata && echo "pgo total incl. instrumented pass $(( $(date +%s)-s ))s" && run pgo
