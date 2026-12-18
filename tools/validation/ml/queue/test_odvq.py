"""Queue smoke tests (stdlib only): header parsing, enqueue, and a real worker run with retry / timeout.

  python3 -m unittest test_odvq     (from tools/validation/ml/queue)
"""
import importlib
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

HERE = Path(__file__).parent


def load(qdir: str):
    os.environ.update(ODVQ_DIR=qdir, ODVQ_MIN_FREE_GB="0", ODVQ_CPU="2", ODVQ_MAX_JOBS="2", ODVQ_NO_SCOPE="1", ODVQ_MIN_AVAIL_GB="0",
                      ODVQ_IDLE_S="4")
    sys.path.insert(0, str(HERE))
    import odvq

    return importlib.reload(odvq)


class QueueTests(unittest.TestCase):
    def test_header_and_enqueue(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            q = load(d)
            f = Path(d) / "j.sh"
            f.write_text("# cpu: 2\n# gpu: 1\n# retries: 3\n# timeout: 9\necho hi\n")
            q.init()
            jid = q.enqueue(str(f), "My Job", [])
            p = Path(d) / "pending" / f"{jid}.job"
            self.assertTrue(p.is_file() and "My_Job" in jid)
            h = q.header(p)
            self.assertEqual((h["cpu"], h["gpu"], h["retries"], h["timeout"]), (2, 1, 3, 9))

    def test_worker_runs_retries_and_times_out(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            q = load(d)
            q.init()
            for name, body in {"ok": "echo fine", "bad": "# retries: 1\nexit 3", "slow": "# timeout: 2\n# retries: 0\nsleep 30"}.items():
                f = Path(d) / f"{name}.sh"
                f.write_text(body + "\n")
                q.enqueue(str(f), name, [])
            w = subprocess.Popen([sys.executable, str(HERE / "odvq.py"), "worker"], env=dict(os.environ), stdout=subprocess.DEVNULL)
            try:
                end = time.time() + 40
                while time.time() < end and any((Path(d) / s).glob("*.job") for s in ("pending", "running")):
                    time.sleep(1)
            finally:
                w.terminate()
                w.wait(10)
            done = [p.name for p in (Path(d) / "done").glob("*.job")]
            failed = sorted(p.name.split("-", 1)[1] for p in (Path(d) / "failed").glob("*.job"))
            self.assertEqual(len(done), 1)
            self.assertEqual(failed, ["bad.job", "slow.job"])
            bad = next(p.stem for p in (Path(d) / "failed").glob("*bad.job"))
            self.assertEqual(q.load_meta(bad)["attempts"], 2)

    def test_idle_hook_and_scope(self) -> None:
        """An idle worker moves the next backlog item into pending/ and runs it; repeat items stay in backlog/."""
        with tempfile.TemporaryDirectory() as d:
            q = load(d)
            q.init()
            (Path(d) / "backlog" / "a.job").write_text("# prio: 1\necho once\n")
            (Path(d) / "backlog" / "b.job").write_text("# prio: 2\n# repeat: 100000\necho rep\n")
            w = subprocess.Popen([sys.executable, str(HERE / "odvq.py"), "worker"], env=dict(os.environ), stdout=subprocess.DEVNULL)
            try:
                end = time.time() + 40
                while time.time() < end and len(list((Path(d) / "done").glob("*.job"))) < 2:
                    time.sleep(1)
            finally:
                w.terminate()
                w.wait(10)
            self.assertEqual(sorted(p.name.split("-", 1)[1] for p in (Path(d) / "done").glob("*.job")), ["a.job", "b.job"])
            self.assertFalse((Path(d) / "backlog" / "a.job").exists())  # consumed
            self.assertTrue((Path(d) / "backlog" / "b.job").exists())  # repeat item stays

    def test_memory_budget_blocks_start(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            q = load(d)
            f = Path(d) / "big.sh"
            f.write_text("# mem_gb: 99999\necho x\n")
            q.init()
            q.enqueue(str(f), "big", [])
            w = subprocess.Popen([sys.executable, str(HERE / "odvq.py"), "worker"], env=dict(os.environ, ODVQ_MIN_AVAIL_GB="1.5"),
                                 stdout=subprocess.DEVNULL)
            try:
                time.sleep(8)
            finally:
                w.terminate()
                w.wait(10)
            self.assertEqual(len(list((Path(d) / "pending").glob("*.job"))), 1)
            self.assertEqual(len(list((Path(d) / "running").glob("*.job"))), 0)


if __name__ == "__main__":
    unittest.main()
