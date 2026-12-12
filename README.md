# Forge Prompt Replacer

Swap parts of your prompt with a single tick box, and get the original text back when you untick it.

Built for asset workflows where the same character needs two variants, for example an idle render with
`closed mouth,` and a talking render with `open mouth,` produced in inpaint.

## What it does

- Adds a **Prompt Replacer** accordion to txt2img and img2img.
- Keeps **three separate rule sets**: `txt2img`, `img2img` and `Inpaint`. The img2img panel switches
  automatically to the Inpaint rule set when you select the Inpaint, Inpaint sketch or Inpaint upload sub-tab.
- Each rule is a `find` -> `replace` pair with its own enable tick box.
- Matching is whitespace tolerant on the search side and whitespace cleaning on the replacement side,
  and by default only replaces **whole prompt tags**, so `mouth` never fires inside `mouthguard`.
- Ticking a rule rewrites the prompt box immediately. Unticking it puts the original text back.
- **Rules always start switched off** after a UI reload or a Forge restart, so a rule you forgot to
  untick can never silently change a prompt in your next session. The rules themselves are kept, only
  their enabled state is cleared.
- Enabled rules are re-applied automatically when a prompt arrives from outside, so
  **Send to inpaint** already lands with `open mouth,` in place.

## Typical workflow

1. In the **Inpaint** rule set, add a rule: find `closed mouth,`, replace `open mouth,`, target `Positive`.
2. Tick the rule to arm it for this session. After a reload you tick it again, on purpose.
3. Render your idle image in txt2img, send image + prompt to img2img, do your quality pass.
4. Send image + prompt to inpaint. The rule fires on the incoming prompt and the prompt box now reads
   `open mouth,`.
5. Mask the mouth and generate. Untick the rule (or switch back to the img2img sub-tab) to get
   `closed mouth,` back.

## Matching rules

**Spacing is flexible on the search side.** Every run of whitespace in your search text matches any run
of whitespace in the prompt, so `closed mouth,` also matches `closed  mouth,` and a `closed` / `mouth`
split over two lines. Spacing around commas is flexible too. A missing space is still a miss:
`closedmouth` does not match.

**Spacing is cleaned up on the replacement side.** Whatever you type in the replace box is tidied before
it enters the prompt: runs of spaces, tabs and newlines collapse to a single space, leading and trailing
spaces and commas are dropped, and comma spacing is normalized to `, `. So a sloppily typed
`open   mouth ,smile` is inserted as `open mouth, smile`. Both sides together means
`closed   mouth,` → `open   mouth,` applied to `1girl, closed  mouth, smile` still produces a clean
`1girl, open mouth, smile`.

**Tag mode (on by default) only replaces whole prompt tags.** A match must start and end on a tag
boundary, which is the start or end of the prompt, a comma, a newline, or prompt syntax like
`(` `)` `[` `]` `{` `}` `|` `:` `<` `>`. So:

| Prompt | Rule `closed mouth` → `open mouth` | Result |
| --- | --- | --- |
| `1girl, closed mouth, smile` | matches | `1girl, open mouth, smile` |
| `1girl, (closed mouth:1.3)` | matches, weight kept | `1girl, (open mouth:1.3)` |
| `1girl, half closed mouth` | no match, it is part of a longer tag | unchanged |
| `1girl, mouthguard` with rule `mouth` | no match | unchanged |

Turn the per-rule `Tag` button off for loose matching, which replaces anywhere in the text, including
inside a longer word or tag. Loose mode also inserts the replacement text exactly as you typed it, with
no whitespace or comma cleanup.

**Commas in the rule text are optional in tag mode.** `closed mouth,` and `closed mouth` behave the
same, and the extension keeps the prompt's own comma layout intact, so you never end up with `,,` or a
lost space. In loose mode the text is taken literally, commas included.

## Rule row reference

| Control | Meaning |
| --- | --- |
| ▲ ▼ | Move the rule up or down. Rules are applied top to bottom. |
| tick box | Enable the rule for this session. Enabling applies it now, disabling reverts it. Always starts unticked after a reload. |
| coloured dot | Grey: off. Blue: on but nothing matched. Green: currently applied. Amber: the search text is in the prompt and has not been replaced yet. |
| Label | Free text, only for your own overview. |
| find / replace | The text to search for and the text that takes its place. Plain text, no regex. |
| Positive / Negative | Which prompt box the rule works on. |
| `Tag` | Whole-tag matching (on by default). Only matches when the text is a complete prompt tag. Click to switch to loose matching, which matches anywhere in the text. |
| `Aa` | Case sensitive matching. Off means `Closed Mouth,` also matches. |
| `⇄` | Swap the find and replace text. |
| `↩` | Force a revert, also when this rule did not do the replacement itself. |
| `⧉` | Duplicate the rule. |
| `✕` | Delete the rule. Click twice to confirm. |

## Rule set actions

- **Rule set: …** master tick box turns the whole set off and restores the prompt.
- **+ Add rule** appends a new empty rule.
- **Apply now** runs every enabled rule against the current prompt.
- **Revert all** forces every replacement of the set back, also the ones applied outside this session.
- **Copy to…** copies the set into another tab, added in disabled state.
- **Export** / **Import** move all three rule sets as JSON.

## Settings

Settings > Forge Prompt Replacer:

- **Re-apply enabled rules when a prompt is loaded from outside** (default on) covers Send to,
  infotext paste, styles and API driven prompt changes.
- **Also re-apply enabled rules while you type** (default off). Leave this off, otherwise typing the
  search text rewrites it under your fingers.
- **Swap rule sets when switching between the img2img and Inpaint sub-tabs** (default on) reverts the
  rules of the sub-tab you leave and applies the ones of the sub-tab you enter.
- **Prompt watch interval (ms)** how often the prompt boxes are checked. Needs a UI reload.

## Notes

- Matching is literal text, not regex. Special characters such as `(`, `)`, `+` and `\` are safe to use
  in a rule.
- Revert of a rule undoes exactly as many occurrences as that rule replaced. Use `↩` if you want to force
  a revert on text the rule did not touch itself.
- A rule with an empty replacement deletes the tag, including the comma it would leave behind. Such a
  rule cannot be reverted automatically, because there is no text left to search for.
- Reverting normalizes spacing: `closed  mouth` comes back as `closed mouth`. The tag itself is identical,
  only the extra spaces are gone. The same cleanup happens on the way in, so applying and reverting
  repeatedly is stable and never accumulates stray spaces.
- img2img and Inpaint share one prompt box in Forge, which is why the rule sets swap instead of
  existing side by side.
- Rules are stored in browser localStorage under `forge_prompt_replacer_v1`. Use Export / Import to move
  them to another browser or machine.
- Only the enabled state is reset on load, never the rules themselves. Rule text, target, Tag mode, case
  mode and ordering all survive a reload. Imported and copied rules also arrive switched off.

## Install location

    extensions/sd-neo-prompt-replacer

Restart Forge or use Reload UI after installing or updating the files.
