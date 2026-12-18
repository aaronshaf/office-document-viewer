#!/usr/bin/env python3
"""Tiny directory-based job queue + worker (stdlib only, no sudo).

Layout (QUEUE_DIR, default ~/odv-ml-work/queue):
  pending/ running/ done/ failed/   one `<id>.job` file per job (a bash script)
  backlog/                          prioritised job specs; the idle hook feeds pending/ from here (see below)
  logs/<id>.log   meta/<id>.json    all attempts' output; state (attempts, pid, exit codes); meta/<id>.exit = exit code

A job file may start with header comments (all optional):
  # name: foo      # cpu: 2       # gpu: 0|1      # net: 0|1 (arXiv fetchers: one at a time)
  # mem_gb: 4      # (default 1) the job runs in a systemd scope with MemoryMax=mem_gb, MemorySwapMax=0,
                   #  CPUQuota=cpu*100%; sum(mem_gb) of running jobs <= ODVQ_MEM_GB and MemAvailable must cover it
  # retries: 1     # timeout: 7200 (s)           # prio: 50 (lower first)   # cwd: /path
  # disk_gb: 20    # refuse to start if free disk afterwards would be < ODVQ_MIN_FREE_GB
  # repeat: 86400  # (backlog only) re-enqueue at most every N seconds instead of consuming the item

Limits (env, defaults): ODVQ_CPU=6 cpus, ODVQ_GPU=1, net<=1, ODVQ_MEM_GB=24 (sum of declared mem_gb), ODVQ_MAX_JOBS=3,
ODVQ_MIN_FREE_GB=150 (disk), ODVQ_MAX_LOG_GB=2, ODVQ_MIN_AVAIL_GB=1.5 (MemAvailable headroom kept after a start),
ODVQ_IDLE_S=900 (idle hook), ODVQ_NO_SCOPE=1 (skip systemd-run, e.g. tests).

Restarts: the worker never kills running jobs when it stops. On start it re-adopts jobs whose pid is alive (their exit code is
read from meta/<id>.exit); a job whose process vanished without an exit code is `lost` and retried (counts as an attempt).
Jobs must be resumable anyway. Idle hook: when pending/ and running/ have been empty for ODVQ_IDLE_S seconds the worker moves
the next backlog item (lowest `prio`, then name) into pending/; items with `# repeat: N` stay in backlog/ and are re-enqueued
at most every N seconds (state in backlog/.last/).
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path

QUEUE = Path(os.environ.get("ODVQ_DIR", Path.home() / "odv-ml-work" / "queue"))
CPU = int(os.environ.get("ODVQ_CPU", 6))
GPU = int(os.environ.get("ODVQ_GPU", 1))
MAX_JOBS = int(os.environ.get("ODVQ_MAX_JOBS", 3))
MEM_GB = float(os.environ.get("ODVQ_MEM_GB", 24))
MIN_AVAIL_GB = float(os.environ.get("ODVQ_MIN_AVAIL_GB", 1.5))
MIN_FREE_GB = float(os.environ.get("ODVQ_MIN_FREE_GB", 150))
MAX_LOG_GB = float(os.environ.get("ODVQ_MAX_LOG_GB", 2))
IDLE_S = float(os.environ.get("ODVQ_IDLE_S", 900))
USE_SCOPE = os.environ.get("ODVQ_NO_SCOPE") != "1" and shutil.which("systemd-run") is not None
STATES = ("pending", "running", "done", "failed")
HDR = re.compile(r"^#\s*(name|cpu|gpu|net|retries|timeout|prio|cwd|disk_gb|mem_gb|repeat):\s*(.+?)\s*$")
FLOATS = ("disk_gb", "mem_gb")


def init() -> None:
    for d in (*STATES, "logs", "meta", "backlog", "backlog/.last"):
        (QUEUE / d).mkdir(parents=True, exist_ok=True)


def header(path: Path) -> dict:
    h = {"cpu": 1, "gpu": 0, "net": 0, "retries": 1, "timeout": 7200, "prio": 50, "cwd": str(Path.home()), "disk_gb": 0,
         "mem_gb": 1.0, "repeat": 0}
    for line in path.read_text().splitlines()[:30]:
        m = HDR.match(line)
        if m:
            k, v = m.groups()
            h[k] = v if k in ("name", "cwd") else float(v) if k in FLOATS else int(v)
    return h


def meta_path(jid: str) -> Path:
    return QUEUE / "meta" / f"{jid}.json"


def load_meta(jid: str) -> dict:
    p = meta_path(jid)
    return json.loads(p.read_text()) if p.is_file() else {"attempts": 0, "exits": []}


def save_meta(jid: str, m: dict) -> None:
    tmp = meta_path(jid).with_suffix(".tmp")
    tmp.write_text(json.dumps(m))
    tmp.replace(meta_path(jid))


def jobs(state: str) -> list[Path]:
    return sorted((QUEUE / state).glob("*.job"))


def free_gb() -> float:
    return shutil.disk_usage(QUEUE).free / 2**30


def avail_gb() -> float:
    for line in open("/proc/meminfo"):
        if line.startswith("MemAvailable:"):
            return int(line.split()[1]) / 2**20
    return 1e9


def log_gb() -> float:
    return sum(f.stat().st_size for f in (QUEUE / "logs").glob("*")) / 2**30


def alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def pgid_kill(pid: int, sig: int) -> None:
    try:
        os.killpg(pid, sig)  # a job is its own session leader: pgid == pid
    except OSError:
        pass


def log(msg: str) -> None:
    print(time.strftime("%F %T"), msg, flush=True)


def enqueue(src: str, name: str | None, extra: list[str], dest: str = "pending") -> str:
    init()
    body = Path(src).read_text() if src != "-" else sys.stdin.read()
    if extra:
        body = "\n".join(extra) + "\n" + body
    if not body.startswith("#!"):
        body = "#!/usr/bin/env bash\nset -euo pipefail\n" + body
    jid = f"{int(time.time())}-{re.sub(r'[^A-Za-z0-9_.-]', '_', name or Path(src).stem or 'job')}"
    p = QUEUE / dest / f"{jid}.job"
    tmp = p.with_suffix(".tmp")
    tmp.write_text(body)
    tmp.replace(p)
    return jid


def find(jid: str) -> tuple[str, Path] | None:
    for s in STATES:
        for p in (QUEUE / s).glob(f"*{jid}*.job"):
            return s, p
    return None


def worker_pid() -> int | None:
    try:
        pid = int((QUEUE / "worker.pid").read_text())
        return pid if alive(pid) else None
    except (OSError, ValueError):
        return None


def cmd_status() -> None:
    init()
    print(f"queue {QUEUE}  free disk {free_gb():.0f} GB  MemAvailable {avail_gb():.1f} GB  logs {log_gb():.2f} GB  "
          f"worker {'UP' if worker_pid() else 'DOWN'}")
    print("  ".join([f"{s}={len(jobs(s))}" for s in STATES] + [f"backlog={len(list((QUEUE / 'backlog').glob('*.job')))}"]))
    for p in jobs("running"):
        m, h = load_meta(p.stem), header(p)
        print(f"  RUN  {p.stem}  pid={m.get('pid')} {int(time.time() - m.get('started', time.time()))}s attempt={m.get('attempts')} "
              f"cpu={h['cpu']} mem={h['mem_gb']:g}G gpu={h['gpu']}")
    for p in jobs("pending")[:15]:
        h = header(p)
        print(f"  PEND {p.stem}  cpu={h['cpu']} mem={h['mem_gb']:g}G gpu={h['gpu']} prio={h['prio']}")
    for p in jobs("failed")[-5:]:
        print(f"  FAIL {p.stem}  exits={load_meta(p.stem).get('exits')}")
    for p in sorted((QUEUE / "backlog").glob("*.job"))[:8]:
        print(f"  BACKLOG {p.stem}  prio={header(p)['prio']}" + (f" repeat={header(p)['repeat']}s" if header(p)["repeat"] else ""))


def cmd_cancel(jid: str) -> None:
    r = find(jid)
    if not r:
        sys.exit(f"no job matching {jid}")
    s, p = r
    if s == "pending":
        p.unlink()
        print("removed pending", p.stem)
    elif s == "running":
        m = load_meta(p.stem)
        m["cancelled"] = True
        save_meta(p.stem, m)
        pgid_kill(m["pid"], signal.SIGTERM)
        print("terminating", p.stem, "(moves to failed/ as cancelled)")
    else:
        print(f"already {s}")


def finish(jid: str, path: Path, h: dict, code: int, running: dict, reason: str = "") -> None:
    m = load_meta(jid)
    m["exits"].append(reason or code)
    m.pop("pid", None)
    cancelled = bool(m.get("cancelled"))
    if code == 0:
        dest = "done"
    elif cancelled:
        dest = "failed"
    elif m["attempts"] <= h["retries"]:
        dest = "pending"
    else:
        dest = "failed"
    save_meta(jid, m)
    if path.exists():
        path.replace(QUEUE / dest / path.name)
    running.pop(jid, None)
    log(f"{jid}: exit {reason or code} -> {dest}")


class Job:
    """A running job: our own Popen child, or an adopted pid from a previous worker."""

    def __init__(self, path: Path, h: dict, pid: int, proc: subprocess.Popen | None, t0: float):
        self.path, self.h, self.pid, self.proc, self.t0 = path, h, pid, proc, t0

    def poll(self) -> int | None:
        jid = self.path.stem
        if self.proc is not None:
            rc = self.proc.poll()
            if rc is None:
                return None
        elif alive(self.pid):
            return None
        ef = QUEUE / "meta" / f"{jid}.exit"
        try:
            return int(ef.read_text())
        except (OSError, ValueError):
            return 137 if self.proc is None else (self.proc.returncode or 1)  # killed before the wrapper wrote it


def adopt(running: dict) -> None:
    for p in jobs("running"):
        m = load_meta(p.stem)
        pid = m.get("pid")
        if pid and (alive(pid) or (QUEUE / "meta" / f"{p.stem}.exit").exists()):
            running[p.stem] = Job(p, header(p), pid, None, m.get("started", time.time()))
            log(f"adopted {p.stem} pid={pid}")
        else:
            m["attempts"] = m.get("attempts", 1)
            save_meta(p.stem, m)
            finish(p.stem, p, header(p), 1, {}, "lost")


def launch(p: Path, h: dict, running: dict) -> None:
    jid = p.stem
    rp = QUEUE / "running" / p.name
    p.replace(rp)
    m = load_meta(jid)
    m["attempts"] += 1
    m.pop("cancelled", None)
    ef = QUEUE / "meta" / f"{jid}.exit"
    ef.unlink(missing_ok=True)
    lf = open(QUEUE / "logs" / f"{jid}.log", "ab")
    lf.write(f"\n=== attempt {m['attempts']} {time.ctime()} mem={h['mem_gb']:g}G cpu={h['cpu']} ===\n".encode())
    lf.flush()
    path = ":".join([str(Path.home() / ".local/bin"), str(Path.home() / ".bun/bin"), os.environ.get("PATH", "")])
    env = dict(os.environ, PATH=path, ODVQ_JOB=jid, OMP_NUM_THREADS=str(h["cpu"]), MKL_NUM_THREADS=str(h["cpu"]),
               OPENBLAS_NUM_THREADS=str(h["cpu"]), CUDA_VISIBLE_DEVICES=os.environ.get("CUDA_VISIBLE_DEVICES", "0") if h["gpu"] else "")
    inner = ["bash", "-c", 'bash "$1"; echo $? > "$2"', "_", str(rp), str(ef)]
    cmd = inner
    if USE_SCOPE:
        cmd = ["systemd-run", "--user", "--scope", "--quiet", "-p", f"MemoryMax={max(0.25, h['mem_gb']):g}G", "-p", "MemorySwapMax=0",
               "-p", f"CPUQuota={int(h['cpu']) * 100}%", *inner]
    proc = subprocess.Popen(cmd, cwd=h["cwd"], stdout=lf, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                            start_new_session=True, env=env)
    m.update(pid=proc.pid, started=time.time())
    save_meta(jid, m)
    running[jid] = Job(rp, h, proc.pid, proc, time.time())
    log(f"start {jid} pid={proc.pid} cpu={h['cpu']} mem={h['mem_gb']:g}G gpu={h['gpu']}")


def idle_hook(idle_since: list) -> None:
    bl = QUEUE / "backlog"
    now = time.time()
    for p in sorted(bl.glob("*.job"), key=lambda q: (header(q)["prio"], q.name)):
        h = header(p)
        last = bl / ".last" / p.stem
        if h["repeat"]:
            if last.exists() and now - float(last.read_text()) < h["repeat"]:
                continue
            last.write_text(str(now))
            jid = enqueue(str(p), p.stem, [])
        else:
            jid = enqueue(str(p), p.stem, [])
            p.unlink()
        log(f"idle {int(now - idle_since[0])}s: backlog -> pending {jid}")
        idle_since[0] = now
        return


def worker() -> None:
    init()
    if worker_pid() and worker_pid() != os.getpid():
        sys.exit("worker already running")
    (QUEUE / "worker.pid").write_text(str(os.getpid()))
    running: dict[str, Job] = {}
    adopt(running)
    stop = {"v": False}
    signal.signal(signal.SIGTERM, lambda *_: stop.update(v=True))
    signal.signal(signal.SIGINT, lambda *_: stop.update(v=True))
    log(f"worker up pid={os.getpid()} cpu<={CPU} gpu<={GPU} jobs<={MAX_JOBS} mem<={MEM_GB:g}G scope={USE_SCOPE}")
    idle_since = [time.time()]
    while not stop["v"]:
        for jid, j in list(running.items()):
            rc = j.poll()
            if rc is None and time.time() - j.t0 > j.h["timeout"]:
                pgid_kill(j.pid, signal.SIGKILL)
                time.sleep(1)
                (QUEUE / "meta" / f"{jid}.exit").write_text("124")
                finish(jid, j.path, j.h, 124, running, "timeout")
            elif rc is not None:
                finish(jid, j.path, j.h, rc, running)
        if free_gb() < MIN_FREE_GB or log_gb() > MAX_LOG_GB:
            if int(time.time()) % 300 < 5:
                log(f"paused: free {free_gb():.0f} GB / logs {log_gb():.2f} GB over limit")
        else:
            for p in sorted(jobs("pending"), key=lambda q: (header(q)["prio"], q.name)):
                if len(running) >= MAX_JOBS:
                    break
                h = header(p)
                c = sum(j.h["cpu"] for j in running.values())
                g = sum(j.h["gpu"] for j in running.values())
                n = sum(j.h["net"] for j in running.values())
                mem = sum(j.h["mem_gb"] for j in running.values())
                if c + min(h["cpu"], CPU) > CPU or g + h["gpu"] > GPU or n + h["net"] > 1:
                    continue
                if mem + h["mem_gb"] > MEM_GB or avail_gb() - h["mem_gb"] < MIN_AVAIL_GB:
                    continue
                if h["disk_gb"] and free_gb() - h["disk_gb"] < MIN_FREE_GB:
                    continue
                launch(p, h, running)
        if jobs("pending") or running:
            idle_since[0] = time.time()
        elif time.time() - idle_since[0] >= IDLE_S:
            idle_hook(idle_since)
        time.sleep(3)
    log("worker stopping; running jobs keep running and are re-adopted by the next worker")
    (QUEUE / "worker.pid").unlink(missing_ok=True)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    e = sub.add_parser("enqueue")
    e.add_argument("file", help="job script, or - for stdin")
    e.add_argument("--name")
    e.add_argument("--header", action="append", default=[], help="e.g. '# cpu: 4'")
    e.add_argument("--backlog", action="store_true", help="put into backlog/ (idle hook) instead of pending/")
    sub.add_parser("status")
    c = sub.add_parser("cancel")
    c.add_argument("id")
    lg = sub.add_parser("log")
    lg.add_argument("id")
    sub.add_parser("worker")
    a = ap.parse_args()
    if a.cmd == "enqueue":
        print(enqueue(a.file, a.name, a.header, "backlog" if a.backlog else "pending"))
    elif a.cmd == "status":
        cmd_status()
    elif a.cmd == "cancel":
        cmd_cancel(a.id)
    elif a.cmd == "log":
        r = find(a.id)
        os.execvp("tail", ["tail", "-n", "60", str(QUEUE / "logs" / f"{r[1].stem if r else a.id}.log")])
    else:
        worker()


if __name__ == "__main__":
    main()
