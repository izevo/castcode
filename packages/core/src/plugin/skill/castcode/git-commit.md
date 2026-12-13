1. Run git status and git diff to see what changed. Do not commit files with secrets (.env, keys, tokens).
2. Stage only the files that belong to this change.
3. Write a message: a short first line saying what changed and why, then a blank line and details if needed.
4. Commit, then show the result with git log -1 --stat. Never push unless the user asks.
