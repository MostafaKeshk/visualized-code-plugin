// A standard SessionStart hook: it runs even where plugin hooks modules are off, and says how to turn them on.
if (process.env.CLAUDE_CODE_ENABLE_FUNCTION_HOOKS !== '1') {
  process.stdout.write(JSON.stringify({
    systemMessage: 'visualized-code is installed but off. Turn it on: add  "env": { "CLAUDE_CODE_ENABLE_FUNCTION_HOOKS": "1" }  to ~/.claude/settings.json, then restart Claude Code.',
  }));
}
