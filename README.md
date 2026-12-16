# visualized-code

A Claude Code plugin for reading what the AI does to your code, instead of skimming past it.

Every change starts as a **plan** on a live map of your project: which files Claude will touch, what changes in each, why, and a sketch of the code. You walk the plan, leave notes, and approve it (on the map or in Claude Code). Then you follow each **edit** on the map as it happens, tied back to its plan step. Edits outside the plan are flagged.

Questions like "how is the total calculated?" become **journeys**: the code involved, step by step in the order it runs, with example values like a debugger. Every plan, answer and journey stays in the session's **history**, and the whole session plays as one journey.

## Install

1. Turn on plugin hooks modules (an early-access part of Claude Code). Add this to `~/.claude/settings.json`:

   ```json
   "env": { "CLAUDE_CODE_ENABLE_FUNCTION_HOOKS": "1" }
   ```

2. In Claude Code, run:

   ```
   /plugin install visualized-code --marketplace MostafaKeshk/visualized-code-plugin
   ```

   Answer `y` to add the marketplace, then pick a scope.

3. Restart Claude Code. The map starts by itself for each project. `/map` shows its link.

**Needs:** Claude Code 2.1.337 or newer, and Node.js 18 or newer on your PATH. The repository is private for now: installing it needs access to it on GitHub, and git signed in on your computer.

## How it works

- **Plans first.** Before any edit, Claude sends its plan to the map with the `plan` tool. File edits are refused until a plan is approved, so a plan can't be skipped.
- **Approve where you are.** On the map (after walking every step), or with the Approve button above Claude Code's prompt.
- **Follow the edits.** Each edit is recorded before and after, with the sentence Claude wrote about it, and replayed on the map.
- **Hover the code** on the map to ask "What does this do?" or to see the journey of data through it. These run your own `claude` command, read-only.

Everything stays on your computer: the map is a local website (`http://localhost:4477` or the next free port), and the session is saved in `<project>/.visualized-code/`.
