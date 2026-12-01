#!/bin/bash
# Runs every cases/*.json; per case: pages, how it ended, and any check failure, alert or failed click.
cd "$(dirname "$0")"
mkdir -p out
node server.js > out/server.log 2>&1 & SERVER=$!
sleep 1
for f in cases/*.json; do
  n=$(basename "$f" .json)
  timeout 150 node walk.js "$f" > "out/$n.txt" 2>&1
  res=$(grep -E "^!! |ALERT|EXC" "out/$n.txt" | sed 's/LOG: //' | sort -u | tr '\n' ';')
  end=$(grep -oE "CREATE|DONE|VIEW loading|REPAIR SET" "out/$n.txt" | sort -u | tr '\n' ' ')
  echo "$n | pages $(grep -c '^== ' "out/$n.txt") | end: $end | $res"
done
kill $SERVER
