import fcntl
import pathlib
import subprocess
import sys
import tempfile
import unittest


class DeployGate(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = pathlib.Path(folder.name)
        self.checkout = root / "checkout"
        self.state = root / "state"
        self.state.mkdir()
        self.lock = self.state / "lock"
        self.lock.touch()
        self.mode = self.state / "mode"
        self.mode.write_text("single-host\n")
        self.gate = self.state / "gate.py"
        source = pathlib.Path(__file__).resolve().parents[1] / "deploy_gate.py"
        self.gate.write_bytes(source.read_bytes())
        receiver = self.checkout / "scripts" / "deploy_receiver.py"
        receiver.parent.mkdir(parents=True)
        self.accepted = self.checkout / "receiver-input"
        receiver.write_text(
            "import fcntl, pathlib, sys\n"
            "with pathlib.Path({!r}).open('r+') as lock:\n"
            "    try:\n"
            "        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)\n"
            "    except BlockingIOError:\n"
            "        pathlib.Path({!r}).write_text(sys.stdin.read())\n"
            "    else:\n"
            "        raise SystemExit('gate released its lock before the receiver finished')\n"
            .format(str(self.lock), str(self.accepted))
        )

    def invoke(self):
        return subprocess.run([sys.executable, str(self.gate), str(self.checkout)],
                              input='{"ref":"v1.2.3"}', capture_output=True, text=True, timeout=5)

    def test_single_host_passes_the_request_while_holding_the_lock(self):
        result = self.invoke()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.accepted.read_text(), '{"ref":"v1.2.3"}')

    def test_cutover_unknown_and_missing_state_refuse_before_running_the_receiver(self):
        for state in ["cutover\n", "invalid\n", None]:
            with self.subTest(state=state):
                if state is None:
                    self.mode.unlink()
                else:
                    self.mode.write_text(state)
                result = self.invoke()
                self.assertEqual(result.returncode, 1)
                self.assertIn("DEPLOY_BLOCKED", result.stderr)
                self.assertFalse(self.accepted.exists())

    def test_parallel_deploy_or_cutover_cannot_start_the_receiver(self):
        with self.lock.open("r+") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            result = self.invoke()
        self.assertEqual(result.returncode, 1)
        self.assertIn("holds the lock", result.stderr)
        self.assertFalse(self.accepted.exists())
