# Convoy

An Orca sidebar panel that shows one ticket across all its repos: which branch each repo is on, its
merge requests and CI, and what to do next.

Convoy changes a repo, or GitLab, only when you press one of these:

- **Fetch** updates what git knows of GitLab (`origin/*`) in the ticket's repos.
- **Switch** checks out a branch of the ticket. It refuses when the repo has uncommitted files.
  **Switch all** does this in every repo that is on another branch, after you confirm.
- **Pull** fetches, then moves the branch forward. It refuses when the branch has commits GitLab does not
  have, or when it would overwrite a file that is uncommitted or ignored by git.
- **Get latest** fetches, then merges the release branch into the checked-out ticket branch. It pushes
  nothing, and refuses when the repo has uncommitted files or the branch is behind GitLab.
  Your local release branch is updated too, unless it has commits of its own.
  **Get latest for all** does this in every repo that has the ticket branch checked out, after you confirm.
- **Push** sends your ticket branch to GitLab. It never forces, and refuses when GitLab has commits you do not.
  **Push all** does this for every branch of the ticket with something to push, after you confirm.
- **Merge to …dev** also **changes GitLab**. After you confirm, it merges the ticket branch,
  as GitLab has it, into a dev branch and pushes that. Your files and checked-out branch stay as they are,
  and your local copy of that dev branch is updated unless it has commits of its own.
  Any branch on GitLab whose name ends in `dev` or `-test` counts, unless you set one for the repo. Those
  ending in `dev` come first, and of these the most recently used one is offered
  first. It never creates a dev branch.

A merge with conflicts changes nothing and names the files. **Resolve in editor** then starts that merge in
the repo itself and opens it in your editor. For a dev branch, the repo is on that branch until you press
**Finish and push** or **Cancel merge**; both go back to the ticket branch. Finishing refuses while conflicts are left. If someone
changed the same files on the dev branch meanwhile, you resolve that too before anything is pushed.

These do not run the repo's git hooks. The merge order and ignored repos you set are
kept in `~/.local/share/convoy/<ticket>.json`.

**Switch all**, **Get latest for all**, **Push all** and **Fetch** are behind the **…** button above the repos.

## Needs

- Orca 1.4.300 or later, and `git` 2.40 or later
- [`glab`](https://gitlab.com/gitlab-org/cli), signed in to your GitLab (`glab auth status`)
- Ticket keys in branch names, such as `feature/APP-179-checkout`
- Optional, for Jira Cloud: [`acli`](https://developer.atlassian.com/cloud/acli/), signed in with `acli jira auth login --web`

## Add it to Orca

Current version: [v0.13.0](https://github.com/romvarac/convoy/releases/tag/v0.13.0)

```sh
orca plugin install https://github.com/romvarac/convoy/releases/tag/v0.13.0
```

Convoy runs its own code as your user. It reads your Orca projects, workspaces and terminals, opens files
in the editor, starts the editor command you set, and opens terminals for its **Terminal** button. So Orca
first lists that access and prints the same command with `--approve` added. Run that one to install.

Convoy shows a notification only for a new comment in Jira that tags you.

Then fill in Settings → Plugins → Convoy:

| Setting | Example | Default |
|---|---|---|
| Repos folder | `~/code` | none, required |
| Ticket prefixes | `APP, OPS` | none, required |
| GitLab host | `gitlab.example.com` | `gitlab.com` |
| Release branch | `master` | `main` |
| Dev branch per repo | `web-app: develop, api: feature/deploy-test` | none, optional |
| Editor command | `cursor` | `code` |
| Ticket page address | `https://example.atlassian.net/browse/` | none, optional |

## How it decides

- **Stage** is that of the least advanced repo: Code (no MR, or only a draft), CI, To merge, Merged.
  "To merge" says nothing about review or testing.
- **Repos** are in a section per stage, the least advanced first. Merged and ignored ones are folded at first,
  unless CI after a merge still runs or failed.
- **Manual CI** does not hold a repo back. Failed, cancelled or skipped CI needs you.
- **Pull and push counts** are from your last fetch. "Fetch needed" means GitLab has a commit your clone
  does not; press **Fetch**.
- **Open comments** on an MR need you. An MR with a reviewer who has not approved it waits on others.
- **Only MRs into the release branch count**, or into the branch of another ticket that yours is built on. Any other
  is only shown with where it goes, such as "!7 into develop".
- **Dev branches** are not the ticket's work, even when their name has its key: neither their commits nor their own
  MR count. Where a repo has nothing else for the ticket, they do.
- **New work after a merge** puts a merged repo back at Code until it has an MR.
- **Changes** in an open repo are the commits on your local branch since it left the release branch.
  Uncommitted work is not included. A renamed file shows as deleted and new.
- **"12 commits behind main"** counts what Get latest would merge, as of your last fetch.
- **"3 commits not in …dev"** compares your local branch with the most recently used dev branch, as of your last
  fetch. Merging the release branch in counts as one commit.
- **"dev CI passed"** is about the newest commit on that dev branch, whoever pushed it.
  **Open MR dev** opens the merge request of the dev branch itself, if it has an open one.
- **The groups of the ticket list** are Jira's statuses, when `acli` is installed and the ticket page address is that of
  Jira Cloud (`https://….atlassian.net/browse/`). What Jira counts as to do or done goes there; of the rest, a status
  with "review" in its name is "In review", and any other, such as "Ready to Test", is "In progress". A ticket shows its
  own status where that says more than the group. Convoy only reads Jira.
- **"No branch yet"** is a ticket assigned to you, not finished, with one of your ticket prefixes and no branch in your
  repos. It opens in Jira.
- **Tagged you** lists comments in Jira from the last 14 days that tag you, with the same `acli` and address. One is
  gone once you comment in that ticket yourself, or press **Done**, until someone tags you again. A tag in a ticket's
  description is not found. Which ones you were told of is kept in `~/.local/share/convoy/jira-tags.json`, by id only.
- **New tags** are looked for every 5 minutes while Orca has the panel loaded, and when you change workspace. The ones
  from before the first look are listed, but not notified.
- **The ticket list** names a ticket after the words that follow the key in most of its branch names, and has tickets with a commit in the last 6 weeks. An older one still opens from its workspace.
- **Next** names the first thing to do: finish a merge, fix what needs you, wait for CI, merge to dev, then get the
  MRs merged.
- **"master CI passed"** on a merged repo is about the pipeline that ran on the release branch after its newest merge.
  One that failed needs you, unless a newer pipeline of that branch passed or runs. What the pipeline does, such as
  deploying, is up to your project.
- **While CI runs**, and for 3 minutes after a push, an open ticket is read again every 30 seconds if you can see it.
- **Stalled** means no commit for more than 3 days.
- **`?`** means GitLab could not be read or has not decided yet. It is never shown as "no MR".

## Develop

```sh
npm install      # typings only
orca plugin dev load .   # use this folder in Orca
npm test         # rules, git (temporary repos), GitLab (saved answer shapes), worker and panel
npm run check    # types, then draws the sample states in src/panel.check.ts
```

| File | Holds |
|---|---|
| `src/rules.ts` | Stage, "Needs you" and "Next" rules. No I/O |
| `src/resolve.ts`, `src/merge.tsx` | Merges you resolve in your editor, and their card |
| `src/git.ts`, `src/gitlab.ts`, `src/jira.ts`, `src/record.ts` | Reading repos, merge requests, Jira and ticket files |
| `src/tags.ts` | Comments in Jira that tag you |
| `src/git-merge.ts` | Switching, merging and pushing |
| `src/config.ts`, `src/service.ts`, `src/worker.ts` | Settings, and what the panel can ask for |
| `src/panel.tsx`, `src/repo-list.tsx`, `src/repo.tsx`, `src/for-all.tsx`, `src/parts.tsx` | The panel: ticket, repo card, actions on all repos, small pieces |
| `src/state.ts`, `src/describe.ts` | What the panel shows and starts, and its words and colours |
