name: poll-gateway

on:
  schedule:
    # Every 30 minutes, but NOT on :00/:30. Those minutes are the most congested on
    # GitHub's scheduler, and quiet repos get delayed or skipped there. GitHub's
    # scheduler is best-effort either way: that is fine because the commitments total
    # is cumulative, so a late or missed run only makes the chart coarser, never wrong.
    - cron: '11,41 * * * *'
  workflow_dispatch: {} # lets you trigger a run by hand from the Actions tab

permissions:
  contents: write # needed to commit the updated data.json

concurrency:
  group: poll
  cancel-in-progress: false

jobs:
  poll:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - uses: actions/setup-node@v4
        with:
          node-version: '20'

      - name: Sample the gateway
        run: node poll.mjs

      - name: Commit if data changed
        run: |
          git config user.name  "unicity-pulse-bot"
          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
          git add data.json
          if git diff --staged --quiet; then
            echo "no change"
          else
            git commit -m "data: $(date -u +%FT%TZ)"
            git push
          fi
