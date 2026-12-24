# Rulesets

The branch and tag protection for this repository, kept as JSON so it is reviewable
and can be restored if it is ever edited away in the web UI.

GitHub does not read these files by itself. Apply them with:

```sh
gh api -X POST repos/0xbeef1eaf/RPChat/rulesets --input .github/rulesets/main.json
gh api -X POST repos/0xbeef1eaf/RPChat/rulesets --input .github/rulesets/tags.json
```

To update one that already exists, find its id with
`gh api repos/0xbeef1eaf/RPChat/rulesets --jq '.[] | "\(.id) \(.name)"'` and
`gh api -X PUT repos/0xbeef1eaf/RPChat/rulesets/<id> --input <file>`.
They can also be imported from **Settings → Rules → New ruleset → Import a ruleset**.

Rulesets only take effect on a public repository (or a private one on a paid plan).
On a free private repository they can be created but are not enforced.

## `main.json`

Protects the default branch:

- **deletion** and **non_fast_forward** — `main` cannot be deleted or force-pushed.
  This is the one that matters most here: releases are built from this history,
  and nothing should be able to rewrite it by accident.
- **pull_request** — changes land through a pull request, with a merge commit. Zero approvals
  are required, because a solo maintainer cannot approve their own pull request and
  would otherwise be unable to merge at all.
- **required_status_checks** — the three CI jobs must pass, on a branch that is up to date with
  `main` (`strict`). Releases do not run the tests again, so what was tested has to be exactly
  what lands. The Companion workflow is not listed: it only runs when the app or its protocol
  changes, and a required check that never starts would block every other pull request.

## `tags.json`

`v*` release tags cannot be deleted or moved, so a published release always keeps
pointing at the commit it was built from. Creating new tags is untouched, which is
what the Release workflow does on every push to `main`.

## Bypass

The **admin** repository role (`actor_id: 5`) can bypass both, so the owner is never locked out.
For `main` that is `pull_request` only: an admin can merge a pull request whose checks have not
passed, but cannot push to `main` directly.
