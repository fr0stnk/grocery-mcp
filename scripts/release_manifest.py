"""Verify one main build and promote its digests in separate, scoped CI jobs."""

import hashlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import zipfile

TARGETS = ("grocery", "rami-levy", "shufersal", "tunnel")
PLATFORMS = ("linux/amd64", "linux/arm64")
MODULES = ("rami-levy-mcp", "shufersal-cart")
TAG = re.compile(r"v(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}")
SHA = re.compile("[0-9a-f]{40}")
DIGEST = re.compile("sha256:[0-9a-f]{64}")
INDEX = "application/vnd.oci.image.index.v1+json"
MANIFEST = "application/vnd.oci.image.manifest.v1+json"
BUILDX = ("docker", "buildx", "imagetools")


def require(condition, message):
    if not condition:
        raise ValueError(message)


def sha256(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


def command(*args):
    return subprocess.run(args, check=True, stdout=subprocess.PIPE, timeout=120).stdout


def api(repo, endpoint):
    return json.loads(command("gh", "api", f"repos/{repo}/{endpoint}"))


def source():
    """Read the tag's commit, including gitlinks without a submodule checkout."""
    commit = os.environ["GITHUB_SHA"]
    tag = os.environ["GITHUB_REF_NAME"]
    require(os.environ["GITHUB_EVENT_NAME"] == "push" and os.environ["GITHUB_REF_TYPE"] == "tag"
            and TAG.fullmatch(tag) and os.environ["GITHUB_REF"] == f"refs/tags/{tag}",
            "Expected a vMAJOR.MINOR.PATCH tag push")
    require(SHA.fullmatch(commit) and command("git", "rev-parse", "HEAD").decode().strip() == commit,
            "Checkout must match the full commit")
    package = json.loads(command("git", "show", f"{commit}:server/package.json"))
    require(package["version"] == tag[1:], "Tag must match server/package.json")
    modules = {}
    for name in MODULES:
        path = f"upstream/{name}"
        entry = command("git", "ls-tree", commit, path).decode().split()
        require(len(entry) == 4 and entry[:2] == ["160000", "commit"]
                and SHA.fullmatch(entry[2]) and entry[3] == path, f"Invalid gitlink for {name}")
        modules[name] = entry[2]
    migrations = command("git", "show", f"{commit}:server/src/db/migrations.js").decode()
    body = migrations.partition("export const MIGRATIONS = [")[2]
    versions = [int(v) for v in re.findall(r"^\s*\{\s*version\s*:\s*([0-9]+)\s*,", body, re.M)]
    require(versions and versions == list(range(1, len(versions) + 1))
            and len(versions) == len(re.findall(r"^\s*\{", body, re.M))
            == len(re.findall(r"\bversion\s*:", body)),
            "Expected contiguous numbered migrations")
    return {"tag": tag, "version": tag[1:], "commit": commit, "submodules": modules,
            "schemaVersion": versions[-1]}


def check_remote_tag(repo, src):
    ref = api(repo, f"git/ref/tags/{src['tag']}")["object"]
    if ref["type"] == "tag":  # Annotated tag
        require(SHA.fullmatch(ref["sha"]), "Invalid annotated tag")
        ref = api(repo, f"git/tags/{ref['sha']}")["object"]
    require(ref["type"] == "commit" and ref["sha"] == src["commit"], "Release tag moved")


def main_run(repo, commit):
    """Wait only for an eligible main run. Never fall back to an older attempt."""
    deadline = time.monotonic() + 1800
    while True:
        result = api(repo, f"actions/workflows/images.yml/runs?branch=main&head_sha={commit}&per_page=100")
        runs = [r for r in result["workflow_runs"]
                if r["event"] in ("push", "workflow_dispatch")
                and r["path"] == ".github/workflows/images.yml"
                and r["head_sha"] == commit and r["head_branch"] == "main"
                and r["repository"]["full_name"] == repo and r["head_repository"]["full_name"] == repo]
        require(runs, "No candidate for this commit. Run Test and publish images on main first")
        run = max(runs, key=lambda r: r["id"])
        if run["status"] == "completed":
            require(run["conclusion"] == "success", "The main image run did not succeed")
            return run
        require(run["status"] in ("queued", "in_progress", "waiting", "pending", "requested")
                and time.monotonic() < deadline, "Main run did not finish within 30 minutes")
        time.sleep(20)


def candidates(repo, commit, run):
    """Keep the four receipts bound to one successful attempt, even across reruns."""
    result = api(repo, f"actions/runs/{run['id']}/artifacts?per_page=100")
    digests = {}
    for target in TARGETS:
        name = f"candidate-{target}-{run['run_attempt']}"
        matches = [item for item in result["artifacts"] if item["name"] == name]
        require(len(matches) == 1, f"Missing or ambiguous {name}. Rerun all main jobs")
        item = matches[0]
        origin = item["workflow_run"]
        require(item["expired"] is False and 0 < item["size_in_bytes"] < 8192
                and origin["id"] == run["id"] and origin["head_sha"] == commit
                and origin["head_branch"] == "main"
                and origin["head_repository_id"] == origin["repository_id"] == run["repository"]["id"],
                f"Expired or unrelated artifact {name}")
        raw = command("gh", "api", f"repos/{repo}/actions/artifacts/{item['id']}/zip")
        require(sha256(raw) == item["digest"], f"Artifact digest mismatch for {target}")
        with zipfile.ZipFile(io.BytesIO(raw)) as archive:
            require(archive.namelist() == ["candidate.txt"]
                    and archive.getinfo("candidate.txt").file_size < 256, f"Invalid artifact {name}")
            fields = archive.read("candidate.txt").decode("ascii").split()
        require(len(fields) == 3 and fields[:2] == [commit, target] and DIGEST.fullmatch(fields[2]),
                f"Wrong candidate for {target}")
        digests[target] = fields[2]
    return digests


def inspect(ref, *, allow_missing=False):
    """Use exact registry bytes, including whitespace. Only explicit absence allows creation."""
    result = subprocess.run((*BUILDX, "inspect", "--raw", ref), capture_output=True, timeout=120)
    if result.returncode:
        if allow_missing and result.stderr.decode().strip() == f"ERROR: {ref}: not found":
            return None
        raise ValueError(f"Could not inspect {ref}")
    return result.stdout


def platforms(index):
    require(index["schemaVersion"] == 2 and index["mediaType"] == INDEX, "Expected an OCI index")
    found = {}
    attestations = []
    for descriptor in index["manifests"]:
        digest = descriptor["digest"]
        require(DIGEST.fullmatch(digest) and descriptor["mediaType"] == MANIFEST,
                "Invalid manifest descriptor")
        platform = descriptor["platform"]
        key = f"{platform['os']}/{platform['architecture']}"
        annotations = descriptor.get("annotations", {})
        if annotations.get("vnd.docker.reference.type") == "attestation-manifest":
            require(key == "unknown/unknown", "Invalid attestation platform")
            attestations.append(annotations["vnd.docker.reference.digest"])
            continue
        require(key in PLATFORMS and key not in found, "Unexpected or duplicate platform")
        require(platform.get("variant", "") in ("", "v8" if key == "linux/arm64" else "v1"),
                "Unexpected platform variant")
        found[key] = digest
    require(set(found) == set(PLATFORMS) and len(set(found.values())) == len(PLATFORMS),
            "Missing or aliased Linux manifest")
    require(all(d in found.values() for d in attestations), "Orphaned attestation")
    return found


def check_variant(ref, platform, repo, src, target):
    raw = inspect(ref)
    require(sha256(raw) == ref.split("@")[1], f"Changed child digest for {ref}")
    manifest = json.loads(raw)
    require(manifest["schemaVersion"] == 2 and manifest["mediaType"] == MANIFEST
            and DIGEST.fullmatch(manifest["config"]["digest"]), f"Invalid image manifest for {ref}")
    image = json.loads(command(*BUILDX, "inspect", "--format", "{{json .Image}}", ref))
    labels = image["config"]["Labels"]
    require(f"{image['os']}/{image['architecture']}" == platform
            and labels["org.opencontainers.image.revision"] == src["commit"]
            and labels["org.opencontainers.image.source"] == f"https://github.com/{repo}"
            and labels["io.grocery-mcp.target"] == target, f"Image source mismatch for {ref}")
    if target == "grocery":
        expected = {"GROCERY_COMMIT": src["commit"],
                    "GROCERY_UPSTREAM_RAMI_LEVY": src["submodules"]["rami-levy-mcp"],
                    "GROCERY_UPSTREAM_SHUFERSAL": src["submodules"]["shufersal-cart"]}
        for key, value in expected.items():
            require([v for v in image["config"]["Env"] if v.startswith(key + "=")] == [f"{key}={value}"],
                    f"Runtime revision mismatch for {key}")


def verify_images(repo, src, digests, tag):
    images = {}
    for target in TARGETS:
        name = f"ghcr.io/{repo.split('/')[0].lower()}/grocery-mcp-{target}"
        raw = inspect(f"{name}:{tag}")
        require(sha256(raw) == digests[target], f"Index digest mismatch for {target}")
        variants = platforms(json.loads(raw))
        for platform, digest in variants.items():
            check_variant(f"{name}@{digest}", platform, repo, src, target)
        images[target] = {"name": name, "digest": digests[target], "platforms": variants}
    return {**src, "images": images}


def check_version(image, version):
    ref = f"{image['name']}:{version}"
    raw = inspect(ref, allow_missing=True)
    require(raw is None or sha256(raw) == image["digest"], f"Refusing to replace {ref}")
    return raw is not None


def promote(repo, src, images):
    # Preflight every destination before changing any tag. A retry can resume a partial copy.
    existing = {target: check_version(image, src["version"]) for target, image in images.items()}
    check_remote_tag(repo, src)
    for target, image in images.items():
        require(check_version(image, src["version"]) == existing[target],
                f"Destination changed during promotion for {target}")
        if not existing[target]:
            name = image["name"]
            command(*BUILDX, "create", "-t", f"{name}:{src['version']}", f"{name}@{image['digest']}")
        require(check_version(image, src["version"]), "Version tag missing after promotion")


def publish(repo, src, manifest):
    asset = "release-manifest.json"
    Path(asset).write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    for image in manifest["images"].values():
        require(check_version(image, src["version"]), "Version tag disappeared before publication")
    check_remote_tag(repo, src)
    command("gh", "release", "create", src["tag"], asset, "--repo", repo, "--verify-tag",
            "--generate-notes", "--title", src["tag"], "--notes",
            f"Published images for linux/amd64 and linux/arm64. See {asset} for immutable digests. "
            f"Use `GROCERY_IMAGE_TAG={src['version']}` to select this build. "
            "Deployment and runtime status require separate verification.")


def main(phase):
    src = source()
    if phase == "check":
        return
    repo = os.environ["GITHUB_REPOSITORY"]
    check_remote_tag(repo, src)
    if phase == "verify":
        run = main_run(repo, src["commit"])
        digests = candidates(repo, src["commit"], run)
        manifest = verify_images(repo, src, digests, "sha-" + src["commit"])
        current = main_run(repo, src["commit"])
        require((current["id"], current["run_attempt"]) == (run["id"], run["run_attempt"]),
                "Main build changed during verification")
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
            print("manifest=" + json.dumps(manifest, separators=(",", ":")), file=output)
        return
    require(phase in ("retag", "release"), "Unexpected release phase")
    expected = json.loads(os.environ["VERIFIED_MANIFEST"])
    digests = {target: expected["images"][target]["digest"] for target in TARGETS}
    tag = "sha-" + src["commit"] if phase == "retag" else src["version"]
    manifest = verify_images(repo, src, digests, tag)
    require(expected == manifest, "Verified release manifest changed")
    if phase == "retag":
        promote(repo, src, manifest["images"])
    else:
        publish(repo, src, manifest)


if __name__ == "__main__":
    main(sys.argv[1])
