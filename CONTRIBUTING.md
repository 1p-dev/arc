# Contributing to Player One

**Pull requests and issues:** pull requests are open to collaborators only; issues are not open yet. A security problem can be reported now, as [SECURITY.md](SECURITY.md) describes.

Thank you for considering it. This page is the short version. [Conventions and contributing](docs/technical/develop/contributing.md) carries the full procedure, the conventions table and the guards that exist because breaking one of them took a running installation down; read it before your first change.

## Where to talk

GitHub is the one door for now: issues for bugs, documentation gaps and feature proposals, pull requests for changes. Questions about setting up or running an installation belong in an issue only when they reveal a defect or a documentation gap; otherwise the [documentation](docs/README.md) is the place to look.

Security is the exception. If you think you have found a vulnerability, follow [SECURITY.md](SECURITY.md) and report it privately. Never open a public issue or pull request for it.

## What to do with what

- **Bugs and small fixes.** Open a pull request. Link an existing issue if there is one. A bug report, and the reproduction in a fix, names the model that was driving the turn, because most of what an agent observes depends on it.
- **Documentation corrections.** Open a pull request.
- **New features and architecture changes.** Open an issue first and wait for a maintainer to agree the shape. Most features are not accepted into the core: Player One has a plugin SDK, and a feature that can live as an extension or a skill should. Work done before that conversation may be declined however good it is.
- **Refactor-only changes.** Do not open one unless a maintainer asked for that refactor as part of a concrete fix.
- **Test or CI changes chasing failures already red on `main`.** Do not open one. Those are known and tracked; a test change is welcome when it is needed to prove a fix or cover new behaviour in the same pull request.
- **Changes to persistent storage or the configuration schema.** Open an issue and get the design agreed before writing it.

## How a change gets in

Every change to `main` arrives as a pull request, maintainers' own changes included: nobody pushes to `main` directly. A pull request is merged once the four checks below pass and a maintainer has read it.

- `check-landing`: the tests and checks for the parts you touched.
- `secret-scan`: no keys, credentials or tokens in any commit you add.
- `identity-scan`: no personal or private references in any commit you add.
- `old-history`: your branch is based on this repository's own history.

The checks on a pull request from your fork wait until one of us approves them. A pull request from a fork that changes the workflows, the scripts, a package manifest or lockfile, or the test configuration fails `old-history`; say in the pull request what needs to change, and one of us carries it over. A draft is not ready to merge; mark it ready and the checks run again.

## Making a change

1. Fork, clone, and install the git hooks once per clone: `sh scripts/install-git-hooks.sh`. The pre-commit hook scans what you are adding for keys, credentials and email addresses.
2. Take a branch and keep the change to one concern.
3. Write the test first and watch it fail against the unchanged code. Anything that claims to change behaviour carries a test that proves it.
4. Type-check (`pnpm --dir runtime tsgo`, `npm --prefix ui run typecheck`), run the test files you touched in one batched invocation, and run `pnpm check` from `runtime/` or `npm --prefix ui run lint`.
5. Format the files you touched with `npx oxfmt <path>`, and keep line endings LF.
6. Stage and commit by path, with a subject shaped `type(scope): what changed`.
7. Push the branch to your fork and open the pull request against `main`, with "Allow edits by maintainers" left on.

## The pull request

Say what problem it solves, what changed, and how you know it works. Evidence is what gets a pull request merged: the tests you added and their output, a screenshot before and after for anything visual, a redacted log, a terminal transcript. Reviewers read the code and run the checks; the description is where you make that quick.

Keep the description current. When a reviewer asks for more, edit the description rather than answering only in a comment, so the durable explanation stays in one place.

Do not edit the changelog. Release notes are assembled from merged pull requests and commits at release time.

## Pull requests written with AI tools

Welcome, with the same standard as any other. No label or disclosure is required. What is required is that you understand what the code does and can say how it was tested: the tests you ran, against what, and what you saw. A pull request whose only evidence is that a tool produced it will be sent back for that.

## Spelling and style

British English across the repository, with one exception: code, comments and documentation inside `runtime/` use American spelling, to match the half-million lines of existing code. Prose is one paragraph per line, without hard wrapping.

## What will not be merged

- Secrets, personal data, host names or machine-specific paths in any tracked file, including commit messages.
- A version bump or a `v*` tag nobody asked for. A tag push is a release.
- Compatibility seams between the runtime, the UI and the shipped content. They deploy as one unit from one commit.
- A second formatter, or a second spelling of an import path or an environment name.
- Code that can throw on the way up, truncate the configuration in place, or delete without failing closed. The guards section of the conventions page explains each.

## Maintainers

Player One is growing a maintainer team slowly and deliberately. Being a maintainer is a responsibility, not a title: it means triaging issues, reviewing pull requests and keeping the project moving, consistently.

If you have landed pull requests here and want to do more, email hello@1p.dev with links to your pull requests on Player One, links to other open-source work you maintain or contribute to, your GitHub handle, a short introduction covering your background and the areas you care about, and how much time you can realistically give. Engineering, documentation and community work all count. Allow a few weeks for a reply.

## Licence

By contributing you agree that your contribution is licensed under the Apache License 2.0 in [LICENSE](LICENSE), like the rest of the project, as section 5 of that licence provides. That includes its patent licence (section 3): you grant everyone who receives Player One a licence to any patent claims of yours that your contribution infringes, and anyone who brings patent litigation over Player One loses the patent licences granted to them. There is no separate contributor agreement to sign.

### Sign-off

Sign off every commit in a pull request with `git commit -s`, which adds a `Signed-off-by:` line with your name and email. It certifies that you wrote the change or have the right to submit it, and that you license it under the Apache License 2.0 as described above.
