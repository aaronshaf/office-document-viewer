# Persistent job queue (pika)

A directory-based queue + worker (stdlib Python, no sudo) so the box stays busy without an agent turn. Data lives in
`~/odv-ml-work/queue/` (never committed):

```
pending/ running/ done/ failed/   one <timestamp>-<name>.job (a bash script with optional header comments) per job
backlog/                          prioritised job specs fed to pending/ when the queue has been idle for 15 min
logs/<id>.log  meta/<id>.json     all attempts' output; attempts / exit codes / pid
```

```bash
cd tools/validation/ml/queue
./queue.sh enqueue job.sh --name my-job [--header '# cpu: 4'] [--backlog]   # or `-` for stdin
./queue.sh status            # counts, running jobs (cpu/mem/gpu), pending, last failures, backlog
./queue.sh log <id-or-name>  # tail the log        ./queue.sh cancel <id-or-name>
./queue.sh install           # systemd --user unit odvq.service (enable --now); needs `loginctl enable-linger $USER` once
./queue.sh start|stop        # systemd unit if installed, else a tmux session `odvq`
./queue.sh seed-backlog      # copy ./backlog/*.job into the queue's backlog (existing items kept)
```

Job header (all optional, first 30 lines): `# name, cpu (default 1), mem_gb (default 1), gpu (0|1), net (0|1: arXiv fetchers, one at a time),
retries (1), timeout (7200 s), prio (50, lower first), cwd, disk_gb, repeat (backlog only, seconds)`.

* **Memory is the scarce resource** (the box is RAM/swap-bound, not CPU-bound). A job starts only if `sum(mem_gb of running) +
  mem_gb <= ODVQ_MEM_GB` (24) and `MemAvailable - mem_gb >= ODVQ_MIN_AVAIL_GB` (1.5). Each job runs in its own
  `systemd-run --user --scope -p MemoryMax=<mem_gb>G -p MemorySwapMax=0 -p CPUQuota=<cpu*100>%` (kernel-enforced: an over-budget
  job is OOM-killed inside its scope, not the machine) and with `OMP_NUM_THREADS=cpu`. Other limits: cpu <= 6, gpu <= 1, <= 3 jobs,
  free disk >= 150 GB, log dir <= 2 GB, per-job timeout (process group killed). All overridable via `ODVQ_*` env (see `odvq.py`).
* **Restarts do not kill jobs.** The worker wraps each job to write `meta/<id>.exit`; a new worker re-adopts live jobs and finishes
  them from the exit file. A job whose process vanished without an exit file is `lost` and retried. Retry up to `retries`, then `failed/`.
* **Idle hook.** After 15 min with nothing pending or running the worker moves the lowest-`prio` backlog item into `pending/`
  (`# repeat: N` items stay in the backlog and re-enqueue at most every N s). Seeded: `10-nightly-retrain` (canonical recipe B on the
  current corpus, skipped when the corpus is unchanged), `20-seed-repeat-best` (next unused seed 101, 102, ... of recipe B),
  `30-fetch-next-arxiv-slice` (<= 150 new permissive arXiv papers with the batch-3 plan + the same acceptance bar, features dumped to
  `~/odv-ml-work/ablate/latex-sliceN.jsonl`, committed manifest untouched). They read `~/odv-ml-work/current.env`
  (`COMBINED`, `SPLIT_VERSION`, `DATASET_VERSION`, `ODV_REPO`): whoever lands a new splits-vN updates it.
* **Leaderboard**: `~/odv-ml-work/leaderboard.jsonl`, append-only, one row per evaluated model (dataset version, split version, seed,
  VAL and TEST macro-F1, heading F1, per-class F1). `uv run python leaderboard.py add RUN_DIR --dataset-version corpus-vN` /
  `show`. Compare rows only within one splitVersion.
* **After a reboot**: with lingering (`loginctl show-user $USER | grep Linger=yes`) `odvq.service` comes back by itself and
  re-adopts / retries. Without lingering run `./queue.sh start` (tmux fallback) from a login session.

Tests: `python3 -m unittest test_odvq` (about 70 s: starts real workers on a temp queue).
