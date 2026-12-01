#!/bin/bash
# Like matrix.sh, only the generic driver cases (cases/g_*.json).
cd "$(dirname "$0")"
mkdir -p out
node server.js > out/server.log 2>&1 & SERVER=$!
sleep 1
for f in cases/${1:-g_}*.json; do
  n=$(basename "$f" .json)
  timeout 150 node walk.js "$f" > "out/$n.txt" 2>&1
  res=$(grep -E "^!! |ALERT|EXC" "out/$n.txt" | sed 's/LOG: //' | cut -c1-200 | sort -u | tr '\n' ';')
  end=$(grep -oE "CREATE|DONE|VIEW [a-z_]+|SAVED" "out/$n.txt" | sort -u | tr '\n' ' ')
  echo "$n | pages $(grep -c '^== ' "out/$n.txt") | end: $end | $res"
done
kill $SERVER
