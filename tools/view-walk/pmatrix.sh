#!/bin/bash
# Like gmatrix.sh, but three cases at a time, each worker with its own server.
cd "$(dirname "$0")"
mkdir -p out
export PREFIX=${1:-g_}
worker() {
  export WALK_PORT=$((8790 + $1))
  node server.js > "out/server$1.log" 2>&1 & SERVER=$!
  sleep 1
  i=0
  for f in cases/${PREFIX}*.json; do
    i=$((i + 1))
    [ $((i % 3)) -eq "$1" ] || continue
    n=$(basename "$f" .json)
    timeout 150 node walk.js "$f" > "out/$n.txt" 2>&1
    res=$(grep -E "^!! |ALERT|EXC" "out/$n.txt" | sed 's/LOG: //' | cut -c1-200 | sort -u | tr '\n' ';')
    end=$(grep -oE "CREATE|DONE|VIEW [a-z_]+|SAVED|REPAIR SET" "out/$n.txt" | sort -u | tr '\n' ' ')
    echo "$n | pages $(grep -c '^== ' "out/$n.txt") | end: $end | $res"
  done
  kill $SERVER
}
for w in 0 1 2; do worker $w & done
wait
