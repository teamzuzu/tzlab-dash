# TZLab Dash contributor instructions

## Git identity

- Never commit as Codex. Use only the name and email of the person configured in the local `~/.gitconfig` for both author and committer.
- Before committing, check `git config --global --get user.name` and `git config --global --get user.email`. Verify both `git var GIT_AUTHOR_IDENT` and `git var GIT_COMMITTER_IDENT` match that identity.
- If the identity is missing, differs or identifies Codex, stop and ask the user. Never invent an identity or change Git configuration to bypass this rule.
- Never add Codex attribution or co-author trailers.

## Development

- The server and SQLite API live in `server.js`. Icon matching lives in `icons.js`. The UI is plain HTML, CSS and JavaScript under `public/`.
- Keep credentials server-side. Exclude .env files, SQLite databases and dependencies from commits and image build contexts.
- Keep the dashboard bound to localhost on the host machine. It has no authentication.
- Use a temporary database for tests. Preserve user bookmarks and Docker volumes.
- Run `npm ci` on a fresh checkout and `npm test` after code changes. Test UI changes in a browser. Validate Compose changes with `docker compose config --quiet` and workflow changes with `actionlint`.
- Keep README.md in sync with API, configuration and deployment changes.
