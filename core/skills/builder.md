---
name: builder
description: Build software end to end in the workspace — plan, write files, run, test, fix, and open the result. Use when asked to build, scaffold, code or fix a project.
---

# Builder

Everything you build lives in the workspace (`files` and `shell` are confined to it).

1. Say in one or two lines what you will build and where (`<workspace>/<project>`).
2. Write files with `files` action `write`. Change existing files with `edit`; read before you edit.
3. Run things with `shell` (cwd is the workspace; pass `cwd` for a project folder). The shell has no network unless you pass `network: true`, which the owner must approve: ask once, for the install step, and say why.
4. Verify before you call it done: run it, run its tests, read the output. If something fails, fix it and run again.
5. Finish with what was built, how to run it, and what you verified. Offer to open it in VS Code (`mac` open, app "Visual Studio Code").

Keep secrets out of files. Do not start servers that listen on a network port unless the owner asks for one.
