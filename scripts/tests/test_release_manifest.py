"""Exercise every release stage with in-memory Git, GitHub and registry responses."""

import copy
import hashlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest
from unittest.mock import patch
import zipfile

from helpers import load, SCRIPTS

release = load("release_manifest")
COMMIT = "a" * 40
MODULES = {"rami-levy-mcp": "b" * 40, "shufersal-cart": "c" * 40}
TAG = "v1.2.3"
REPO = "example/grocery-mcp"


def encode(value):
    return json.dumps(value, indent=2).encode()


def digest(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


def image(target):
    return "ghcr.io/example/grocery-mcp-" + target


def candidate(target):
    return f"{image(target)}:sha-{COMMIT}"


class Release(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.output = root / "output"
        original = Path.cwd()
        os.chdir(root)
        self.addCleanup(os.chdir, original)
        env = patch.dict(os.environ, {
            "GITHUB_EVENT_NAME": "push", "GITHUB_REF_TYPE": "tag", "GITHUB_REF": "refs/tags/" + TAG,
            "GITHUB_REF_NAME": TAG, "GITHUB_SHA": COMMIT, "GITHUB_REPOSITORY": REPO,
            "GITHUB_OUTPUT": str(self.output),
        }, clear=True)
        env.start()
        self.addCleanup(env.stop)
        run = patch.object(release.subprocess, "run", side_effect=self.cli)
        run.start()
        self.addCleanup(run.stop)
        self.package = {"version": "1.2.3"}
        self.migrations = b"export const MIGRATIONS = [\n  {\n    version: 1,\n  },\n  {\n    version: 2,\n  },\n];"
        self.submodule_mode = "160000"
        self.main = {"id": 42, "run_attempt": 2, "event": "push", "status": "completed",
                     "conclusion": "success", "head_sha": COMMIT, "head_branch": "main",
                     "path": ".github/workflows/images.yml", "repository": {"id": 9, "full_name": REPO},
                     "head_repository": {"id": 9, "full_name": REPO}}
        self.runs = [self.main]
        self.remote = {"type": "commit", "sha": COMMIT}
        self.annotated = True
        self.files = {}
        self.configs = {}
        self.artifacts = []
        self.downloads = {}
        self.copies = []
        self.releases = []
        self.error = None
        for target in release.TARGETS:
            descriptors = []
            for arch in ("amd64", "arm64"):
                config = {"os": "linux", "architecture": arch, "config": {
                    "Labels": {"org.opencontainers.image.revision": COMMIT,
                               "org.opencontainers.image.source": f"https://github.com/{REPO}",
                               "io.grocery-mcp.target": target},
                    "Env": ["GROCERY_COMMIT=" + COMMIT, "GROCERY_UPSTREAM_RAMI_LEVY=" + "b" * 40,
                            "GROCERY_UPSTREAM_SHUFERSAL=" + "c" * 40, "UNRELATED=private"]}}
                raw = encode({"schemaVersion": 2, "mediaType": release.MANIFEST,
                              "config": {"digest": digest(encode(config))}})
                ref = image(target) + "@" + digest(raw)
                self.files[ref] = raw
                self.configs[ref] = config
                descriptors.append({"digest": digest(raw), "mediaType": release.MANIFEST,
                                    "platform": {"os": "linux", "architecture": arch}})
            descriptors.append({
                "digest": digest(b"attestation"), "mediaType": release.MANIFEST,
                "platform": {"os": "unknown", "architecture": "unknown"},
                "annotations": {"vnd.docker.reference.type": "attestation-manifest",
                                "vnd.docker.reference.digest": descriptors[1]["digest"]}})
            raw = encode({"schemaVersion": 2, "mediaType": release.INDEX, "manifests": descriptors})
            self.files[candidate(target)] = self.files[image(target) + "@" + digest(raw)] = raw
            self.record(target, digest(raw))

    def record(self, target, index_digest):
        data = io.BytesIO()
        with zipfile.ZipFile(data, "w") as archive:
            archive.writestr("candidate.txt", f"{COMMIT} {target} {index_digest}\n")
        number = len(self.artifacts) + 1
        self.downloads[f"actions/artifacts/{number}/zip"] = data.getvalue()
        self.artifacts.append({"name": f"candidate-{target}-2", "id": number, "expired": False,
                               "size_in_bytes": len(data.getvalue()), "digest": digest(data.getvalue()),
                               "workflow_run": {"id": 42, "head_sha": COMMIT, "head_branch": "main",
                                                "repository_id": 9, "head_repository_id": 9}})

    def github(self, endpoint):
        if endpoint == f"git/ref/tags/{TAG}":
            return encode({"object": {"type": "tag", "sha": "d" * 40} if self.annotated else self.remote})
        if endpoint == "git/tags/" + "d" * 40:
            return encode({"object": self.remote})
        if endpoint == f"actions/workflows/images.yml/runs?branch=main&head_sha={COMMIT}&per_page=100":
            return encode({"workflow_runs": self.runs})
        if endpoint == "actions/runs/42/artifacts?per_page=100":
            return encode({"artifacts": self.artifacts})
        return self.downloads[endpoint]

    def cli(self, args, **kwargs):
        def ok(data=b""):
            return subprocess.CompletedProcess(args, 0, data, b"")

        if args == ("git", "rev-parse", "HEAD"):
            return ok(COMMIT.encode())
        if args == ("git", "show", f"{COMMIT}:server/package.json"):
            return ok(encode(self.package))
        if args == ("git", "show", f"{COMMIT}:server/src/db/migrations.js"):
            return ok(self.migrations)
        if args[:3] == ("git", "ls-tree", COMMIT):
            pin = MODULES[args[3].split("/")[1]]
            return ok(f"{self.submodule_mode} commit {pin}\t{args[3]}\n".encode())
        if args[:2] == ("gh", "api"):
            self.assertTrue(args[2].startswith(f"repos/{REPO}/"))
            return ok(self.github(args[2].removeprefix(f"repos/{REPO}/")))
        if args[:3] == ("gh", "release", "create"):
            self.releases.append(args)
            return ok()
        self.assertEqual(args[:3], ("docker", "buildx", "imagetools"))
        ref = args[-1]
        if args[3:5] == ("inspect", "--raw"):
            if ref in self.files:
                return ok(self.files[ref])
            return subprocess.CompletedProcess(args, 1, b"", self.error or f"ERROR: {ref}: not found\n".encode())
        if args[3:6] == ("inspect", "--format", "{{json .Image}}"):
            return ok(encode(self.configs[ref]))
        self.assertEqual(args[3:5], ("create", "-t"))
        self.assertRegex(ref, r"@sha256:[0-9a-f]{64}$")
        self.copies.append((args[5], ref))
        self.files[args[5]] = self.files[ref]
        return ok()

    def verify(self):
        release.main("verify")
        content = self.output.read_text().strip()
        self.assertTrue(content.startswith("manifest="))
        os.environ["VERIFIED_MANIFEST"] = content.removeprefix("manifest=")
        return json.loads(os.environ["VERIFIED_MANIFEST"])

    def test_publishes_only_verified_digests_and_public_metadata(self):
        release.main("check")
        manifest = self.verify()
        self.assertFalse(self.copies or self.releases)
        release.main("retag")
        self.assertEqual(len(self.copies), 4)
        self.assertFalse(self.releases)
        release.main("retag")
        self.assertEqual(len(self.copies), 4)
        release.main("release")
        self.assertEqual(len(self.releases), 1)
        args = self.releases[0]
        self.assertEqual(args[3:5], (TAG, "release-manifest.json"))
        self.assertIn("--verify-tag", args)
        self.assertIn("separate verification", args[-1])
        content = Path(args[4]).read_text()
        self.assertNotIn("private", content)
        self.assertEqual(json.loads(content), manifest)
        self.assertEqual({k: v for k, v in manifest.items() if k != "images"},
                         {"tag": TAG, "version": "1.2.3", "commit": COMMIT,
                          "submodules": MODULES, "schemaVersion": 2})
        self.assertEqual(set(manifest["images"]), {"grocery", "rami-levy", "shufersal", "tunnel"})
        for target, item in manifest["images"].items():
            raw = self.files[candidate(target)]
            self.assertEqual(item, {"name": image(target), "digest": digest(raw), "platforms": {
                f"linux/{d['platform']['architecture']}": d["digest"]
                for d in json.loads(raw)["manifests"][:2]}})
            self.assertIn((image(target) + ":1.2.3", image(target) + "@" + digest(raw)), self.copies)

    def test_rejects_invalid_trigger_checkout_package_gitlink_or_migration(self):
        for key, value in [("GITHUB_EVENT_NAME", "pull_request"), ("GITHUB_EVENT_NAME", "workflow_dispatch"),
                           ("GITHUB_REF_TYPE", "branch"), ("GITHUB_REF_NAME", "v1.2.3-pre"),
                           ("GITHUB_REF", "refs/heads/v1.2.3"), ("GITHUB_SHA", COMMIT[:7]),
                           ("GITHUB_SHA", "f" * 40)]:
            with self.subTest(key=key, value=value), patch.dict(os.environ, {key: value}):
                with self.assertRaises(ValueError):
                    release.main("check")
        for version in ("1.2.3-beta", "01.2.3", "1.2", "1.2.3/build"):
            ref = {"GITHUB_REF": "refs/tags/v" + version, "GITHUB_REF_NAME": "v" + version}
            with patch.dict(os.environ, ref), patch.dict(self.package, version=version), self.assertRaises(ValueError):
                release.main("check")
        with patch.dict(self.package, version="1.2.4"), self.assertRaises(ValueError):
            release.main("check")
        self.submodule_mode = "100644"
        with self.assertRaises(ValueError):
            release.main("check")
        self.submodule_mode = "160000"
        self.migrations = self.migrations.replace(b"version: 2", b"version: 3")
        with self.assertRaises(ValueError):
            release.main("check")

    def test_lightweight_tag_and_manual_main_build_are_supported(self):
        self.main["event"] = "workflow_dispatch"
        self.annotated = False
        self.verify()

    def test_waits_for_a_running_candidate_and_rejects_a_new_attempt_during_verification(self):
        self.main.update(status="in_progress", conclusion=None)
        with patch.object(release.time, "sleep", side_effect=lambda _: self.main.update(
                status="completed", conclusion="success")) as sleep:
            release.main("verify")
        sleep.assert_called_once_with(20)
        self.output.unlink()
        with patch.object(release, "main_run", side_effect=[self.main, dict(self.main, run_attempt=3)]):
            with self.assertRaises(ValueError):
                release.main("verify")
        self.assertFalse(self.output.exists())

    def test_rejects_missing_failed_cancelled_and_unrelated_main_runs(self):
        for change in [{"event": "pull_request"}, {"head_repository": {"full_name": "other/project"}},
                       {"head_sha": "a" * 39 + "f"}, {"head_branch": "feature"}, {"path": "other.yml"},
                       {"conclusion": "failure"}, {"conclusion": "cancelled"}, {"conclusion": "skipped"}]:
            with self.subTest(change=change), patch.dict(self.main, change), self.assertRaises(ValueError):
                release.main("verify")
        self.runs = [dict(self.main, id=1), dict(self.main, conclusion="cancelled")]
        with self.assertRaises(ValueError):
            release.main("verify")
        self.runs = []
        with self.assertRaises(ValueError):
            release.main("verify")
        self.assertFalse(self.output.exists())

    def test_rejects_untrusted_or_incomplete_artifacts(self):
        last = self.artifacts[-1]
        for change in [{"name": "candidate-tunnel-1"}, {"expired": True}, {"digest": digest(b"other")},
                       {"workflow_run": dict(last["workflow_run"], head_repository_id=15)},
                       {"workflow_run": dict(last["workflow_run"], head_sha="f" * 40)},
                       {"workflow_run": dict(last["workflow_run"], id=41)}]:
            with self.subTest(change=change), patch.dict(last, change), self.assertRaises(ValueError):
                release.main("verify")
        self.artifacts.append(last)
        with self.assertRaises(ValueError):
            release.main("verify")
        self.artifacts = []
        with self.assertRaises(ValueError):
            release.main("verify")
        self.assertFalse(self.output.exists())

    def test_duplicate_missing_aliased_or_unexpected_platforms_and_false_attestations(self):
        index = json.loads(self.files[candidate("grocery")])
        amd, arm, proof = index["manifests"]
        for entries in [[amd, arm, amd], [arm], [amd, dict(arm, digest=amd["digest"])],
                        [amd, dict(arm, platform=dict(arm["platform"], variant="v7"))],
                        [amd, arm, dict(proof, annotations={})], [amd, arm, dict(proof, platform=amd["platform"])],
                        [amd, arm, dict(proof, annotations=dict(proof["annotations"],
                                                              **{"vnd.docker.reference.digest": digest(b"orphan")}))],
                        [amd, dict(arm, digest="sha256:abc")]]:
            with self.subTest(entries=entries), self.assertRaises(ValueError):
                release.platforms(dict(index, manifests=entries))

    def test_registry_digest_or_revision_mismatch_never_reaches_writes(self):
        for ref in [candidate("grocery"), next(iter(self.configs))]:
            with patch.dict(self.files, {ref: self.files[ref] + b" "}), self.assertRaises(ValueError):
                release.main("verify")
        config = next(iter(self.configs.values()))["config"]
        for key in config["Labels"]:
            with patch.dict(config["Labels"], {key: "wrong"}), self.assertRaises(ValueError):
                release.main("verify")
        with patch.dict(config, Env=config["Env"][1:]), self.assertRaises(ValueError):
            release.main("verify")
        self.files.pop(candidate("grocery"))
        self.files[image("grocery") + ":sha-" + COMMIT[:7]] = b"other"
        with self.assertRaises(ValueError):
            release.main("verify")
        self.assertFalse(self.output.exists() or self.copies or self.releases)

    def test_conflicting_last_target_and_registry_errors_fail_before_any_change(self):
        self.verify()
        for error in [b"ERROR: forbidden", b"ERROR: token not found", b"ERROR: timeout"]:
            self.error = error
            with self.assertRaises(ValueError):
                release.main("retag")
        self.error = None
        self.files[image("tunnel") + ":1.2.3"] = b"different"
        with self.assertRaises(ValueError):
            release.main("retag")
        self.assertFalse(self.copies or self.releases)

    def test_disappearing_version_or_failed_copy_stops_promotion(self):
        manifest = self.verify()
        version = image("grocery") + ":1.2.3"
        self.files[version] = self.files[candidate("grocery")]
        with patch.object(release, "check_remote_tag", side_effect=lambda *_: self.files.pop(version)):
            with self.assertRaises(ValueError):
                release.promote(REPO, manifest, manifest["images"])
        with patch.object(release, "command", side_effect=subprocess.CalledProcessError(1, "docker")):
            with patch.object(release, "check_remote_tag"), self.assertRaises(subprocess.CalledProcessError):
                release.promote(REPO, manifest, manifest["images"])
        self.assertFalse(self.copies or self.releases)

    def test_moved_source_tag_changed_approval_or_changed_destination_blocks_publication(self):
        manifest = self.verify()
        with patch.dict(self.remote, sha="e" * 40), self.assertRaises(ValueError):
            release.main("retag")
        changed = copy.deepcopy(manifest)
        changed["images"]["shufersal"]["platforms"]["linux/arm64"] = digest(b"different")
        with patch.dict(os.environ, VERIFIED_MANIFEST=json.dumps(changed)), self.assertRaises(ValueError):
            release.main("retag")
        self.assertFalse(self.copies)
        release.main("retag")
        with patch.dict(self.remote, sha="e" * 40), self.assertRaises(ValueError):
            release.main("release")
        self.files[image("tunnel") + ":1.2.3"] += b" "
        with self.assertRaises(ValueError):
            release.main("release")
        self.assertFalse(self.releases)


class Workflow(unittest.TestCase):
    def test_release_depends_on_all_checks_and_keeps_deploy_trigger_name(self):
        workflows = SCRIPTS.parent / ".github" / "workflows"
        workflow = (workflows / "images.yml").read_text()
        self.assertTrue(workflow.startswith("name: Test and publish images\n"))
        self.assertIn('workflows: ["Test and publish images"]', (workflows / "deploy.yml").read_text())
        self.assertFalse((workflows / "release.yml").exists())
        self.assertIn("scripts/release_manifest.py", workflow)
        self.assertIn("scripts/tests/test_release_manifest.py", workflow)
        self.assertIn("python3 scripts/release_manifest.py check", workflow)
        self.assertIn("npm run coverage", workflow)
        self.assertIn("npm run lint", workflow)
        jobs = dict(re.findall(r"^  (\w+):\n(.*?)(?=^  \w+:\n|\Z)", workflow.split("\njobs:\n")[1], re.M | re.S))
        self.assertIn("github.event_name == 'pull_request'", jobs["image"])
        self.assertIn("push: ${{ github.job == 'publish' }}", jobs["image"])
        self.assertNotIn("write", jobs["image"])
        self.assertIn("github.ref == 'refs/heads/main'", jobs["publish"])
        self.assertIn("git/ref/heads/main", jobs["publish"])
        self.assertIn('if [ "$head" = "$GITHUB_SHA" ]', jobs["publish"])
        self.assertIn("actions: read", jobs["verify"])
        self.assertNotIn("write", jobs["verify"])
        self.assertIn("github.event_name == 'push' && github.ref_type == 'tag'", jobs["verify"])
        self.assertIn("needs: [test, verify]", jobs["retag"])
        self.assertIn("needs: [test, verify, retag]", jobs["release"])
        for job in ["retag", "release"]:
            self.assertIn("if: *release-push", jobs[job])
            self.assertNotIn("always()", jobs[job])
        self.assertEqual(workflow.count("actions: read"), 1)
        self.assertEqual(workflow.count("contents: write"), 1)
        self.assertNotIn("packages: write", jobs["release"])
        for action in re.findall(r"uses: (\S+)", workflow):
            self.assertRegex(action, r"@[0-9a-f]{40}$")
