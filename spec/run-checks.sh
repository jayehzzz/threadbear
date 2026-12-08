#!/bin/bash
# Runs Quint model checks one at a time, each bounded in time, logging to logs/.
# Model checkers are heavy: run this on a check host (Tinker Desk), never on Mike's M5.
#
#   rsync -a spec/ tinker-desk:/Volumes/TinkerSSD/agent-work/threadbear-spec/
#   ssh tinker-desk 'cd /Volumes/TinkerSSD/agent-work/threadbear-spec && ~/.local/bin/heavy ./run-checks.sh \
#     "tlc schedule-leasing.qnt scheduleLeasing 590 inv_A inv_B" \
#     "apa schedule-leasing.qnt scheduleLeasing 20 inv_A inv_B" \
#     "sim schedule-leasing.qnt scheduleLeasing 20000 40 inv_A inv_B"'
#
#   tlc FILE MAIN SECONDS INV...   exhaustive, TLC (finite state space; a timeout is reported)
#   apa FILE MAIN STEPS INV...     bounded, Apalache (every trace up to STEPS steps)
#   sim FILE MAIN SAMPLES STEPS INV...   random simulation
#   Prefix a job with TAG=name to keep its log apart from another run of the same module,
#   with STEP=action to check a step action other than `step`, and with APA_SECS=n
#   to give an Apalache run n seconds rather than 1800.
#   Two batches at once need their own Apalache server: give the second APA_PORT=8823.
#   Both backends use the server, and a batch that finds another's server on its port
#   queues behind that run.
cd "$(dirname "$0")" || exit 1
export PATH="/opt/homebrew/bin:$PATH"
JAVA_HOME="${JAVA_HOME:-/Volumes/TinkerSSD/tools/jdk17/jdk/Contents/Home}"
export JAVA_HOME PATH="$JAVA_HOME/bin:$PATH"
export JAVA_TOOL_OPTIONS="${JAVA_TOOL_OPTIONS:--Xmx4g -XX:ActiveProcessorCount=3}"
Q="npx -y @informalsystems/quint@0.35.0"
APA_PORT="${APA_PORT:-8822}"
A="--apalache-version=0.61.0 --server-endpoint=localhost:$APA_PORT" # Apalache 0.62+ needs Java 21
mkdir -p logs

# A run that `timeout` stops leaves its Apalache server running, still busy, and the
# next run on that port waits for it. Stop the one started from this folder.
stop_server() {
	local pid
	for pid in $(lsof -tiTCP:"$APA_PORT" -sTCP:LISTEN 2>/dev/null); do
		[ "$(lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p')" = "$PWD" ] && kill -9 "$pid"
	done
}

# A copy of FILE with only MAIN and what it imports (slim.mjs), beside it so
# relative imports still work: Apalache refuses a file whose JSON is over 20 MB.
slim() {
	local out="_slim_$2.qnt"
	node slim.mjs "$1" "$2" >"$out" && echo "$out"
}

tlc() {
	local file=$1 main=$2 secs=$3
	shift 3
	local log="logs/tlc-$main${TAG:+-$TAG}.log"
	{
		echo "\$ quint verify $file --backend=tlc --main=$main --invariants $* ${STEP:+(step $STEP)}"
		date
		stop_server
		timeout "$secs" $Q verify "$(slim "$file" "$main")" --backend=tlc $A --main="$main" ${STEP:+--step=$STEP} --invariants "$@"
		echo "exit $?"
		stop_server
		date
	} >"$log" 2>&1
}

apa() {
	local file=$1 main=$2 steps=$3
	shift 3
	local log="logs/apa-$main${TAG:+-$TAG}-d$steps.log"
	{
		echo "\$ quint verify $file --main=$main --max-steps=$steps --invariants $* ${STEP:+(step $STEP)}"
		date
		stop_server
		timeout "${APA_SECS:-1800}" $Q verify "$(slim "$file" "$main")" $A --verbosity=3 --main="$main" ${STEP:+--step=$STEP} --max-steps="$steps" --invariants "$@"
		echo "exit $?"
		stop_server
		date
	} >"$log" 2>&1
}

sim() {
	local file=$1 main=$2 samples=$3 steps=$4
	shift 4
	local log="logs/sim-$main${TAG:+-$TAG}.log"
	{
		echo "\$ quint run $file --main=$main --max-samples=$samples --max-steps=$steps --invariants $* ${STEP:+(step $STEP)}"
		date
		timeout 1800 $Q run "$file" --main="$main" ${STEP:+--step=$STEP} --max-samples="$samples" --max-steps="$steps" \
			--seed=7 --invariants "$@"
		echo "exit $?"
		date
	} >"$log" 2>&1
}

for job in "$@"; do
	echo "start: $job ($(date +%T))"
	eval "$job"
	echo "done: $job ($(date +%T))"
done
