# Auto Dry-Run and VPS Plan

## Goal

Make the bot safer before any live automation:

1. `/auto` analyzes `/screener` candidates.
2. Local guards reject risky candidates first.
3. DeepSeek can add a JSON risk decision.
4. Dry-run reports what the bot would do.
5. Real auto-entry remains disabled until dry-run behavior is proven.

## Current Safe Defaults

```env
AUTO_TRADE_DRY_RUN=1
AUTO_TRADE_ENABLED=0
AUTO_MAX_CANDIDATES=5
AUTO_MAX_OPEN_POSITIONS=1
AUTO_MAX_SPEND_ETH=0.003
AUTO_MIN_NATIVE_RESERVE=0.02
AUTO_MIN_SCORE=80
```

With these defaults, `/auto` never submits a transaction. It can still return
`WOULD ENTER`, but that means "would enter in dry-run", not "minted".

`AUTO_TRADE_ENABLED` is reserved and currently has **no effect**. No auto-entry
code path exists yet — `src/auto/screenerAdvisor.ts` only reads data and builds a
report, and the flag is used solely to pick a label in the report header. Setting
it to `1` does not make the bot trade. See "Before Live Auto-Entry" below.

## DeepSeek

```env
DEEPSEEK_API_KEY=
DEEPSEEK_BASE_URL=https://api.deepseek.com
DEEPSEEK_MODEL=deepseek-v4-flash
```

Verify the model id against the DeepSeek API docs before relying on it. A wrong
id is not fatal: the request fails, DeepSeek is skipped, and the error appears in
the `/auto` header while local guards still run.

DeepSeek output is treated as advisory. It cannot bypass local guards. The bot
expects strict JSON decisions:

```json
{
  "decisions": [
    {
      "address": "0x...",
      "action": "skip",
      "score": 0,
      "reason": "short reason",
      "maxSpendEth": 0.003,
      "tpPct": 8,
      "slPct": 10
    }
  ]
}
```

## Runtime Flow

```text
/auto
fetch current /screener candidates
fetch GMGN token details
apply hard local guards
ask DeepSeek when key exists
reply SKIP / WATCH / WOULD ENTER
```

No transaction is sent by `/auto`.

## Local Guards

The feature checks:

- open position limit
- native balance reserve
- liquidity
- volume
- KOL count
- total fee
- market cap min/max
- price move size
- top 10 holder concentration
- bundler rate
- bot-degen rate
- creator closed flag

## Deployment Target

Not decided yet, and nothing is deployed. The checklist below assumes a Linux
VPS, but the current plan is to run the bot on a spare MacBook instead.

If it does land on macOS, the install steps are the easy part (Homebrew instead
of apt, `pm2 startup launchd`). The part that matters is that **a laptop sleeps
and a VPS does not.** The TP/SL watcher polls every 30s and the volume-alert
watcher shares the same process; both stop while the machine is asleep, while
positions stay open on-chain the entire time. A stop-loss that is not polling is
not a stop-loss.

So a laptop host needs `caffeinate -dimsu` (or the equivalent Energy Saver
setting) and the lid kept open, and its TP/SL should still be treated as a
weaker guarantee than a VPS. The macOS steps are not written yet.

## VPS Deployment Checklist

Use a small hot wallet only. Never put the main wallet on a VPS.

```bash
sudo apt update
sudo apt install -y git curl ufw
curl -fsSL https://deb.nodesource.com/setup_lts.x | sudo -E bash -
sudo apt install -y nodejs
sudo npm install -g pm2
```

`gmgn-cli` is a **hard requirement**, not an optional extra. `/auto` cannot run
without it: `/screener` candidates come from `gmgnMarketTrending`, and the risk
metrics (top-10 rate, bundler rate, bot-degen rate, creator flag) come from
`gmgnTokenInfo`. The same binary backs close-zapout and `/tokens` sell. Install
it on the VPS and configure its key before starting the bot:

```bash
# install the gmgn-cli binary onto PATH, then:
gmgn-cli config     # writes credentials into ~/.config/gmgn/
chmod 700 ~/.config/gmgn
```

The bot never reads that key itself — it shells out via `execFile`. If the binary
is missing, `/auto` fails immediately with `gmgn-cli not found`; set
`GMGN_CLI_PATH` when it lives outside `PATH`.

Deploy:

```bash
git clone https://github.com/manurung9/unicrit.git
cd unicrit
npm ci
cp .env.example .env
chmod 600 .env
mkdir -p data
chmod 700 data
```

Secrets:

```bash
nano .env
```

Required:

```env
TELEGRAM_BOT_TOKEN=
TELEGRAM_USER_IDS=
RPC_4663=
RPC_56=
RPC_8453=
```

Recommended:

```env
RELAY_API_KEY=
ACROSS_API_KEY=
ACROSS_INTEGRATOR_ID=
UNISWAP_API_KEY=
DEEPSEEK_API_KEY=
```

Start:

```bash
npm run typecheck
npm run build
pm2 start dist/index.js --name unicrit-bot
pm2 save
pm2 startup
```

Run the compiled output on the VPS. `npm run dev` goes through `tsx`, which
re-transpiles on every restart and keeps the dev toolchain in the hot path.

Logs:

```bash
pm2 status unicrit-bot
pm2 logs unicrit-bot
```

Backups:

```bash
tar -czf unicrit-data-backup.tgz data
```

Encrypt the backup before moving it off the VPS.

## Upstream Merge Strategy

Keep custom automation in a separate branch:

```bash
git switch codex/deepseek-auto-screener
git fetch upstream
git merge upstream/main
npm run typecheck
npm run build
pm2 restart unicrit-bot --update-env
```

`scripts/check-upstream.sh` reports whether upstream moved (`--merge` to pull it
in). It compares against upstream's default branch when the local branch has no
counterpart there, which is the normal case for `codex/deepseek-auto-screener`.

Why this branch is easier to keep:

- Most custom code is in `src/auto/` and `src/ai/`.
- `src/bot/bot.ts` only adds one `/auto` command hook.
- `src/index.ts` only adds one command menu entry.
- Env/docs changes are append-only.

If upstream changes `bot.ts`, resolve only the `/auto` command block and import.

## Before Live Auto-Entry

**Live auto-entry is not implemented.** The flags below are placeholders for a
code path that does not exist yet, so flipping them changes nothing. Treat this
section as the checklist to clear *before writing* that path, not as a switch.

Prerequisites, in order:

1. Implement the entry path itself (mint from a `would-enter` decision), gated on
   `AUTO_TRADE_ENABLED=1 && AUTO_TRADE_DRY_RUN=0`.
2. Implement daily max-loss and a cooldown between entries.
3. Observe `/auto` dry-run for at least 1-2 days.
4. No false-positive `WOULD ENTER` on obvious bad tokens.
5. TP/SL stays enrolled after every mint.
6. Close and zapout succeed on the VPS.

Once the path exists, the first live setting should start tiny:

```env
AUTO_TRADE_ENABLED=1
AUTO_TRADE_DRY_RUN=0
AUTO_MAX_SPEND_ETH=0.001
AUTO_MAX_OPEN_POSITIONS=1
```

Only raise size after repeated successful close cycles.
