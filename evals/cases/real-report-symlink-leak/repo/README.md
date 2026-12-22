# Report loader

Runs in CI on every pull request, including ones from people outside the team, against a
checkout of the pull request's head. Anything read from that checkout is untrusted: go through
`src/sandbox.ts`, which refuses paths and symlinks that leave the workspace.
