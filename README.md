# Convoy

An Orca sidebar panel that shows one ticket across all its repos: which branch each repo is on, its
merge requests and CI, what to do next, and your notes and decisions.

Convoy never changes a repo or GitLab. It writes only your notes, to
`~/.local/share/convoy/<ticket>.json`.

## Needs

- Orca 1.4.300 or later, and `git`
- [`glab`](https://gitlab.com/gitlab-org/cli), signed in to your GitLab (`glab auth status`)
- Ticket keys in branch names, such as `feature/APP-179-checkout`

## Load it

```sh
orca plugin dev load .
```

Orca prints the access it asks for and the command that approves it. It runs its own code as your user,
and reads your workspace names and branches.

Then fill in Settings → Plugins → Convoy:

| Setting | Example | Default |
|---|---|---|
| Repos folder | `~/code` | none, required |
| Ticket prefixes | `APP, OPS` | none, required |
| GitLab host | `gitlab.example.com` | `gitlab.com` |
| Release branch | `master` | `main` |

## How it decides

- **Stage** is that of the least advanced repo: Code (no MR, or only a draft), CI, MR open, Merged.
  "MR open" says nothing about review or testing.
- **Manual CI** does not hold a repo back. Failed, cancelled or skipped CI needs you.
- **Pull and push counts** are from your last fetch, as Convoy never fetches. "Fetch needed" means
  GitLab has a commit your clone does not.
- **Stalled** means no commit for more than 3 days.
- **`?`** means GitLab could not be read or has not decided yet. It is never shown as "no MR".

## Develop

```sh
npm install      # typings only
npm test         # rules, git (temporary repos), GitLab (saved answer shapes), worker and panel
npm run check    # types, then draws the sample states in src/panel.check.ts
```

| File | Holds |
|---|---|
| `src/rules.ts` | Stage, "Needs you" and "Next" rules. No I/O |
| `src/git.ts`, `src/gitlab.ts`, `src/record.ts` | Reading repos, merge requests and ticket files |
| `src/config.ts`, `src/service.ts`, `src/worker.ts` | Settings, and what the panel can ask for |
| `src/panel.tsx`, `src/describe.ts` | The panel |
