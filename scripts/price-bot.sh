#!/usr/bin/env bash
# The price-update bot (.github/workflows/update-prices.yml): keeps exactly one PR open from branch
# bot/update-prices against the ref the workflow ran on, current with models.dev.
#
#   price-bot.sh run       regenerate, then open / update / close the PR (writes outcome to $GITHUB_OUTPUT)
#   price-bot.sh report    open or update the single `prices` issue about a failure (reads FAILURE, DETAIL)
#
# Environment: GH_REPO (owner/repo), BASE (branch the PR targets), BOT_TOKEN (PRICES_BOT_TOKEN: push and PR,
# so CI runs on the PR), GH_TOKEN (the workflow's GITHUB_TOKEN: issues and run history only), RUN_URL, RUNNER_TEMP.
# PRICE_BOT_UPDATE and PRICE_BOT_TESTS replace the generator and test commands, and PRICE_BOT_TODAY today's date
# (tests/price-bot.vitest.ts).
set -euo pipefail

SCRIPTS=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
UPDATE_CMD=${PRICE_BOT_UPDATE:-"npm run --silent update:prices -- --json"}
TESTS_CMD=${PRICE_BOT_TESTS:-"npm run --silent typecheck && npm run --silent build && npm test --silent"}

BRANCH=bot/update-prices
# The commit subject; the PR title adds the date of the last check, so the PR list shows how fresh the PR is.
TITLE="chore(prices): update model price table"
TODAY=${PRICE_BOT_TODAY:-$(date -u +%F)}
PR_TITLE="$TITLE (checked $TODAY)"
ISSUE_TITLE="Price table update is failing"
LABEL=prices
TMP=${RUNNER_TEMP:-$(mktemp -d)}

out() { if [[ -n "${GITHUB_OUTPUT:-}" ]]; then echo "$1=$2" >>"$GITHUB_OUTPUT"; fi; echo "$1=$2"; }
bot_gh() { GH_TOKEN=$BOT_TOKEN gh "$@"; }

check_token() {
  # A fine-grained PAT that expired or was revoked fails here, before anything else uses it.
  if ! bot_gh api "repos/$GH_REPO" --jq .full_name >/dev/null 2>"$TMP/token.err"; then
    echo "::error::PRICES_BOT_TOKEN expired or invalid: renew it (see docs/development.md, Price table bot)."
    out failure token
    out detail "PRICES_BOT_TOKEN expired or invalid: renew it (see docs/development.md). gh said: $(head -c 300 "$TMP/token.err" | tr '\n' ' ')"
    exit 1
  fi
}

open_pr() { bot_gh pr list --head "$BRANCH" --base "$BASE" --state open --json number --jq '.[0].number // empty'; }

delete_branch() {
  # Another open PR from the same branch (against another base) still needs it.
  if [[ -n "$(bot_gh pr list --head "$BRANCH" --state open --json number --jq '.[0].number // empty')" ]]; then
    echo "$BRANCH is still used by another open PR; not deleting it."
    return
  fi
  if git ls-remote --exit-code --heads origin "$BRANCH" >/dev/null 2>&1; then
    bot_gh api -X DELETE "repos/$GH_REPO/git/refs/heads/$BRANCH" >/dev/null
    echo "Deleted $BRANCH."
  fi
}

run() {
  check_token
  set +e
  bash -c "$UPDATE_CMD \"\$1\"" _ "$TMP/prices.json" 2>&1 | tee "$TMP/update.log"
  local code=${PIPESTATUS[0]}
  set -e
  if [[ $code -ne 0 ]]; then
    out failure "$([[ $code -eq 3 ]] && echo fetch || echo generator)"
    out detail "update:prices exited $code: $(grep -m1 'update-prices failed' "$TMP/update.log" | head -c 500)"
    exit 1
  fi

  local pr
  pr=$(open_pr)
  if git diff --quiet -- src/pricing-data.ts; then
    echo "$BASE already has the current prices."
    if [[ -n "$pr" ]]; then
      bot_gh pr close "$pr" --comment "Closing: \`$BASE\` already matches models.dev ($RUN_URL)."
      echo "Closed #$pr."
    fi
    delete_branch
    out outcome up-to-date
    return
  fi

  # One branch, so one PR: never force-push it while it backs an open PR against another base (say, a test
  # dispatch on another branch while the main PR is open), which would replace that PR's changes.
  local other
  other=$(bot_gh pr list --head "$BRANCH" --state open --json number,baseRefName --jq "[.[] | select(.baseRefName != \"$BASE\")][0].number // empty")
  if [[ -n "$other" ]]; then
    echo "::error::$BRANCH already backs open PR #$other against another base; merge or close it before updating prices on $BASE."
    out failure conflict
    out detail "$BRANCH already backs open PR #$other against another base; merge or close it before updating prices on \`$BASE\`."
    exit 1
  fi

  # Typecheck and tests on the new table; a failure still opens the PR, marked failing, so it is seen.
  local tests=pass
  bash -c "$TESTS_CMD" >"$TMP/tests.log" 2>&1 || tests=fail
  if [[ $tests == fail ]]; then
    echo "::warning::Typecheck or tests fail with the new price table; see the PR."
    tail -n 40 "$TMP/tests.log"
  fi

  git config user.name "github-actions[bot]"
  git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
  git switch -q -C "$BRANCH"
  git add src/pricing-data.ts
  # When the prices last changed: today, unless the open PR's branch has the same table. Then it is the date its commit
  # records on a Prices-Changed line (or that commit's date, for one made before the line). Not the commit date alone:
  # the branch is rebuilt on the base and pushed again whenever the base moves, prices changed or not. The line is read
  # anywhere in the message, not as a git trailer, which a commit hook appending its own paragraph would hide.
  local remote_tree="" changed=$TODAY
  if git fetch -q origin "$BRANCH" 2>/dev/null; then
    remote_tree=$(git rev-parse "FETCH_HEAD^{tree}")
    if [[ -n "$pr" && "$(git rev-parse -q --verify FETCH_HEAD:src/pricing-data.ts)" == "$(git rev-parse :src/pricing-data.ts)" ]]; then
      changed=$(git log -1 --format=%B FETCH_HEAD | sed -n 's/^Prices-Changed: //p' | tail -n1)
      [[ $changed =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || changed=$(TZ=UTC git log -1 --date=format-local:%F --format=%cd FETCH_HEAD)
    fi
  fi
  git commit -q -m "$TITLE" -m "Generated by .github/workflows/update-prices.yml ($RUN_URL)." -m "Prices-Changed: $changed"
  # Push only when the content changed, so an unchanged PR is not re-run for nothing.
  if [[ "$remote_tree" != "$(git rev-parse 'HEAD^{tree}')" || -z "$pr" ]]; then
    local auth
    auth=$(printf 'x-access-token:%s' "$BOT_TOKEN" | base64 -w0)
    echo "::add-mask::$auth"
    git -c "http.https://github.com/.extraheader=AUTHORIZATION: basic $auth" push -q --force origin "HEAD:refs/heads/$BRANCH"
  fi
  local opened=$TODAY
  if [[ -n "$pr" ]]; then
    opened=$(bot_gh pr list --head "$BRANCH" --base "$BASE" --state open --json createdAt --jq '.[0].createdAt // empty')
    opened=${opened:0:10}
    opened=${opened:-unknown}
  fi

  (cd "$SCRIPTS/.." && npx --no-install tsx scripts/price-pr-body.ts "$TMP/prices.json" --tests "$tests" --run-url "$RUN_URL" --base "$BASE" \
    --opened "$opened" --changed "$changed" --checked "$TODAY") >"$TMP/body.md"

  if [[ -n "$pr" ]]; then
    bot_gh pr edit "$pr" --title "$PR_TITLE" --body-file "$TMP/body.md" >/dev/null
    echo "Updated #$pr."
    out outcome updated
  else
    bot_gh pr create --base "$BASE" --head "$BRANCH" --title "$PR_TITLE" --body-file "$TMP/body.md"
    out outcome opened
  fi
  out tests "$tests"
}

report() {
  # GITHUB_TOKEN, not the PAT: the PAT may be the thing that failed.
  local kind=${FAILURE:-unknown} detail=${DETAIL:-"see the run log"}
  if [[ $kind == fetch ]]; then
    # One failed fetch is usually a blip; report only when the previous run of this workflow failed too.
    local prev
    prev=$(gh run list --workflow update-prices.yml --branch "$BASE" --status completed --limit 1 --json conclusion --jq '.[0].conclusion // empty')
    if [[ "$prev" != failure ]]; then
      echo "Fetch failed once (previous run: ${prev:-none}); not opening an issue yet."
      return
    fi
  fi
  local label=(--label "$LABEL")
  if ! gh api "repos/$GH_REPO/labels/$LABEL" >/dev/null 2>&1 &&
    ! gh label create "$LABEL" --color FBCA04 --description "Model price table and its update bot" >/dev/null 2>&1; then
    label=()
  fi
  local body="The price update failed on \`$BASE\` ($kind): $detail

Run: $RUN_URL

Fix the cause (or renew \`PRICES_BOT_TOKEN\`), then re-run the workflow from the Actions tab. Close this issue once a run passes."
  local issue
  # The issue list, not search: search is indexed with a delay, and two quick failures must find the same issue.
  issue=$(gh issue list --state open --limit 200 --json number,title --jq "[.[] | select(.title == \"$ISSUE_TITLE\")][0].number // empty")
  if [[ -n "$issue" ]]; then
    gh issue comment "$issue" --body "$body" >/dev/null
    echo "Commented on #$issue."
  else
    gh issue create --title "$ISSUE_TITLE" "${label[@]}" --body "$body"
  fi
}

"${1:?usage: price-bot.sh run|report}"
