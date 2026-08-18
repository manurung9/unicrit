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

## DeepSeek

```env
DEEPSEEK_API_KEY=
DEEPSEEK_BASE_URL=https://api.deepseek.com
DEEPSEEK_MODEL=deepseek-v4-flash
```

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

## VPS Deployment Checklist

Use a small hot wallet only. Never put the main wallet on a VPS.

```bash
sudo apt update
sudo apt install -y git curl ufw
curl -fsSL https://deb.nodesource.com/setup_lts.x | sudo -E bash -
sudo apt install -y nodejs
sudo npm install -g pm2
```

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
pm2 start npm --name unicrit-bot -- run dev
pm2 save
pm2 startup
```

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
pm2 restart unicrit-bot --update-env
```

Why this branch is easier to keep:

- Most custom code is in `src/auto/` and `src/ai/`.
- `src/bot/bot.ts` only adds one `/auto` command hook.
- `src/index.ts` only adds one command menu entry.
- Env/docs changes are append-only.

If upstream changes `bot.ts`, resolve only the `/auto` command block and import.

## Before Live Auto-Entry

Do not enable live auto-entry until:

1. `/auto` dry-run has been observed for at least 1-2 days.
2. No false-positive `WOULD ENTER` on obvious bad tokens.
3. TP/SL stays enrolled after every mint.
4. Close and zapout succeed on the VPS.
5. Daily max-loss and cooldown are implemented.

Live setting should start tiny:

```env
AUTO_TRADE_ENABLED=1
AUTO_TRADE_DRY_RUN=0
AUTO_MAX_SPEND_ETH=0.001
AUTO_MAX_OPEN_POSITIONS=1
```

Only raise size after repeated successful close cycles.
