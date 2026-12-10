# Workflows

| Workflow | Runs on | What it does |
| --- | --- | --- |
| `ci.yml` (CI) | push and PR to `main`, dispatch | Build and test on Ubuntu and Windows, Node 22, 24 and 26; lint and typecheck once (Ubuntu, Node 22). Both legs run the ffmpeg integration suite on a SHA-pinned FFmpeg 8 build; the Windows leg adds a whisper model, runs a real capture smoke test, and reports v8 coverage (Node 22) to the job summary. A `windows-arm64` job (#246) builds and tests on `windows-11-arm` with an FFmpeg 8.1 static build that lacks whisper and libvpx. A `package` job runs `package.yml`, the publish job's build and tests, so a test that needs ffmpeg fails here and not after the tag. An `actionlint` job checks every workflow file. |
| `package.yml` (Package) | called by `ci.yml` and `publish.yml` | Build, test, and pack as the publish job does: Ubuntu, Node 22, no ffmpeg on `PATH` (checked), and the production-deps `npm audit` (blocking, except on pull requests). |
| `release.yml` (Release) | a successful CI run on `main` (push or dispatch), dispatch | For the version in `package.json`, does whatever is still missing: tags the commit CI tested, creates the GitHub Release with that version's `CHANGELOG.md` section as its notes (generated notes if the section is missing), attaches the `.mcpb` bundle plus an unversioned `screencast-mcp.mcpb`, and dispatches `publish.yml` on the tag while npm lacks the version. Each part is checked on its own, so a re-run (or the next green CI run) finishes a release that failed halfway. A push that does not bump the version finds everything done and releases nothing. |
| `publish.yml` (Publish to npm) | dispatch from `release.yml`, a published GitHub Release | Builds, tests, and packs the tag through `package.yml` in a job without `id-token`, then a second job with `id-token: write` publishes that tarball to npm with provenance (no install, no cache) and lists the version in the MCP Registry. Idempotent. |
| `codeql.yml` (CodeQL) | push and PR to `main`, weekly | JavaScript/TypeScript code scanning. |
| `drift-check.yml` | push and PR to `main`, dispatch | Ecosystem standards check. |
| `labeler.yml` (Label PRs) | `pull_request_target` | Path labels from `.github/labeler.yml`; never checks out PR code. |
| `pages.yml` | push to `main` touching `docs/`, `assets/` or the workflow, dispatch | Uploads `docs/` in one job and deploys it in the next, retrying a failed deploy once. Deploys are never cancelled mid-way. |
| `screencast-action.yml` (Screencast action) | push and PR to `main` touching `action.yml` or the CLI, dispatch | Runs the composite action in `action.yml` on `windows-latest` with this checkout's CLI: records the capture smoke test and uploads the GIF, contact sheet, and video. |
| `ffmpeg-stress.yml` (FFmpeg stress) | dispatch | Loops vidstab's detect and transform passes on `windows-latest` with CI's pinned FFmpeg (pins read from `ci.yml`), several loops at once, optionally with `-threads`, to measure a rare crash (#519). A crashing ffmpeg leaves a minidump, uploaded as an artifact. |
| `stale.yml` | weekly | Labels inactive issues (never closes them) and closes stale PRs. |

Every `uses:` is pinned to a commit SHA with its version in a comment; bump them by hand (Dependabot is off). Each workflow sets top-level permissions to `{}` (`ci.yml`: `contents: read`) and grants what a job needs on that job. Every job has a `timeout-minutes`.

## Repository rules

Rulesets live in repo settings, not in git, so the current state is recorded here.

- **`main protection`** (branch `main`): blocks force pushes and branch deletion, with no bypass.
- A release needs a green CI run on the released commit (`release.yml` is triggered by CI, not by the push), so a red `main` does not ship.

## Release process

See [CONTRIBUTING.md](../../CONTRIBUTING.md#releases) for when a version is bumped and what the floating `vMAJOR` / `vMAJOR.MINOR` tags are for.
