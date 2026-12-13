# Contributing

Thanks for helping improve Grocery MCP. This guide covers the development setup and what a change needs before it is merged.

## Setup

You need Node.js 22.13 or newer and Docker with Compose.

```sh
git clone --recurse-submodules https://github.com/fr0stnk/grocery-mcp
cd grocery-mcp
(cd upstream/rami-levy-mcp && npm ci)      # also builds dist/
(cd upstream/shufersal-cart && npm ci)
cd server && npm ci
```

See [`server/README.md`](server/README.md) for how the server works, and the root [README](README.md#credentials) for store credentials. The tests need no credentials.

## Checks

Run these from `server/` before opening a pull request. CI runs the same checks.

```sh
npm run lint       # ESLint, recommended rules
npm test           # all tests, with stand-in store adapters and catalog
npm run coverage   # tests with coverage; fails below 95% lines, 80% branches, 85% functions
```

For the helper scripts, from the repository root:

```sh
python3 -m unittest discover -s scripts/tests -v
```

Add tests for new behavior. Tests use the fixtures in `server/test/fixtures/` and local stand-in servers, never the real stores. If a change depends on live store behavior, describe in the pull request how you verified it.

## Changes

- Start a feature or fix branch from the latest `origin/main`. Push that branch and open a pull request against `main`.
- Use the pull request to resolve conflicts, update the branch when GitHub requires it, and review the checks relevant to the changed files. Some workflows run only for matching paths. If a required check is missing because the workflow was filtered out, fix the workflow through a pull request so it always reports a result.
- Merge through GitHub after the applicable checks and reviews pass. Use the same workflow for code, version bumps, and deployment configuration.
- Keep each pull request focused on one change.
- Update the affected README files in the same pull request: the root README, `server/`, `scripts/` or `tunnel/`.
- For changes to architecture, releases, or user-facing workflows, note which [project Wiki](https://github.com/fr0stnk/grocery-mcp/wiki) pages need updating. Update them after verifying the change. Confirm the deployment before updating availability for the hosted service.
- Write commit messages that say what changed, why, and how it was verified.
- Write comments only for non-obvious constraints or decisions.
- Keep personal data out of code, examples and docs: account emails, store IDs, hostnames, tokens and real basket contents.
- The store integrations under `upstream/` are pinned submodules. Fix their bugs upstream, then update the pin in a separate pull request. Dependabot proposes new upstream revisions weekly.

## Versioning and releases

Releases follow [Semantic Versioning](https://semver.org): `MAJOR.MINOR.PATCH`, tagged `vMAJOR.MINOR.PATCH`. The version lives in `server/package.json`. The server reports it to MCP clients, and CI refuses a release tag that does not match it.

| Bump | When | Examples |
|---|---|---|
| **MAJOR** | A change that breaks existing clients or deployments | Removing or renaming a tool, an argument or an output field; changing a field's meaning; renaming an environment variable or compose service; anything that needs manual steps on the server |
| **MINOR** | A backwards-compatible feature | A new tool or optional argument, a new output field, a new store, a new optional setting |
| **PATCH** | A backwards-compatible fix | A wrong price or size parse, an error message, a dependency or base image update, a documentation-only release |

While the version is `0.x`, the interfaces are still settling. A breaking change then bumps MINOR instead of MAJOR, as Semantic Versioning allows for initial development, and the release notes must call it out. Release `1.0.0` once the tools and settings are stable, and apply the table strictly from then on.

Include the version bump in the feature or fix pull request, or submit a separate release pull request if the version still needs a bump. Run the checks and merge through GitHub. From the repository root, fetch the remote and resolve the landed commit of the pull request carrying that version. Replace `123` with its number:

```sh
git fetch origin main --tags
release_pr=123
release_commit=$(gh pr view "$release_pr" --json mergeCommit --jq '.mergeCommit.oid')
git merge-base --is-ancestor "$release_commit" origin/main
```

Confirm the ancestry check and CI for that exact commit. **Test and publish images** must have a successful `main` run with all four candidate artifacts from the same attempt. The workflow requests 14 days of retention. A build from before the verifier was introduced has no eligible evidence.

- If the path filter skipped the build and `main` still points to the commit, select **Actions → Test and publish images → Run workflow → main**. Confirm the run's full commit before tagging.
- If a build failed or the artifacts expired, rerun **all jobs** of that commit's latest eligible `main` run. If a rerun is unavailable, dispatch the workflow on `main` while it still points to that commit. Each target checks the current `main` head before including `latest`. A failed lookup stops that target. The branch can still advance during a build, so use the verified digests for releases.
- If there is no eligible run and `main` has advanced, prepare a new release commit through a pull request. Keep published tags fixed. A conflicting version requires investigation and a new version.

Once all checks pass, create the version tag for the verified commit and push it.

```sh
version=$(git show "${release_commit}:server/package.json" | node -p "JSON.parse(require('node:fs').readFileSync(0, 'utf8')).version")
git tag -a "v$version" "$release_commit" -m "Release v$version"
git push origin "refs/tags/v$version"
```

The tag starts verification, image promotion by digest and GitHub release publication in the same workflow. Check the attached [release manifest](scripts/README.md#release-verification). Deployment has separate controls and checks.

## Images

Pull requests that touch image inputs run the tests and build every image for amd64 and arm64 without publishing. Merges to `main` publish them to GHCR. See [Images and CI](README.md#images-and-ci).
