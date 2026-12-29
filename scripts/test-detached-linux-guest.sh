#!/bin/sh
set -eu

test "$(id -u)" -ne 0
test "$(dpkg --print-architecture)" = "$3"
printf '%s  /candidate.tar.gz\n' "$1" | sha256sum --check --status
mkdir bin root
tar -xzf /candidate.tar.gz -C bin fs-safe-guest
guest=/work/bin/fs-safe-guest
printf '%s  %s\n' "$2" "$guest" | sha256sum --check --status

expect_status() {
  expected=$1
  shift
  actual=0
  "$@" >output || actual=$?
  test "$actual" -eq "$expected"
  test ! -s output
}

capabilities=$("$guest" capabilities)
printf '%s\000' "$capabilities"
shift 3
for legacy in "$@"; do
  if [ "$capabilities" = "$legacy" ]; then
    printf '\000'
    sha256sum "$guest" | cut -d' ' -f1
    exit 0
  fi
done

"$guest" mkdirp /work/root nested
printf 'created\000\377\n' >initial
"$guest" create /work/root nested item 0 <initial
expect_status 17 "$guest" create /work/root nested item 0 </dev/null
cmp initial root/nested/item
printf 'rewritten\377\000\n' >expected
"$guest" write /work/root nested item 0 <expected
"$guest" read /work/root nested item "$(wc -c <expected)" >output
cmp expected output
expect_status 27 "$guest" read /work/root nested item 1
"$guest" readdir /work/root nested
printf '\000'
"$guest" copy /work/root nested item /work/root . copy 0
cmp expected root/copy
"$guest" remove /work/root . copy 0 0
expect_status 2 "$guest" read /work/root . copy
sha256sum "$guest" | cut -d' ' -f1
