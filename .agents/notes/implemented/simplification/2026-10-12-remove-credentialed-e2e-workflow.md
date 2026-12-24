# Agent Note: Remove the credentialed end-to-end workflow

Status: implemented

## Problem

The upstream project gated merges on its real-API suite. `pnpm run test:e2e` drives the agent against a live model: real model calls, real tools, multiple turns, resume, and ACP over stdio. The upstream policy behind it was that a keyless suite proves the plumbing and not the product, and its standing example was an incident in which every keyless test stayed green while a real client session crashed at once.

Each real-API suite skips itself when its key is absent, so running the suite in the keyless gate would report green without exercising anything. The upstream project therefore ran it from a second, secret-bearing workflow on trusted events, with a preflight that turned a missing secret into a failure. That workflow held the repository's first CI secret, a key for the upstream vendor's hosted API, and its decision record carried the threat model for it.

NEO never ran that workflow. The fork's first commit carries one workflow, `.github/workflows/ci.yml`, and no secret. The record does not say why the second workflow was left out; `ci.yml` describes itself as a minimal Linux CI sufficient for the fork. The suites changed afterwards: the ones keyed on the vendor's API were moved to an OpenAI-compatible route selected by `LLM_BASE_URL`, whose default is a server on loopback, and authenticated with `LLM_API_KEY`; and the two suites that drove external coding-agent products against the vendor's endpoints were deleted together with the protocol bridge kept only for them.

## Decision

NEO's CI runs no credentialed job and holds no secret. `ci.yml` is the only workflow: install, library build, hygiene, typecheck, lint, and the test suite with its coverage gate. It does not run `test:e2e`.

The real-model suites remain and run where a developer supplies an endpoint and a key. Model suites gate on `LLM_API_KEY` and reach `LLM_BASE_URL`; suites for one named provider gate on that provider's own key. Each suite skips itself without its key, and `vitest.e2e.config.ts` also reads a gitignored `.env` at the repository root. Real-model behavior is therefore not a merge signal: a break in the agent's interaction with a live model surfaces in a developer's run, not in CI.

## What a credentialed workflow must carry

This repository is public, so the conditions below are the ones the upstream record set for a public repository. A reintroduction starts from them.

**A separate workflow file.** The keyless gate is valuable because it carries no secret and runs for forks; a secret-consuming job there would couple it to credential availability and to a different trigger and concurrency policy.

**A preflight that fails loudly.** Because every suite skips without its key, a deleted, renamed, or misconfigured secret would make the whole run skip and report green. An unconditional presence check that fails with an error naming the secret turns that into a visible failure. It prints that the key is present and nothing else: not the value and not its length, because the logs of a public repository are world-readable.

**`pull_request`, never `pull_request_target`.** GitHub does not pass repository secrets to fork runs of `pull_request`, and that withholding is the security boundary. `pull_request_target` runs untrusted fork code in the base repository's context with secrets, which on a public repository is a complete key leak. The repository setting that sends secrets to workflows from fork pull requests must stay off.

**A job-level skip for pull requests that receive no secret.** Fork pull requests and Dependabot pull requests both run without secrets. A job-level condition skips them, keyed on the pull request's author and not on the actor who triggered the run, because a maintainer who re-runs a Dependabot pull request becomes the actor while the run still has no key. A job skipped at job level reports success, so the workflow can be a required check. The skip is a convenience that avoids a confusing preflight failure; it is not the boundary.

**Write access is secret access.** A pull request from a branch of the repository receives secrets, so anyone who can push can exfiltrate them by editing a test, an install script, or the workflow. That is inherent to the platform; the mitigation is who holds write access and branch protection. Running on `pull_request` hands the key to unmerged code from that set. Dropping that trigger and keeping push, schedule, and manual dispatch is the hardening step if that exposure is not accepted, and an environment with required reviewers narrows it further.

**Least exposure inside the job.** The secret is set on the preflight and test steps only, never at job level, so checkout and dependency installation cannot read it. The job's token is read-only. The endpoint is pinned on the test step, so a stray `.env` cannot redirect a credentialed run. The secret's name differs from the variable the suites read, which says which endpoint the key belongs to and lets a second key coexist.

**An endpoint the runner can reach.** The suites default to a model server on loopback, which a hosted runner does not have. A credentialed workflow needs a model endpoint reachable from the runner, or a self-hosted runner beside the model.

**Signal on several triggers.** Push to the main branch gives a post-merge signal, a nightly schedule catches drift in the external API, manual dispatch is the escape hatch, and trusted pull requests give a pre-merge signal at the exposure described above. The upstream record chose every suite on every trigger on the stated ground that its inference was internal and its cost was not the limiting constraint, so it optimized for coverage and signal. That ground has to be re-examined wherever requests are paid for. A scheduled trigger is disabled by GitHub after 60 days without repository activity. Superseded pull-request runs are cancelled; push and scheduled runs complete.

## Alternatives considered

**Run the real-API suite inside the keyless workflow.** Rejected by the upstream record: without a key it reports green while testing nothing, and with a key it couples the keyless, forkable gate to a secret and to a different trigger policy.

**A credentialed workflow without the pull-request trigger.** The upstream record rejected it for the sake of a pre-merge signal and recorded the exposure it accepted. It is the smaller surface, and the same record names dropping that trigger as the way to harden.

## Consequences

CI proves what keyless tests can prove. Whether the agent still works against a live model is checked only when someone runs the suite with a key, and nothing reports a suite that nobody ran.

There is no CI secret to rotate, leak, or misconfigure, and no workflow whose trigger set can become a key-leak vector.

The suites keep the worker bound, retries, and timeouts that were tuned for a shared key: `NEO_E2E_MAX_WORKERS` bounds the pool, and each test retries twice.

## Verification

`.github/workflows/` contains `ci.yml` only. It references no secret and does not invoke `test:e2e`. The root `AGENTS.md` lists `pnpm run test:e2e` as real-API tests that skip without their provider key.
