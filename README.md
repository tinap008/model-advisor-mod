# Model Advisor

A Claude Code mod that suggests the best model and effort for the prompt you're typing, so you don't overspend on simple tasks or under-power hard ones.

- Checks your draft with Haiku a moment after you stop typing, then suggests Haiku, Sonnet, Opus or Fable and an effort level.
- It only suggests. It never changes your model or effort; you switch in the picker yourself.
- Once a chat has a model, it never suggests a cheaper one (switching mid-chat makes Claude re-read the whole chat at full price). It suggests a more capable model only when the task needs it.
- In a brand-new chat it can hold your first message once to show a suggestion; send again to go ahead.
- Falls back to simple word rules if Haiku can't answer.

## Set it up

1. Optional: open `hooks/register.tsx` and edit `ABOUT_YOU` near the top with one or two sentences about you and your work. This makes the suggestions fit you better. The mod works without it.
2. Add the folder as a plugin marketplace and install it:

```
claude plugin marketplace add /path/to/model-advisor-mod
claude plugin install model-advisor@model-advisor-mods
```

3. Start a new chat in the Claude desktop app.

## Check it works

```
claude plugin validate /path/to/model-advisor-mod
claude plugin test /path/to/model-advisor-mod
```

## Licence

MIT
