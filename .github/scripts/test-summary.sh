#!/usr/bin/env bash
# Writes one Vitest JSON report to the summary of the run.
# Fails when the report is missing or broken, or holds no passed test: an empty report is never a pass.
# Failed tests do not change the exit code here, because the test step already fails the job.
# The complete lists go to stdout. GitHub drops a step summary over 1 MiB, so the summary gets shortened lists.
# Usage: test-summary.sh <report.json> <title>
set -u

report=$1
title=$2
summary=${GITHUB_STEP_SUMMARY:-/dev/stdout}
root=${GITHUB_WORKSPACE:-$PWD}

# Test names go into indented code blocks, one name per line, so that no name can end the block.
# render <max>: names per list, 0 for all of them, uncut.
render() {
  jq -er --arg root "$root/" --argjson max "$1" '
  def oneline: gsub("[\r\n]+"; " ");
  def path: .name | ltrimstr($root) | oneline;
  def ran: .status == "passed" or .status == "failed";
  # 300 characters, and at most 900 bytes for names in wide characters.
  def cut: .[:300] | until(utf8bytelength <= 900; .[:-1]);
  def shorten:
    if $max == 0 then .
    else (.[:$max] | map(cut))
      + (if length > $max then ["... and \(length - $max) more; see the log of this step"] else [] end)
    end;
  def block: if length == 0 then "    (none)" else shorten | map("    " + .) | join("\n") end;
  [.testResults[].assertionResults[]] as $all
  | ([$all[] | select(.status == "passed")] | length) as $passed
  | select($passed > 0)
  | [.testResults[] | path as $file | .assertionResults[] | select(ran | not)
      | "\($file) > \(.fullName | oneline) [\(.status)]"] as $notRun
  | [.testResults[] | select(any(.assertionResults[]; ran) | not) | path] as $emptyFiles
  | "Passed: \($passed), failed: \([$all[] | select(.status == "failed")] | length), did not run: \($notRun | length)",
    "",
    "Tests that did not run:",
    "",
    ($notRun | block),
    "",
    "Files that ran no test:",
    "",
    ($emptyFiles | block)
' "$report" 2>/dev/null
}

if ! full=$(render 0) || ! short=$(render 500); then
  printf '## %s\n\nno report: the suite did not finish\n' "$title" >> "$summary"
  exit 1
fi

printf '## %s\n\n%s\n' "$title" "$full"
printf '## %s\n\n%s\n' "$title" "$short" >> "$summary" || exit 1
