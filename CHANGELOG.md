# Changelog

What changed in each released version of pi-tidy (published as
`@andy8647/pi-toolbox` up to 0.4.1). Versions follow
[semantic versioning](https://semver.org/spec/v2.0.0.html).

## [0.14.2] - 2026-12-15

### Added

**A model that thinks without showing it no longer looks idle.** Some providers send only a summary of the thinking,
and then nothing for a while. The `thinking` row used to stop moving 1.5 seconds after its last word. It now keeps
spinning for as long as the provider has the thought open, and counts the seconds while no new words come in
(`◐ thinking  4s · …solving the equation`). It stops when the thought ends or the reply or a call starts. This works
with every provider that reports when a thought starts, also when the thought has no text at all.

**`◐ waiting  12s` while a request has no answer yet.** A grey row above the editor, shown once a request has been
silent for a second and gone with the first thought, word or call. It is its own state because the silence does not
say whether the model is thinking. Nothing of it is written to the session.

**`foldedReplyGap`: a blank row between a folded run's summary and its reply.** Off by default, so the reply still
sits right under the line. Turn it on in `/tidy settings` or with `"foldedReplyGap": true` (#123, thanks @oryband).

- Replies from the Google AI Ultra plan (`google-ai-ultra`) carry the Google icon instead of the generic robot.

## [0.14.1] - 2026-12-15

### Fixed

- A run that pi started without a message of yours, for example for a background job's notice or a scheduled task,
  opened to an empty line when the run before it had ended without a reply. Its calls had joined the tool group of that
  run, which stays folded. The run's first step now starts a group of its own, so opening the run shows its calls
  (#121, thanks @oryband).

## [0.14.0] - 2026-12-08

### Added

**Background jobs from any extension.** Until now only pi-processes jobs got a live row; an extension that runs work in
the background some other way left its start call as an ordinary row and its reports as full blocks in the chat. Such
an extension can now send `details.backgroundJob` (`{ toolCallId, id, status, exitCode?, signal?, endTime? }`) on the
message that reports a job's end, and optionally name the job in `details.backgroundJobs` on the tool result that
started it, with its `startTime`, to show it while it runs. A row under the call then shows the job's state
(`▸ ✗ fixture build  exit 3 · 9s`), a text report stops being drawn as a block, and a click on the row opens its text.
The model still receives every message. A resumed session rebuilds the rows from the transcript (a job started inside
another tool only when that tool's `details` is an object, not an array, or absent). `hideJobNotifications: false`
draws the reports again, and `backgroundJobs: false` turns job rows off. See [Background jobs from any
extension](README.md#background-jobs-from-any-extension) (#114, thanks @demrom).

### Changed

**One kind of row for everything a call starts in the background.** A pi-processes job, a billion-context sub-agent and
another extension's job used to be drawn three different ways; they now follow the same rules.

- The work hangs on a row under the call that started it, in every layout: grouped, `groupTools: false`, a call in
  `alwaysShowTools`, and a turn on the rail. A `process start` call used to give its row up to the job; it now keeps its
  own row, and the job's row sits under it, the way a job started inside a program already did.
- A message reporting on that work is not drawn again while its call is on screen, folded included, whatever
  `groupTools`, `frameMessages` and `collapseTurns` say. Sub-agent notices used to move only with turn folding and
  message frames on. `hideJobNotifications: false` keeps every such message where it arrived.
- A folded group keeps a row only for what is still running. A failed sub-agent no longer keeps its row there: the
  group's line counts it with the other failures, as it does a failed job.
- A turn's summary counts failed jobs (`1 job failed`) beside failed sub-agents, open or folded.
- A click on an opened row's text no longer closes it; the row itself does.

After a `/reload` from an earlier version, restart pi: the earlier version's patches stay installed until then and can
still hide or show these messages the old way.

### Fixed

- pi-processes 0.14's notifications are hidden under their job's row again. 0.14 draws each report under a new message
  type and keeps an undrawn copy under the old one, which was the only type read.

## [0.13.2] - 2026-12-07

### Fixed

- A finished background job took the exit code, signal and times of a later answer that contradicted its ending,
  while keeping its status: a job that had exited 0 could read `✓ ticker  exited 1 · 1m12s` (#117, thanks @demrom). An
  answer whose status the row refuses no longer changes its exit code, signal, start or end time.
- A background job started while every other running job was older than 5 minutes waited for the once-a-minute tick
  the older jobs had set: until something else redrew the chat, its spinner stood still and its elapsed time froze for
  up to a minute (#118, thanks @demrom). It now turns from its first second.

## [0.13.1] - 2026-12-01

### Fixed

- While the agent was working, every tool group already in the transcript was redrawn from scratch on each frame
  instead of reusing its rows, so a long session with its runs open streamed more slowly the longer it got (#109, thanks
  @Hellcake). On the benchmark's 1500-component transcript with every run open, a frame drops from about 25 ms to
  1.6 ms, the same as when nothing is running.
- A background job's notification whose job never appeared, for example because compaction dropped the call that
  started it, added another copy of itself on every repaint (#110, thanks @Hellcake). It is kept once now, and such a
  job keeps at most ten, like any other.
- After compaction rebuilt the chat, tidy kept the old messages that had shown live thinking, and the tool calls grouped
  with them, so they could never be freed (#111, thanks @Hellcake).

## [0.13.0] - 2026-12-01

### Added

**Copy a reply, or your message, in one click.** The final reply's top edge ends in a copy chip that copies the whole
answer as the model wrote it, Markdown and all; your message's top edge has one for what you typed. Both light up under
the pointer and show a tick after a click, like the code block and path chips. With `icons: false` the chip is the word
`copy`, so your message now has a label in its top edge where it had none. On a reply edge too narrow for both the
model's name and the chip, the chip is left out.

## [0.12.1] - 2026-12-01

### Fixed

- With `icons: false`, a sub-agent notice or an extension message drew a stray `…` at the right edge of its body when
  the text fitted (#105, thanks @Hellcake).
- With `icons: true`, a sub-agent notice's top border stopped one cell short of the right edge (#106, thanks
  @Hellcake).

## [0.12.0] - 2026-11-28

### Added

**`/tidy settings`: change tidy from inside pi** (#98, #99, thanks @wuhaoyujerry). `/tidy settings` (or a bare
`/tidy`) opens a popup with your current value for each option: `↑`/`↓` to move, `←`/`→` or `Space` to change a
value, type to filter, `Enter` to save, `Esc` to cancel. A change shows on the transcript behind the popup as you make
it. Saving writes only the keys you changed into `tidy` in `settings.json` and leaves every other key alone, a
`settings.json` linked in from a dotfiles repo included; cancelling puts the transcript back and writes nothing. The few
options that hook in at startup, such as turning `enabled` back on, say when they need a `/reload`.

**`replyMetrics`: TTFT and tok/s on the final reply** (#96, thanks @yuzhi535). Off by default. On, the reply's top
edge reads `think 18:35 · TTFT 14ms · 26.9 tok/s`: the mean wait for the first token over the run's model requests,
and output tokens over the requests' whole duration. Both are measured from the live stream, so a resumed session's
replies show neither. The popup above has the switch.

### Fixed

**Long code blocks keep all their wrapped rows with Open TUI** (#100, #101, thanks @wuhaoyujerry). Open TUI frames
and wraps a code block before tidy sees it, and tidy then drew its closing rule over the second row of a long line.
tidy now leaves a block another extension already framed as that extension drew it.

**`#100` gets no swatch.** 0.11.1 stopped painting `#7250`, but three decimal digits still read as `#RGB`, so an issue
or pull request number below 1000 got a colored dot. Three digits are a color now only when all three are the same:
`#333` and `#000` keep their dot, `#100` and `#123` do not.

**A sub-agent launched inside `codemode` is counted and placed with the turn that launched it** (#102, thanks
@Pasitearko). Its notice names the nested call (`<codemode call>/3`), which tidy looked for among the turn's own calls
and never found, so the notice stayed a card of its own and the turn's summary left it out. The `codemode` call now
stands in for the calls its program made, once its result has said which ones those were.

### Changed

**Developed and tested against pi 1.7.0** (was 1.5.0). pi 1.6.0 made a component's rendered rows read-only and
cached; tidy never wrote into pi's rows, and its types now say so.

## [0.11.1] - 2026-11-22

### Added

**A quote's copy chip sits in the cell in front of its gutter** (`󰆒│ Note: …`). pi draws a blockquote as a `│`
gutter, and tidy had nothing to hang a chip from the way a fenced block's two rules carry one, so copying a quoted
note meant a drag. The chip takes the blank cell Markdown leaves in front of the border, so the border and the text
keep their columns and nothing re-wraps; it lights up under the pointer and shows a tick for a moment after the click,
the same as a code block's. What it copies is the block's own source, `>` prefixes and all: a reader who copies a
quote wants it to paste back as one, with the bold and the links that the rows only show the result of. A quote that
opens on a fenced block keeps that block's chip and gets no second one on the row, and a narrow quote with no blank
cell in front of its border keeps pi's rows. `cleanCopy` takes the glyph off a selection, as it takes the rules off.

**`userMessageFill`: your message's edges can take the whole width again** (#92). Before 0.11 the rail was two
full-width rules; 0.11 drew it with the frame's code, which hugs the text, so under the rail default a short prompt's
rules stopped short while the reply's ran across the screen. `true` takes them to the whole width in either style. The
text still wraps at `userMessageMaxWidth`, and the default keeps the hug.

### Fixed

**An image in an extension's message stays inside its frame** (#91). An image is one row with the picture on it and
blank rows that hold its height. tidy trimmed blank rows off the edges of an extension's body before framing it, so an
image at the end of a message (an attachment notice) lost all of its rows but one and was drawn over the frame's
bottom edge and the lines under it. A body with an image now keeps every row it drew. If you turned `frameMessages`
off to get around this, you can turn it back on: compactions, branch summaries, extension messages and `!` commands
get their frames back.

**Links are left as they were written, and `#7250` gets no swatch** (#94). `hexSwatches` puts its dot in before
Markdown reads the text, and the dot's escapes carry a `[`. In a link labelled `[#7250](…)` that bracket opened the
label instead, so the link read `39m #7250` and leaked part of its hyperlink sequence; in a URL whose anchor spells a
color (`…/page#fade`, `<https://…/#bad>`) the dot cut the link in two. A link's label, its URL, an autolink and a bare
URL now get no swatch. Four decimal digits are no longer a color either: the pattern read `#7250` as `#RGBA`, and in a
transcript it is a pull request or an issue every time. `#333` and `#000000` still get their dot.

**A pi build without two of pi's private methods no longer crashes on a mouse event** (#93). tidy finds a tool box's
body through `hasRendererDefinition()` and `getRenderShell()`. Pi-Bolt 1.3 replaced them, and rendering already fell
back to pi's own box when they were missing, but a pointer over a box called them from pi's input handler, where
nothing caught the error, and pi exited. The pointer now goes to pi's own handling, and the session starts with one
warning that tidy leaves those boxes' frames and clicks to pi.

## [0.11.0] - 2026-11-21

### Added

**`diffContext`: how much unchanged code an edit's diff keeps around each change** (0 to 4, default 4). pi writes
four lines on each side of every change and has no setting for it, so a small edit in a long file could still take a
dozen rows. Fewer lines are cut out of pi's diff text and the rest fold into one `...` row, in the two panes, in the
unified diff and in an edit inside a program's call list. Asked for by a viewer of the 0.10 demo. The unified diff
(`splitDiff: false`, or a box too narrow for panes) is now laid out by tidy from that text with pi's own renderer, as
the panes are: its path sits in the top border the way every other box's does, and its rows line up with the panes'
instead of sitting a cell further in.

### Changed

**One style for everything: `tidy.style`, `frame` or `rail`** (#65). A screen used to mix three looks: an opened run
hung its process on a `│`, the tool boxes on it were closed boxes, your message was a frame and the reply was rules.
Now one key draws every surface tidy puts an edge on — your messages, the final reply, tool boxes, thinking and error
boxes, compaction, branch and extension messages, your `!` commands. `frame` is the rounded box. `rail` is the same
box with its sides and corners taken away: the rules above and below stay, the label sits in the same cells and the
text keeps its column, so switching moves nothing. **`rail` is the default**: with fewer lines on screen the text is
what stands out. `style: "frame"` brings back the rounded boxes everywhere. The lines that say what belongs together are not a style and both
draw them: an opened run's line, which comes down into the reply's top edge and now ends in its bottom one, and an
open group's gutter. `userMessageStyle` and `finalReplyStyle` stay, as overrides for one surface (`frame`, `rail` or
`off`); unset, they follow `style`. `rules` reads as `rail`, which is what it now is. The old `rail` (rules plus a `│`
in front of the text) is gone, and with it `userMessagePaddingY` and `userMessageColors`: your message takes
`messageBorderColors.user` in either style, and a rail is drawn by the same code as the frame, so it hugs your text and
can sit on the right. In a rail reply a code block's rules join nothing and open in the column they close in
(`─ fish 󰆒 ───`). `frameMessages` no longer gates your message's frame; it only decides compactions, branch
summaries, extension notices and `!` commands.

**The transcript breathes.** tidy trims pi's blank rows off every message it draws, so a settled screen had almost
none: a run's summary sat on the reply's top edge, and one run sat on the one before it. The gaps are now tidy's own,
on one scale: none inside one thing, one row between your message and its run, two between runs. Folded, the reply
sits right under the run's summary. A closed reply frame keeps a row clear inside its top and bottom
edges. Opened, a run reads as steps: pi's blank row after a thought, which cut it off from the text it led to and left
it hanging under the step before, is gone, and each step that says something stands one row clear of the last
instead. The reply is the last step and stands clear the same way.

**One grey for the edges, colour where it says something.** Every message edge (the reply's, your message's, an opened
run's line, a code block's rules) is the theme's `border` grey, and the model's name on the reply is the one accent. A
folded summary's words are grey and each tool's icon wears its box's colour (`toolColors`), so `bash×5 · write×1`
still reads at a glance without the line shouting; an opened group's header takes back its `accent` marker and
`toolTitle` count. Thinking stays yellow. The new defaults are `messageBorderColors.assistant` and `.user` `"border"`.

**An open run's summary no longer repeats a failure count** its group line already shows; folded, it is still the
summary's to say. **deepseek's glyph is md-dolphin**, one cell and one colour like the other providers', instead of the
whale emoji.

**A change at the end of a long line is no longer cut off.** A source line wider than a pane — a long URL with a
query string, a long import list, a minified JSON value — was truncated on both sides. When the edit sat near the end
of such a line the two panes drew identical-looking text: the reader could see that the line had changed but not what
had changed, and the word-level emphasis was cut away with it. Now a pair the panes cannot show in full leaves the
columns and is drawn across the whole box — old above new, each wrapped onto as many rows as it needs, the number and
the bar on the first row, the row tint carried onto the continuation rows. Only a changed side breaks out (an
unchanged row has no change to lose, so it is still cut at the pane edge), and the decision is made per pair, so a
short edit next to a long one stays side by side.

**The panes are three columns wider.** The `old` / `new` header is gone: left is old and right is new, so it labelled
nothing, and its labels being three cells wide pushed the rule one cell off every row below them. The number column is
now the width of the file's highest line number instead of a fixed three, the bar sits against the digits rather than
after a gap, and the numbers are left-aligned.

Settings you wrote out keep their values: a `userMessageStyle`, `finalReplyStyle` or `messageBorderColors` copied from
an older README keeps that surface as it was and outranks `style`. Remove a key to follow `style` and the new defaults.

## [0.10.0] - 2026-11-19

### Added

**`fabric_exec` reads as the calls its program made**, the way a `codemode` script does (#86, thanks @cmz488). pi-fabric
keeps those calls on its own result rather than as tool rows, so tidy used to show one call where three had run, with
the program's first line where the arguments go. Now the folded row says what the program ran (`bash×2 edit×1`), the
group and turn summaries hang it on the entry (`fabric_exec×1 (bash×2 edit×1)`), and the opened box lists every call,
an edit's diff under its own row. Fabric's routine `native.load` calls are left out, as its own card leaves them out.

**Any tool can get the same call list.** A tool that runs a program and writes `details.calls` on its result —
codemode's shape, with optional `output`, `diff` and `cost` per call — is drawn like codemode and fabric, whatever it is
called. The README's new *Nested calls* section has the fields.

**A failure inside a program shows on a folded group** as `1 nested failed`, in red, the way the folded turn already
said it. A script that caught the failure and went on still succeeds, so nothing else on the line said it happened.

**A background sub-agent's notice comes home to the turn that launched it** (#59). billion-context's `acp_delegate`
runs in the background and reports when it ends, often after you have moved on to another prompt, so the report used
to sit in the middle of later work with nothing tying it to the call that started it. With billion-context's
`pi.subagents.notifyStructured: true` (0.1.216 and later), each report names that call, and tidy now draws it there: a
row under the `acp_delegate` call (`▸ ✓ researcher completed`) that opens to the full text on a click, while the turn's
summary counts the runs once each — `1 sub-agent failed` in red next to the other failures, `sub-agents 2 completed`
after the timings. A failure keeps its row even under a folded group. The report stays where it arrived whenever
nothing can own it: no launching call recorded, runs from different turns, a turn compacted away, or
`collapseTurns: "off"`. Only where it is drawn changes; the session and what the model reads are untouched, and resume
and `/reload` rebuild the same picture from the session.

**billion-context's reports are drawn as tidy's notices**, the way pi-subagents' are: the agent and how it ended in the
border (`researcher failed`), the text as the body, one line until clicked.

### Changed

**codemode's opened box is drawn from its record instead of from pi's rows.** It looks the same, with these
differences:

- `script · N lines` counts the script's lines, not the rows pi wrapped them into.
- The output's fold row says `N lines` unless the script returned several values (`N items`, as before).
- A script that called no tool still folds its script and its output, instead of showing pi's box unfolded.
- On a narrow box a call's duration stays on its row; it used to wrap onto a row of its own or go missing.
- A clipped argument is completed from pi's own record of the call when it has one, so a long command is no longer
  cut at 200 characters.

**Nested calls hang on the call that ran them, everywhere.** Two kinds of program in one group each keep their own
list (`codemode×1 (bash×1) fabric_exec×1 (edit×1)`); before, the first one named took everything. `N calls` counts what
the model called.

**`/skill:<name>` is drawn as your prompt.** pi showed a skill invocation as a `[skill] grill-me` box in the colours of
an extension's notice, above the turn it started, with anything you typed after the command in a second box under it.
It is now one user message, in your user message style (frame or rail, alignment, the time): `/skill:grill-me ▸` and the
text you typed. A click on it, or ctrl+o, opens the skill's own text inside it. `messageBorderColors.skill` is no longer
read: the invocation takes the `user` color.

### Fixed

**An opened thinking run inside a group lines up with its row, and no longer repeats it.** Its text used to start three
cells in from the rail, under the `thinking` label, with the row above still showing the same first sentence. It now
starts on the row itself and continues on the row's text column, the one an opened call's body already hangs on. Lists
and code blocks in the reasoning keep their own indentation from there.

**Everything hung under a row in a group starts on that row's arguments' column.** A background job's matched lines
(`· matched stderr: …`), an opened `process` call's body, and the jobs a script started each had a left edge of their
own, a few cells in from the rail, so they read as loose rows rather than as part of the call above them.

## [0.9.8] - 2026-11-15

### Added

**Markdown and LaTeX files read as documents.** A `write` preview and an expanded `read` now draw `.md` through pi's
own `Markdown` component, and `.tex` with highlighted source plus Unicode maths where `renderLatex` can draw it. A
reply's bare `\begin{align}` gets wrapped so pi picks it up at all, and a folded read preview picks up the current
theme when it is reopened. `tidy.renderMarkdown: false` and `tidy.renderLatex: false` bring back the source. Thanks to
@yuzhi535 for the implementation ([#83](https://github.com/Andy8647/pi-tidy/pull/83)).

### Changed

**An opened call hangs its body on its arguments, every tool now, not just bash.** It used to start three cells in,
so a read's path and the file under it sat at two left edges. Bodies give up as many cells as that column is deep,
and below about 84 columns an `edit`'s panes give way to pi's unified diff.

### Fixed

**A steer or a follow-up is a run of its own.** A message typed while the agent worked landed inside the same run,
under a summary that covered it, and a follow-up pushed the answer before it out of the fold. It now closes the run
it interrupted and starts a new one; a session saved earlier restores the same way. Thanks to @angribot for the report
([#84](https://github.com/Andy8647/pi-tidy/issues/84)).

## [0.9.7] - 2026-11-13

### Added

**A payload is highlighted as the language it is written in, not just shell.** 0.9.5 taught the tokenizer that a shell's
`-c` takes a script, which left the form an agent reaches for most often flat: `python3 -c "…"` came out as one
`syntaxString` token, twelve rows of the same green. A flag takes a program only when the word before it is an
interpreter, so `python3 -c`, `node -e`, `bun -e`, `ruby -e`, `perl -e`, `php -r` and `lua -e` now hand their payload to
pi's highlight.js, which paints it with the same `syntax*` tokens the shell around it uses. `-c` on `grep` or `sort`
still counts and checks: a flag on its own means nothing. Double-quoted payloads are read as code too.

**A heredoc's body belongs to the command that owns it.** `python3 - <<'PY'` used to tokenize its body as shell, so
`import pathlib` arrived as a command word with an argument. The body is now read whole, up to the line that ends it,
and highlighted as whatever the command before it runs: shell for `bash <<'EOF'`, python for `python3 -`, nothing at all
when no interpreter is named (`cat <<'EOF'` is data). An unterminated heredoc, which is every frame but the last while
the arguments stream in, is left alone.

### Changed

**A summary counts through a script.** `codemode×2` said how many scripts ran and nothing about what they ran:
the calls inside a script never reach the model as calls of their own, so the group header and the folded turn
summary named the wrapper and stopped there. Both now hang what the script did on the entry that ran it —
`codemode×1 (bash×4 read×2)` — while `N calls` keeps counting rows, so opening the group still shows that many.
Open, the group header drops the list, because each row below already names its own calls. MCP tools count as
their server (`chrome_devtools×2`) in both lists, top-level and nested, instead of `mcp×2` beside a server name.

**A command's own lines hang on its first word.** pi draws a shell command as one `Text`, so line two of a script
started at the frame's edge and read as the box's content rather than the command's body. Opened, the rows after the
first now start where the command does: after `$ ` in a box of its own, and under the icon and name when a group row
carries the command. The output under it takes the same column, so a call reads as one block. The body wraps that much
narrower, so no row grows past the frame.

**Folding a turn forgets what was open inside it.** A turn that was folded and reopened came back with every box and
every expanded thinking run still open, because the boxes were hidden rather than collapsed and the reasoning lives in
pi's own visibility switch. Hiding a call or a thought now collapses it: reopening a turn starts from the rows it
opened with, which is what folding a group already did for the boxes it holds. The `groupOpen` default and the output
budgets are untouched.

**A double-quoted `-c` payload is a script.** The outer shell expands `$HOME` before the inner shell ever sees it, but
what is displayed is still a script, and a six-row script in one colour is the thing 0.9.5 set out to fix. The quotes
stay strings.

## [0.9.6] - 2026-11-13

### Fixed

**An `edit` another extension registers keeps its file and its diff.** aft's hashline mode (`edit_mode: "hashline"`) takes
`{ patch }` instead of `{ path }` and brings renderers of its own, so the box showed no path chip, no file-type icon and no
panes: it stacked the tool's own `edited … (+a/-d)` row under a border that repeated the path. The file now comes from the
result's `details.files` and the diff from `details.diff` when the call carries neither — the same shape pi's own edit
result uses — and a relative path is resolved against the working directory, so the chip copies all of it. pi's own
`edit` is unchanged: its preview still wins while the edit streams, and a preview error still keeps pi's rendering.

**A `/reload` with new settings reaches every box and message.** The render caches named the options they read, field by
field, so an option no cache listed could leave the old frame on screen — 0.9.4's split diff ignoring a theme switch was
that bug. Each cache now records one revision that every option change bumps, so a setting added later needs nothing
remembered.

## [0.9.5] - 2026-11-09

### Added

**A color in a message gets a swatch.** A reply or your own message that names a color now shows a `●` painted in it:
`#7f849c`, `#f00` and `#7f849c80` for hex, `rgb(127, 132, 156)` / `rgba(…)` and `hsl(240, 10%, 15%)` / `hsla(…)`
for the CSS functions, commas or spaces between the parts. Alpha is ignored because there is nothing to blend against,
and named colors (`red`, `tomato`) are not matched at all: they are ordinary words in prose. Fenced code blocks,
inline code and thinking keep their text, so a shell comment that happens to look like a color stays a comment.
`tidy.hexSwatches: false` leaves the markdown to pi.

**A shell's `-c` script is highlighted as the script it is.** `bash -c 'set -e` plus five more lines used to arrive as
one string token: every row the same green, and no way to read the commands. A quoted argument after `-c` (or a
combined form like `-lc`) is now tokenized as shell code, three levels of nesting deep, with the quotes still read as
strings. Heredocs, double-quoted payloads and `grep -c 'x'` keep the plain string treatment.

**Words the grammar cannot name take a colour of their own.** Arguments, paths, globs, filenames and the value of
`VAR=value` / `--flag=value` were passed through uncoloured, so a path-heavy row was a wall of the terminal's default
foreground. They take `toolOutput`: readable, and clearly not the grey a comment gets.

## [0.9.4] - 2026-11-09

### Added

**A framed user message can stop short of the full width.** `userMessageMaxWidth` takes `"auto"` (the default, the
whole width), a fraction of it (`0.7`) or a column count (`88`). The text wraps earlier and the frame hugs the narrower
column, so a long prompt keeps the chat-bubble shape under `userMessageAlign: "right"` instead of spanning the screen.
The label still gets room to draw itself, so a cap narrower than the icon and time is widened to fit them. The rail and
the rules are full-width by design and ignore it.

### Fixed

**Split diffs now follow the theme's appearance.** Light themes get pale row backgrounds and stronger word highlights;
dark themes and older hosts keep their existing colours. No new setting is needed. Existing edit diffs also refresh
on theme switches and reloads, even when the added-text colour stays the same.

Thanks to @s5unty for the split diff fix, the `appearance` read and the instance-keyed cache included (#73), and to
@cheney12138 for proposing `userMessageMaxWidth` and the three value forms it takes (#58).

## [0.9.3] - 2026-11-08

### Added

**A message an extension draws itself now wears the transcript's frame.** `frameMessages` framed compaction, branch, skill and
pi's own custom boxes, but a custom message whose renderer returns a component was left exactly as the extension drew it —
on a default pi-subagents install, a full-width slab in `customMessageBg` sitting between two framed runs. The rows are still
the extension's, since nothing here can know where a label belongs inside them; the chrome is Tidy's. The frame, the kind's
color, the fill stripped, the blank edges trimmed, and clicks mapped back through the border to the component that drew the
row, so its own click still opens it.

pi-subagents' notices are drawn from the message rather than from its renderer: the border says who it is about and how it
went (`╭─  wiki-verifier failed ──╮`, `╭─  worker needs attention ──╮`) in that status's own color — green for a
completion, red for a failure, yellow for a stall — the message's own text is the body with the title line it repeats taken
out, one row of it shows until a click, and the plugin's `(ctrl+o to expand)` is gone because the row is already a header.
The label is read from `details`: `runs[]` on a completion notice, `event` on a control notice, and the same fields on the
other twelve types wherever they exist, so a notice that names nobody is still drawn, with the glyph alone.  
Session entries (`reply sent to …`) keep their extension's styling: they render through `CustomEntryComponent`, which pi does
not export, and the entry renderer registry answers whichever extension registered first.

### Fixed

**A background job's notifications no longer break the transcript.** `hideJobNotifications` has been on by default since
0.4.1, but it only applied with `collapseTurns: "off"`. 0.8.0 made turn folding the default, so from then on every
`[process] "ticker" matched stdout: READY` came back as a block of its own, between runs, on a default install.

The blocks are still not drawn. The part a job's row cannot hold is the matched log line; the row only carries the
pattern. That line is kept per job and drawn as a row under it, inside the group the job belongs to: `· matched stdout:
tick 5`, at most three, with `· +N earlier` above them, and only while the group is open. A folded turn says how many
arrived (`▸ … · 2 matched`), because the rows carrying them are inside it. The model still receives every message, and a
watcher that ticks every second costs a folded transcript nothing.

`hideJobNotifications: false` keeps the blocks and draws no rows, rather than reporting the same match twice. A
notification whose job has no row to absorb it keeps its own block, so nothing is lost: another session, a row not
rendered again after a `/reload`, a pinned call, `groupTools: false`, pi-processes not loaded.

## [0.9.2] - 2026-11-07

### Added

**A file box's path is one click away.** A `write` or `edit` box's top border carries a copy chip after the path
(`╭─ 󰛦 src/app.ts 󰆒 ────╮`): click it for `~/…/app.ts` on the clipboard, and the chip shows a tick for a moment. Under the
pointer it lights up and the pointer becomes a hand, like the code block chip. `icons: false` draws the word `copy`
instead, and a box too narrow for the chip keeps its plain border.

### Fixed

**Selecting a path on a box's border copied nothing.** A frame's top border was taken for chrome and dropped whole,
so a drag along the `write` or `edit` border produced an empty selection: no hint, and `ctrl+x` silently did nothing
because pi treats an empty selection as no selection. A top border's label now stays when it names a file, with the
corner, the padding rules, the title's icons and the chip taken off; a reply's `model 14:06` label is still chrome.

**The code block chip's hit range was one cell left of it on a framed reply** — the frame's padding was not counted,
which the four-cell word `copy` hid. It is measured on the drawn row now.

**A reply with no frame had a chip nothing answered.** `presentTurn` returns early when a message has no turn header
and no reply frame, and that return came before the layout and the mouse handler were installed: with
`finalReplyStyle: "off"`, and on every reply while it streams, the chip was painted and a click did nothing, hover included.
The early return now only takes the messages that have no hit target, so a reply without chrome keeps its fast path and a
reply with a chip gets the handler it needs. Thanks to @indesperate for the report and for the trace: the early return
was exactly where they said it was, and the three bugs it hid were found in the code they pointed at.

**A block on an open turn's rail had no joint and no chip.** The rules were matched after the rail went on, and a railed
row's `│` never equals a rule's own text, so the block kept a plain border and its chip was dead. The rules are measured
before the rail now: a block on the rail joins it (`├─ fish 󰆒 ────`) and its chip copies like any other.

**One block could stop every later chip in the reply, and a repeated block could copy the wrong one.** A rule was
recognised by the cells it was drawn with, so a block inside a quote or a list item (drawn narrower, with a `│` or a
`1.` in front) never matched, and no later block was matched either. On pi 1.5 a block pi has already drawn is reused
without `renderToken` running, so the blocks tidy knew about and the blocks on the rows drifted apart: with two identical
blocks and a third, the second chip copied the third block's text. The rules are matched by their shape and the blocks
are read from Markdown's tokens now. A rule too narrow for its label draws no chip and no longer gets an invisible hit
target on its last cell.

### Changed

**The copy chips are glyphs**: `󰆒` (md-content_copy) at rest and `󰌌` (fa-check) after a copy, instead of `copy` and
`copied`. They take one cell instead of four, so the rule around them is three cells longer. `icons: false` keeps the
words.

## [0.9.1] - 2026-11-06

### Added

**A reply's fenced code blocks are drawn as a section** (`tidy.codeBlocks`). The two fence rows become rules that
join the reply's frame or rail (`├─ fish copy ────┤`), with the language on the opening one and a chip beside it:
clicking it puts the block's own text on the clipboard, and the chip reads `copied` for a moment. Under the pointer the chip
lights up and the pointer becomes a hand, the same hover the folded rows use. The code rows stay
as pi drew them. A `diff` block goes side by side instead, under the same `splitDiff` switch and `splitDiffMinWidth`
as an edit's diff, and keeps the unified form on a row too narrow for two panes. A language highlight.js has no
grammar for gets the closest one that exists: `fish` is read as a shell, and `.env` and TOML as INI, where pi alone
paints them one flat colour. `tidy.codeBlocks: false` leaves pi's own fences. A pi whose Markdown draws its code
blocks itself (no `renderToken` to hook) is unaffected, and tidy says so once at session start.

**The run summary's counts wear kind glyphs, and its LLM time wears the provider's.** Folded, every `kind×N` and
the `LLM` timing get a Nerd Font glyph in front: the tool kind's own, and for the timing the same provider glyph
the reply's border draws, so both lines name the same vendor. `tidy.icons: false` turns them off. A row too narrow
to hold them drops the glyphs whole and falls back to plain `bash×8 · read×3`: no count is ever truncated to make
room for an icon.

**`codemode` has a kind glyph of its own** (`fa-code`) instead of the generic wrench.

## [0.9.0] - 2026-11-05

### Added

**`tidy.messageTimeFormat` sets how a message's time reads**, in user messages and the final reply's border (#59): `auto`,
or a pattern such as `"M月D日 HH:mm:ss"`.

**`tidy.messageHeaderStyle: "split"` sets a rule between who a message is from and its time** (#59):
`╭── model ── 13:09 ───╮`, in user messages and the final reply's border. The default stays `inline`.

**The final reply and user messages can have rules without side borders** (#56). `tidy.finalReplyStyle` and
`tidy.userMessageStyle` both take `"rules"`: a rule above and below and nothing beside the text, so a terminal's own
selection copies it clean too.

**`tidy.finalReplyStyle` replaces `frameFinalReply`**, which keeps working, and also takes `"rail"`: the rules plus a `│` in
front of the text, like a rail user message.

**`tidy.messageBorderColors.assistant` colors the final reply** (#59): its frame and an opened run's rail and marker, as a
theme color name or `#rrggbb`. The default stays `accent`.

### Fixed

**`bashResultLines` no longer depends on `highlightBash`.** With highlighting off, the setting was ignored and collapsed
bash boxes showed pi's 5 lines. They now follow the setting, whose default is 1. If you had highlighting off and want the
5 lines back, set `tidy.bashResultLines: 5`.

**`thinkingColor` accepts `#rrggbb`, as documented.** A hex value made every thinking row disappear.

### Changed

**The configuration reference is grouped by what each key affects**, and every key now says when it applies. It also
records two limits that were not written down: `diffLines` only works while an edit's diff is drawn as two panes, and
`hideJobNotifications` only works with `collapseTurns: "off"`.

## [0.8.1] - 2026-11-05

### Added

**Copies leave the frames behind.** Text selected in pi's fullscreen mode now reaches the clipboard without tidy's
frames, corners and rail glyphs, on select and with the copy key, with or without pi-starline (#56). A terminal's own
selection (shift or option and drag) never reaches tidy, so it still brings them along. If you relied on the old copies,
`tidy.cleanCopy: false` turns this off. Until pi-starline's next release, its copy key still handles the selections it
recognises, and its hint counts characters its own way.

**A rail message carries its icon and time in the top rule.** With `userMessageStyle: "rail"`, the user icon moves out of
the text into the top rule, next to the time the frame style already showed. `userMessageAlign: "right"` moves that label to
the right end of the rule; the rail and the text stay left. The text also sits one cell closer to the rail: a cell of pi's
padding that was meant to come off never did.

**`tidy.userMessageTime: false` hides a user message's time**, in both styles. The final reply's border keeps its own.

### Fixed

**An opened run draws fast again.** 0.8.0 slowed down an opened run by 40-90%: settled thinking rows were rebuilt on
every frame. They are reused now, which takes 20-46% off a frame in that state at 1,500 components. The render benchmark
now measures opened runs, which is how this got through.

**A short message's frame has room around its label.** The box was exactly as wide as the icon and time in its top
border, leaving a stub of border on each side (#49). It is now four cells wider.

### Changed

**The startup list may name `pi-tidy/src`.** The sources moved under `src/`. Nothing else changes for you.

## [0.8.0] - 2026-11-04

**A run now folds by default.** When a run ends, its process folds to one `▸ took …` line above a framed final reply.
This changes what you see on update unless your settings already name these keys. To go back:

```json
{ "tidy": { "collapseTurns": "off", "frameFinalReply": false } }
```

### Changed

**An opened run hangs on a rail.** The summary's marker moves to the first column, and a rail runs down from it into the
final reply's left border, in the reply's colour. Groups sit one cell in, boxes two. A box from `alwaysShowTools` joins
the rail of a group that is open right above or below it. The summary drops its call counts while opened, because the
group headers carry them.

**A group's rows are easier to scan.** The `✓` or `✗` follows the tool's name, so tool icons and the thinking brain share
a column. Thinking text is dim and runs up to the metrics column. bash commands are highlighted (`highlightBash`), and a
leading `cd` shows only its last directory (`cd …/pi-tidy && rg x`); the opened box keeps the full command.

**Rows say what happened.** A bash call that printed nothing says `no output`, and reading an image says `image`, where it
said `1 line`.

### Added

**`toolRowLines`.** Set it to `2` and a call that does not fit its row goes on to a second one: the rest of a long command,
or the next line of a multi-line one with `(+N lines)`. Calls that fit keep one row. The default stays `1`.

### Fixed

**Opening an always-shown box no longer throws thinking out of its group.** Opening a `write` or `edit` box moved its
step's thinking out of the group and took one off the `N thoughts` count.

**A failed run keeps its failure in view when it folds.** A run that ended in an error with no text folded the error away,
and only the summary's `error` was left.

**The hover band reaches the end of a clipped row.** It used to stop at the `…`.

**The metrics columns follow a result that lands late.** They were only measured again when a call joined the group.

**An opened row keeps its columns.** Opening a call moved its row one cell right, and opening a thought moved it two.

## [0.7.3] - 2026-11-03

### Fixed

**One reply, one group.** The first reply after pi started could show two `▾` headers, with some of its calls
under the second. Folding then kept both headers, in reverse order. A reply is one group again, whichever extensions
restyle your messages.

**Thinking stays under its group's header.** With `groupOpen: true`, a step's `thinking` row could sit above the
group's summary line instead of inside the group.

**An empty step no longer starts a new group** (#50, by dreanzy).

**Failed requests are framed, once.** A request that fails for good now shows its `Error: …` in the same
`╭─ error ─╮` box as other errors (#45). When pi retries, the attempts share one box that counts them
(`error ×3`), and pi's "Retry failed after N attempts" takes its place when it gives up. An error after part of
the reply, and an abort with Esc, stay as pi drew them. `tidy.dedupeErrors: false` turns all of this off.

### Changed

**pi can show you this changelog.** tidy now ships its changelog, so pi 1.5 can list what changed after an update.
pi starts showing it from the next update on.

## [0.7.2] - 2026-11-02

### Added

**A failed request is one framed row, not one row per retry.** pi reports its own errors — a failed request, an
extension that threw — by appending a plain row per attempt: `Error: 429: {"message":…}` three times for one
failure, provider body included, with no frame. tidy now keeps the first row of a repeated error, puts `×N` in its
border (`╭─ error ×3 ─────╮`) and hides the repeats, so one failure reads as one line. The surviving row is the only
record that a turn failed, so it stays; warnings and notes are not touched. `tidy.dedupeErrors: false` restores pi's
behaviour.

### Changed

**A summary box's label sits in the border, not on its own row.** Compaction, branch and expanded skill boxes
draw the `[compaction]` / `[branch]` / `[skill]` label on a row of its own; a custom message draws `[type]` the
same way. That row is a title, so it now goes into the top border next to the kind icon — `╭─ 󰊢 [branch] ───╮`
— and the blank row that separated it from the body goes with it. A collapsed skill box keeps its label inline:
there it shares the row with the skill's name. User messages are never touched: their first row is the user's
own text, which may well be a bare `[word]`.

## [0.7.1] - 2026-11-01

A rendering release: nothing changes on screen, the frame costs a fraction of what it did.

### Changed

**A row is measured before it is truncated.** pi-tui's `truncateToWidth` segments the whole string whether or not
anything is cut — 17 µs for a styled 100-cell row against 90 ns for `visibleWidth` — and every drawn row went through
it. Rows that already fit now skip it entirely; at 500 components with every tool output open that was 78% of the
frame. Measured on the benchmark fixture with every tool output open: 5.5 ms → 0.8 ms at 500 components, 21.2 ms →
2.6 ms at 1500.

**A settled tool's rows are drawn once.** An opened call rebuilt its body rows every frame — concatenation, trim and a
format per row — from a box that had not changed. They are now cached and rebuilt when the group, the pointer, the
tool's own result or the box under it moves. An active run, a partial call, a background job or a scheduled reveal all
still draw fresh, so streaming is unchanged.

**A turn summary is built once per turn, not once per frame.** Folding a run is now the cheapest state to render
instead of the most expensive: 3.8 ms → 0.53 ms per frame at 1500 components, where the summary used to iterate the
turn's messages and tools four times per turn per frame. It is rebuilt when the turn moves or a second passes.

### Added

**The render benchmark folds runs, and reports on the pull request.** `pnpm bench` now measures three states — tool
outputs closed, runs folded, tool outputs open — because turn folding is a different path, not a smaller version of
the other two. CI rewrites a single comment on the PR with the table, found by a marker in its body so every run
patches it rather than stacking a new one. Pull requests from forks skip that step, and a base older than 0.7.0
reports the PR's own numbers for the state it cannot render.

## [0.7.0] - 2026-11-01

### Experimental (opt-in)

Turn folding and final-reply framing are experimental and disabled by default. Updating does not enable
them. To try both, merge these keys into the `tidy` object in `~/.pi/agent/settings.json`:

```json
{
  "tidy": {
    "collapseTurns": "afterRun",
    "frameFinalReply": true
  }
}
```

The two keys work independently. Use `collapseTurns: "live"` to fold while the run is still active.
To disable them, restore `collapseTurns: "off"` and `frameFinalReply: false`. Restart Pi after upgrading
to load the new rendering patches.

**A run can fold to one summary.** `tidy.collapseTurns` takes `off` (default), `afterRun` or `live`. One run
follows steering, retries and automatic continuations until pi settles. Its summary sits at the top of the turn
and reads wall time, the main model's request time, the union of top-level tool time, per-tool call counts and
failure counts; failures stay named inline. Click it, or use `/tidy turn [N|last]`, to open the process; the row
stays in place and folds it again, with the pointer band and hand. `ctrl+o` still controls tool outputs and their
turn. Metadata is saved outside model context and restored on the active branch; older turns show `—` for the
timings they never recorded.

**Frame the final reply.** `tidy.frameFinalReply: true` frames only the settled final text, full width,
with that message's model and a dim italic `HH:MM` (`MM-DD` for older messages). It can be enabled without
turn folding.

### Added

**User frames carry a clock and can align right.** The clock appears next to the user icon. Set
`tidy.userMessageAlign: "right"` for right alignment; it defaults to `"left"` and requires
`tidy.userMessageStyle: "frame"` with `tidy.frameMessages: true` (both defaults).

**File tools put their title in the border.** read/edit/write boxes carry the kind icon and path in the top
border; the body starts with the result or diff. `write` no longer leaves a gap under its title.

### Fixed

- A framed `codemode` box puts its summary row in the top border, where read/edit/write put their path
  (`╭─ ✓ codemode bash×1 read×4  0.1s ─╮`), and the body starts with the script's fold row. It was the one box
  whose title stayed inside the frame.
- The final reply's border names the model that answered, not the provider (`╭─ 🐳 deepseek-v4-pro 14:03 ─╮`). The
  provider keeps the glyph. A model id too long for the border is clipped with `…` instead of dropping the whole
  label.
- Folded turns preserve tool group boundaries, so thinking counts and rows stay with their own groups after
  restoring or expanding a turn, including groups split by `alwaysShowTools`.
- Hovering a turn summary no longer highlights the first tool group header too, or vice versa.
- OSC 133 zone markers stay outside the final frame. A zone that started after the left border made Ghostty
  cache the row and paint the first answer line blank; selection then exposed stale copies of it.
- The final frame contains only the answer; the final message's thinking is not drawn inside it.
- A group's `N thoughts` no longer over-counts when a streaming step turns into a boundary: the run
  counted as a carrier is given back when its text arrives. Thanks to @ncuiigai for reporting the mismatch
  and tracing its cause ([#39](https://github.com/Andy8647/pi-tidy/issues/39)).
- A pinned, expanded edit no longer leaves pi's bare `Thinking...` above its box.
- Deepseek uses the whale emoji; Nerd Fonts has no brand glyph for it.

## [0.6.3] - 2026-10-31

### Added

**Tool groups can start open.** Set `tidy.groupOpen: true` to start each new group with its `▾` header
and one row per call, without opening the calls' full outputs. The default is `false`, so existing
setups stay unchanged. Clicking the header or using `ctrl+o`'s collapse-all keeps the group folded;
the setting only decides its initial state. Changes apply to new groups after `/reload`, and fold
state is not persisted across session restores. Thanks to @dreanzy for the proposal and implementation
([#37](https://github.com/Andy8647/pi-tidy/pull/37)).

## [0.6.2] - 2026-10-30

### Fixed

**A script's call whose arguments wrap reads as its summary, not as raw JSON.** Inside an open `codemode` box pi
writes each call's arguments as compact JSON, and wraps a row longer than the box onto the rows below it. tidy glued
those rows back together to find the arguments and put the summary in their place, but pi's box pads each row out to
its width, indents the next one and drops the space it broke at, so the glued text never matched the arguments and
the row kept pi's JSON, clipped with `…`. Below about 200 columns that was every `write` and `edit` and any long
`bash` command. The rows are now glued back with the one space pi dropped, and matched with spaces let through, so
the row shows the path or the command like the others, and its duration lines up with theirs again. A row that does
get clipped keeps its duration's colour: the clip used to take the colour with the arguments and leave the duration
white.

## [0.6.1] - 2026-10-30

### Changed

**A row you can click shows a hand.** The band that lights a clickable row under the pointer now comes with the
pointer shape to match: tidy asks the terminal for a hand (OSC 22) while a row is lit and for the arrow again when
none is, and puts the arrow back before pi leaves the alt screen. Ghostty, kitty, foot and WezTerm draw it; other
terminals ignore the sequence.

**A `codemode` box reads as its call list with grouping off, too**
([#27](https://github.com/Andy8647/pi-tidy/issues/27)). 0.6.0 built the call list into the group: with
`groupTools: false` the box was still pi's own — ten lines of script, the last eight calls, the head of the output
and a `Took` row. Now it is the same list in a frame of its own: the row a group would show for the call
(`✓ codemode bash×3 read×1  1 failed · 0.1s`) as its title, every call the script made, and the script and the
output folded to one row each that open on click and light up under the pointer. `ctrl+o`, or a click anywhere
else in the box, opens both. The list is drawn from a second, expanded rendering of pi's own renderer, so nothing
is cut short and pi's box is left as it was. The same goes for a grouped session with `codemode` in
`alwaysShowTools`. Each box keeps its list until something in it changes: 0.6.0 re-decorated every framed
`codemode` box on every frame, which on a session of 300 scripts cost about 38 ms a frame; it is under 2 ms now.
Thanks to @indesperate for asking for the call list in the first place and for noticing it was missing with
grouping off.

**Thinking is tidy's row with grouping off, too.** The thinking row was wired into grouping, so with
`groupTools: false` every step left pi's bare `Thinking...` floating over its box. The row has nothing to do with
folding calls: with grouping off each step's thinking is now the same `thinking` row a message that writes text
gets inside a group — the brain, one line of what it thought, a click to open it in its box — and the step loses
pi's padding rows the way it does with grouping on.

**An open thinking box carries its label in the border.** Opening a message's thinking used to keep the
`󰧑 thinking  Now demo…` row above the box, repeating the box's first words. The row now folds into the box's
top border, `╭─ 󰧑 thinking ───╮`, so the open box is one row shorter and still says what it holds; a click
anywhere on it, the border included, folds it back into the row.

### Fixed

**bash's `Command exited with code N` trailer comes off a failed call inside a script.** 0.6.0 said so, but
it only matched the row without pi's box around it: drawn for real, the row is one cell further in, and the
trailer stayed, two blank rows above it.

**Long sessions scroll smoothly again.** pi's fullscreen mode draws the whole transcript on every frame — every
wheel tick, every streamed token, every hover change — and three things tidy draws were rebuilt from scratch each
time. Edit boxes were the worst: the side-by-side diff had a cache with room for one diff, so with more than one
edit in the transcript each box pushed out the one before it, and every frame re-parsed and re-highlighted every
diff in the history. The lag grew with the number of edits, which is why only long sessions felt it. On a
1,500-message session with 121 edits a scroll frame took about 50 ms (pi on its own: under 1 ms); it takes about
1.4 ms now. The diff is kept per box, and so are each group's summary line and each message's thinking rows, each
rebuilt only when what it shows changes. Nothing looks different.

**…and with every box open, too.** With `ctrl+o`'s expand-all on, each opened call's rows went through a
trailing-whitespace regex that is quadratic on a padded row (the padding is followed by a colour reset, so it
never sits at the end), and the same session took about 250 ms a frame. It is about 24 ms now, with nothing
looking different.

## [0.6.0] - 2026-10-30

### Changed

**A `codemode` row says what its script ran.** Nested tool calls never become tool rows of their own, so the
folded row used to show only the script's first line. It counts them now: `codemode bash×3 read×1  0.1s`, growing
while the script runs, with a red `1 failed` when a call inside the script failed and the script caught it and
still succeeded.

**Inside the box, the nested calls read like tidy's rows.** pi draws them with the arguments as compact JSON;
they now carry the same kind icon as the outer rows, and the arguments become the same one-line summary
(`pwd`, `src/app.ts`, `(+12 lines)` for a multi-line one), read back from `result.details.calls`: JSON when the
200-character clip survived it, the surviving key when it did not, pi's own text when neither works. bash's
`Command exited with code N` trailer is dropped from a nested failure, where the error above it already says
what happened.

**The body opens as a call list.** Inside a group, a `codemode` box no longer dumps the script and the output:
the script folds to `▸ script · 13 lines` and the output to `▸ output · 4 items`, each opening in place on
click (and lighting up under the pointer, like every other row), with a dim rule between the sections and a
rail of its own down the body. The call rows take a name column and a duration column, and a nested
`process start` hangs inside the body with them. A script that called nothing folds the same way, using the
output's first marker (`==> text N/M <==`, `<console_output>`, `Script error:`) as the boundary. Nothing wraps
onto a second row: an argument that does not fit is clipped, and the duration is the part that never gives way.
pi's `Took` row is gone, since the row above the body carries the time. The output stays one block: a script
builds its `text()` items from whatever it computed, so an item can be a filtered, merged summary of several
calls and nothing ties it back to the call that fed it.

**`bash` takes the md-console glyph.** `fa-terminal` is missing from some monospace Nerd Fonts and drew as a
blank; `\u{f018d}` renders wherever the rest of the set does. The file-type map's `bash` entry was still on
codicons' terminal glyph, so shell files and the `bash` tool now agree.

**Group rows share a name column.** A call's arguments used to start wherever its name ended, so a list of
`bash` and `read` and `process` rows had a ragged left edge. The name is padded to the widest one in the group
(capped at 14 cells, so one long MCP name cannot push everything out of reach), and a thinking row's label
pads the same way so its text starts in that column too.

### Fixed

**No blank row above a framed message box.** pi inserts a `Spacer(1)` before a user message and before the
compaction, branch and skill boxes, and the frame added an empty row of its own on top of it: the box floated
one row below the transcript, and for the summary boxes that turned pi's filled padding row into a second blank
one. The top border is the first row now, for all four (the user message's `OSC 133` zone marker moved with it).
Custom messages keep the spacer, because pi puts no spacer in front of those and it is the only separation they
have.

**A click on message text lands where it is drawn** ([#30](https://github.com/Andy8647/pi-tidy/pull/30), by
@s5unty). Trimming the message edges and restyling a thinking run changed the layout, but the mouse regions
kept using the untrimmed one: an interactive Markdown element such as pi-code-render's `[COPY]` had a click
target a few rows off, and a click outside a thinking run was swallowed instead of reaching the Markdown, which
left raw code unfoldeable. Rendering and hit testing now go through the same component tree, with one
coordinate transform for the trimmed rows.

## [0.5.0] - 2026-10-30

### Changed

**User messages are tidy's now, in a frame that hugs them.** pi-starline used to restyle user messages, tied to its
editor switch: turning Starline's input box off sent the transcript's prompts back to pi's filled block. They are
tidy's to draw now, independently of Starline, and by default (`userMessageStyle: "frame"`) in tidy's rounded frame,
as wide as the text plus its inset — a one-word prompt gets a small box, a long one stops at the screen's width —
with the user icon set into the top border (`╭─  ───╮`), so the text starts clean and copies without it. The
border is `messageBorderColors.user`.

`"rail"` keeps the look pi-starline drew: a full-width rule above and below, an accent `│` and (with `icons`) the
user icon in front of the text, later rows hanging under it; `userMessagePaddingY` and `userMessageColors` (`rail`,
`rule`; theme names or `#rrggbb`) tune it. `"off"` leaves pi's look. Both styles render pi's own Markdown child, so
markdown transformers keep working. `frameUserMessages` is no longer read: `true` asked for what is now the default.
pi-starline 0.9 drops its own version; with an older pi-starline, Starline's still draws on top.

**Your own `!` commands get a frame, marked as yours.** pi drew `!` / `!!` runs between two full-width `bashMode`
rules, which read like the agent's bash box without its frame. Under `frameMessages` they now get tidy's rounded frame
with the user icon, the `!` or `!!` that was typed in place of `$`, and the user messages' color — the agent's bash
box changes color with its state, this one does not, and pi's own `Running...` / `(exit N)` / `(cancelled)` rows report
the outcome. `!!` stays dim. The 20-row preview and `ctrl+o` are pi's, unchanged.

## [0.4.14] - 2026-10-28

### Fixed

**Background jobs started through codemode are tracked too.** Nested `process start` calls now keep
independent status rows under their calling tool, including multiple processes started by one script.
Completion and log-match notifications fold into those rows instead of appearing separately. A script
failure does not discard jobs it already started, and saved associations survive session restoration.
Direct starts and processes without a corresponding row keep their existing behaviour.

**Each nested process has its own hover and expand target.** Clicking a process no longer expands
codemode. It opens that process's command, working directory and the last 20 output lines; expanded
logs update as output arrives. Closing one process leaves its siblings and the script unchanged.
The group header and collapse-all close child details too. Unavailable logs are reported explicitly,
and process output is stripped of terminal control sequences before display.

## [0.4.13] - 2026-10-27

### Fixed

**The group header keeps its click when a thinking run above it is expanded.** `installCarrierMouse` answered an
expanded run before it looked at which row was hit, and the summary line is drawn by the same component, so
clicking `▾ 3 calls` folded the run instead of shutting the group: the header stayed `▾` and the reasoning
disappeared. The fold now only answers on the run's own rows.

## [0.4.11] - 2026-10-24

### Fixed

**A user message keeps its own padding while tools are folded.** Grouping trims the blank rows pi pads every
message with, so a folded group sits against the line above it. A user message is not one of those: it is a
filled box whose first and last rows are padding *with a background fill*, not empty rows, and the trim
stripped them as well — the highlighted bubble hugged its text on both sides and the `▸ 2 calls` header
pressed against it. The boundary wrapper gained an `untrimmed` branch, and the messages that are pi's own
padded boxes (user, plus custom in the same shape) take it. Assistant steps keep their edges compacted
around a group, which is what the compacting was for.

No setting was added: keeping the padding is now the only behaviour, because the tight version was a
mistake for messages rather than a preference.

Reported by @bumaociyuan (#17) and @frostime (#19); the fix is @bumaociyuan's `untrimmed` change from #18.

**Settings are read from the native home directory.** Before `PI_CODING_AGENT_DIR`, the fallback was
`${HOME}/.pi/agent` with `/tmp` behind it, so a Windows session without `HOME` looked in `/tmp/.pi/agent` and
silently ran on defaults. It asks `os.homedir()` now, which is right on Windows too.

## [0.4.10] - 2026-10-23

### Fixed

**A multi-line argument no longer paints the rows below it off by a line.** A row is one string in the lines
array the renderer hands back, and the summary took a call's `command` apart at its first newline but passed
every other argument through whole. So a tool whose first string argument is a script
(`chrome-devtools_evaluate_script`'s `function`, most MCP tools) returned a "row" with real newlines in it:
the terminal drew four physical rows where pi's frame counted one, and every row below painted off by the
difference. What you saw was the last few lines of a script sitting in the middle of the transcript, with
`Working` wedged between them and the durations stranded on their own rows.

Every argument now goes through the same rule: first line, then `(+N lines)` for the rest, trimmed. That is
also what the collapsed row has always claimed, so a script now reads as `evaluate_script () => { (+3 lines)`.

## [0.4.9] - 2026-10-23

### Fixed

**A thinking row no longer takes the whole message with it.** An assistant step streams as a carrier and
becomes the group boundary when its text arrives, and the click handler installed while it was a carrier
stayed on the component: it answered "this is my row" for every `y`, and consumed the click. So on any
message that had streamed its thinking, clicking the text (a fenced code block included) opened the
reasoning instead of reaching what was under the pointer. The handler now records the rows it actually
drew each frame and hands everything else back to the handler it replaced.

**One row under a thinking row no longer toggles it.** pi places its own regions on the untrimmed
layout, and the padding rows this extension trims away move every row by one, so a click on the first
line below a run landed on pi's hidden label. The runs are ours once restyled — the click table covers
every one of them, open or shut — so a click that misses them all now falls through instead.

## [0.4.8] - 2026-10-23

### Added

**Thinking is a row inside the group, and it stays live while it arrives.** A model step that only
thinks and calls a tool used to vanish when you opened a group: its `Thinking...` label was hidden, so
the transcript showed the call but nothing about the reasoning behind it. Now that step is a `thinking`
line under the `│` gutter — a brain, the word, then one line of what the model actually thought, above
the call it belongs to and in transcript order, at one consistent height whether the group is folded or
open. The summary line counts the runs (`▾ 5 calls · bash×3 · 🧠 4 thoughts · 1 failed · 1.3s`),
which while folded is the only sign the reply did any thinking at all.

- While a run is still arriving, the group keeps one line beneath the summary: a sliding window over the
  *tail* of that thinking, so the newest words are what you see and the row takes the full width. It
  moves on a 300ms tick rather than per frame — pi repaints ~30x/s, and a window recomputed on every
  paint slides a cell per token, which read as flicker — and the cut lands on a word break. The summary
  says `◐ thinking` while it runs and goes back to `N thoughts` once it stops; the row itself does not
  animate. A message's thinking **outside** a group (the label above its text, or a turn that has not
  called a tool yet) is live on the same terms, except that it has no summary above it, so the row wears
  the spinner itself.
- Live means three things at once: an agent run is open (`agent_start` … `agent_end`/`agent_settled`,
  tracked in a live slot so `/reload` reaches the patches), the message is still streaming, and its text
  grew inside the last 1.5 seconds. Growth is the signal that cannot lie — a run that stops sending
  tokens goes quiet on its own — and a repaint is scheduled for the moment the window lapses, because by
  then pi may have nothing left to paint. A restored session never looks live: a component that arrives
  with its text already finished did not grow in front of us.
- A click on the row opens that step's thinking: pi renders its own text, untruncated, inside the same
  rounded box a tool result gets — the border uses the new `thinkingColor` (default `warning`). Another
  click folds it back. pi's `thinkingVisibilityOverrides` is the switch behind it, so pi's own click and
  ours cannot disagree about what is open. A message that is nothing but thinking toggles on any click,
  and the hit map is shifted with the rows when padding is trimmed — pi's own region measures the
  untrimmed layout.
- A message with both thinking **and** text is the group boundary, and its `Thinking...` label used to
  float above the text as bare italic. It now wears the same row — same colour, same format, same
  preview — right where pi draws it, above the text. Its run is **not** added to the group's count: the
  group lists only the runs it folded, and counting one that renders above the text would promise a row
  that opening the group cannot show.
- The summary line of an open group is carried by the leading thinking row when there is one — a carrier
  renders *before* its own call, so the header would otherwise land under it. Folded, the first call
  still carries the line, which keeps the group's first frame from being blank.
- pi's `hideThinkingBlock` setting is deliberately ignored: the row is the same whether the setting is
  on or off, and a click is the one way to read the text. One behaviour, not two.
- The brain is `nf-md-brain`, **U+F09D1** — not the emoji 🧠, which is in no monospace Nerd Font and
  falls back to a two-cell colour glyph that breaks the row it sits in. The preview is capped at **56
  cells**: filling the row turned a glance into a paragraph wedged between the calls.

### Changed

**An opened call keeps its row.** It used to *become* a box: the row vanished and a framed block took
its place, which made a group hard to follow — the thing you clicked disappeared. Inside the group the
rail already says what belongs to what, so a box there was a frame inside a frame. Now the row stays
where it is (the anchor never moves), takes a tick off the rail (`├─`) and its output hangs underneath —
without repeating the command, which the row already spells out. Boxes are kept where they earn their
keep: an `edit`/`write` call (never folded into a group), and a message's own thinking outside one —
where the expanded run now keeps its `thinking` title above the box.

**The metrics sit in columns.** `1 line` / `12 lines` and `2.0s` / `0.1s` used to start wherever the
arguments happened to end, so a group read as a ragged block of numbers. The note and the duration are
now padded to the group's widest of each and the whole tail is right-aligned, so every row ends on the
same cell.

**No padding rows left anywhere in the transcript.** The gaps were not the box's spacer but pi's own
message padding: a user message draws a blank row above and below its text, and an assistant text
message starts with a `Spacer`. Every message block is now trimmed at both edges — a reply sits directly
under the prompt, and a group line directly under the text that introduced it. The OSC 133 zone markers
that ride on those dropped rows move onto the rows that survive, so shell integration (prompt placement,
`Ctrl+Shift+Up`) is unaffected.

### Fixed

**A tool row now spends the terminal's width on the command.** The argument column was a fixed 60 cells
and the row was cut at the right edge afterwards, which meant on a narrow terminal the
`51 lines · 1.6s` went first and a chopped command stayed behind — and on a wide one the command was
still cut at cell 60 with 80 cells of row left empty. The row now measures what it has: the arguments
fill the space left after the tail, the `(+12 lines)` marker is dropped before the command is shortened,
and the tail only gives way when there is no room for both.

**A grouped box no longer opens with a blank row.** pi puts a blank line between a call and its output;
under the gutter that read as a hole between the row and the box. Inside a group the blank is dropped
and the click geometry follows it. The split-diff body lost its own blank row under the `↳ diff +N -M`
summary too: a 20-row diff box was spending three of them on air.

## [0.4.7] - 2026-10-21

### Changed

**The copy no longer says "Claude Code-style".** The comparison set the wrong expectations and invited
the wrong argument: the parts that carry this extension — split diffs with word-level emphasis,
failures pinned at level 1 while the rest of the group is folded, live background-job rows, the
per-tool never-fold list — do not exist there. The README, the npm description and the cover now say
what the extension does instead of what it resembles. `claude-code` stays a search keyword, because
that is what people type when they want this interaction.

The cover also shows the split edit diff (`old │ new`) rather than the old stacked one, at 16:9.

## [0.4.6] - 2026-10-20

### Fixed

**Tidy no longer registers any tools, so sandbox extensions can load alongside it.** Registering a
tool under a built-in name is a hard failure in pi (`Tool "write" conflicts with
…/pi-tidy/index.ts`), and Tidy did it for `bash` (to highlight the command row) and, since 0.4.4, for
`write` (to make the preview height a setting). Any extension that legitimately owns those tools — a
sandbox such as pi-playpen, which must wrap execution or lose its enforcement — could therefore not
be installed at the same time. Both now travel as a `pi.registerToolRenderer()` resolver: the
installed tool keeps execution, schema, shell and result renderer, and `next()` hands Tidy the
downstream renderers so the call row can be replaced and the collapsed preview budget lowered on top
of whatever it returned.

- `bash`: the command row is still syntax highlighted and still folds to one line while collapsed,
  and `bashResultLines` still caps the output preview. The `startedAt`/`endedAt` state pi's own
  result renderer reads for its `Took 1.2s` footer is still maintained (we own the call renderer, so
  nobody else would). `highlightBash: false` leaves bash completely untouched.
- `write`: unchanged behaviour, now on top of whichever result renderer is downstream instead of
  pi's built-in one.
- `pi ≥ 1.3` is required for those two features. On an older pi they are skipped and a single warning
  names what is unavailable, and only when the setting was actually changed away from pi's own
  default — someone who never touched `writeLines` is not lectured.

Thanks to @s5unty for the diagnosis, the constraint that made the alternative (asking a sandbox
extension to stand down) unacceptable, and the write half in #8.

## [0.4.5] - 2026-10-20

### Added

**`diffLines`: the edit box's height is a setting.** pi's edit renderer draws the entire diff, collapsed
or not — a large edit owns the screen no matter what `alwaysShowTools` says. The collapsed box now
draws at most `diffLines` rows (default 20), windowed at the *first changed line* with a third of the
budget of context above it, and closes with `… (N more lines, M total, ctrl+o to expand)`. Cutting at
the top of the diff would hide the change itself on a large file, which is why the window follows the
first change instead. `ctrl+o` draws all of it; `0` keeps just the `↳ diff +N -M` summary.

**Hover on folded rows.** Pointing at a group summary line turns `▸` into `▶` and tints the row;
pointing at a call row in an open group lights that row and shows a `›` at its end. The whole row is
the click target, so the whole row lights up. Nothing is consumed — pi still receives the packet and
drag-selection across rows behaves exactly as before — and the band is dropped the moment the pointer
leaves, via a wrapper over the alt screen's mouse handler. Only available with 1003 all-motion
tracking, which pi enables outside tmux/screen; inside a multiplexer the rows simply never light up.

### Changed

**Failures stopped shouting, and stopped taking up room.** A folded group used to hang one red row
per failed call under its summary. In a 50-call reply with two failures that is a three-line "folded"
group — the fold accomplishes nothing — and three reds (`1 failed`, `✗`, `exit 1`) described one probe.
Now level 0 is one line again: the summary carries `2 failed` in red — the colour is the signal, no
cross beside it — and the failed rows wait in level 1 with the rest. Open the group and each failed row shows its own `✗` (the count goes `muted`,
so red appears once at either level), its note in `muted` (`exit 1` is data, not an alarm), and — for a
failure that printed nothing at all (`sed` on a directory, a `test`, anything that only exits
non-zero) — a whole row dropped to `dim` while keeping the red glyph. A timeout or an abort counts as
something to read and keeps full contrast. The expanded box's red border is unchanged.

## [0.4.4] - 2026-10-20

### Added

**Side-by-side edit diffs.** An edit's diff is now two panes, `old │ new`, with line numbers on both
sides, a coloured bar and a tinted row for every changed line, and the changed words emphasised
inside the line. pi hands its edit renderer a unified diff string, so the panes are re-derived from
that string (the rendered lines are not reversible) and the row tint is mixed from the theme's diff
colours — it follows whatever theme is active. Removed and added blocks pair row by row, so a
replaced block reads as before/after instead of two stacked runs. Below `splitDiffMinWidth` (72 by
default) the box keeps pi's unified diff; `splitDiff: false` turns it off entirely.

The frame keeps the tinted rows' background fill and strips every other one, so the box stays
transparent everywhere else.

**`writeLines`: the write preview's height is a setting.** pi's write box hard-codes ten lines of the
written file while collapsed. The tool is re-registered (the same way bash already was) with a
configurable budget: `"writeLines": 10` is pi's number, `0` keeps just the header until `ctrl+o`.
`alwaysShowTools` remains the switch for whether edits and writes show their own box or fold into
the group — `[]` folds both.

## [0.4.3] - 2026-10-19

### Changed

**A cover image, a demo video and screenshots.** The README opens with a cover
and links a 40-second demo; `pi.image` and `pi.video` give the
[pi package gallery](https://pi.dev/packages) a preview instead of a line of
text. The media live in `assets/` on GitHub and stay out of the npm tarball.

## [0.4.2] - 2026-10-19

### Changed

**Renamed to pi-tidy.** `@andy8647/pi-toolbox` said nothing about what the
package does and sat under a personal scope; it is now the unscoped `pi-tidy`,
and the repository is `Andy8647/pi-tidy` (GitHub redirects the old URLs). Swap
the package with `pi remove npm:@andy8647/pi-toolbox && pi install npm:pi-tidy`.
Settings move to a `"tidy"` key; the `"toolbox"` key is still read, so existing
configs keep working. The old package is deprecated with a pointer here.

**Peer dependencies are `*` again**, as pi asks of extensions. 0.4.0 set them to
`>=1.1.0`, but npm treats a peer conflict as an error for the whole install, so
one mismatched range can block every package in pi's directory — an older pi
now gets a warning at session start instead.

## [0.4.1] - 2026-10-19

### Added

**Background jobs on the row that started them.** A `process start` call
(pi-processes) finishes in milliseconds while the process it started runs on, so
the row used to say `✓ … 0.0s` and the process's life showed up as separate
`[process] …` messages further down. The row now tracks the process:
`◐ process ticker  running 12s · READY matched`, changing in place to
`✓ … exited 0 · 20s`, `✗ … exit 1 · 3s` or `⊘ … killed SIGTERM · 3s`. A running or
failed job keeps its row under a folded summary, which spins and counts them
(`▸ 5 calls · … · ◐ 1 running`); failed jobs count toward `N failed`.

The job's notification messages are no longer drawn once its row shows them —
pi-processes still delivers them to the model, toolbox only skips drawing them;
a job without a row (one started from `/ps`) keeps its messages. A reloaded
session is rebuilt from those persisted messages, and a job pi-processes no
longer knows (a session from an earlier pi) reads `not running` instead of
spinning forever. The spinner turns once a second for a job's first five
minutes, then stands still and the clock ticks once a minute, so a dev server
left running for hours doesn't repaint the transcript every second.

This is an adapter: pi has no notion of background jobs, so `background-jobs.ts`
has a small provider interface and pi-processes (its `processes:*` event
protocol and `ad-process:notification` messages) is the first provider. If that
protocol changes, rows simply go back to plain tool rows. New options
`backgroundJobs` and `hideJobNotifications` (both default `true`).

### Fixed

**A quick call flashed a row under the summary.** A folded group shows the row
of a call that is still running — so a call that ran for 40 ms popped out under
`▸ 4 calls` and folded back a frame later, and a `process start` stopped within
a second did the same. A running call (or job) now gets its row, and its
`running …` mention in the summary, after one second; long commands still
surface, quick ones never move. Likewise a step still streaming its thinking in
the middle of a group no longer flashes `Thinking...` under the summary before
its tool call arrives; at the start of a turn, with nothing folded yet, the label
still shows.

The README's "No mouse handling" section described a design removed long ago
and contradicted the click support; it's rewritten, along with the broken
screenshot placeholder and a duplicate border-color bullet.

## [0.4.0] - 2026-10-19

### Added

**Grouped tool calls: one line per assistant segment, three levels deep.** A reply
that ran six tools used to cost six boxes; it now costs one line —
`▸ 6 calls ·  bash×4  read×2 · 1.2s` — with the per-tool icons toolbox already
uses for call rows. Clicking the line turns it into a `▾` header with exactly one
row per call under a `│` gutter
(`│ ✓ bash  cd ~ && python3 - <<'PY' (+26 lines)  0.1s`); clicking a row opens that
call's full box (still on the gutter, so it's clear which group it belongs to),
clicking the box folds it back into its row, and clicking the `▾` header folds the
whole group — boxes included — back to its summary line.

Edits and writes never fold. Their diff is the thing you want to see, so they keep
pi's own box and end the group before them; the calls after an edit start a new
group, which keeps the transcript in order. New `alwaysShowTools` option (default
`["edit", "write"]`, `[]` folds everything).

A group is everything between two boundaries: a user message, or an assistant
message with visible text. The text always renders, so a reply that drifts is
still visible, and each segment keeps its own summary. pi gives every model step
its own assistant message, and a step that only calls a tool has no text — those
steps don't split the group, and their `Thinking...` label folds away with it,
reappearing next to that call's box when you open it. The running tool keeps its
own row under the summary so a long command doesn't look frozen.

Running and failed calls keep their own row under a folded summary — a failure
should never hide inside `▸ 6 calls` — and the summary counts them
(`▸ 6 calls · … · 1 failed · 1.2s`). Clicking any row opens that call's box,
including those two under a folded summary. Every row also says what the call
produced, Claude Code style: `12 lines`, `3 matches`, `no files`, `exit 1` for the
built-in tools (truncated output reports the original total); other tools get no
note rather than a guessed one.

`ctrl+o` expands every box (thinking included, like pi's native transcript), and
pressing it again folds every group back to its summary line; pi's own click on a
full box folds just that box. Membership is derived at render time from transcript
order, so groups survive a session reload without persisting anything. New
`groupTools` option (default `true`).

### Changed

**Requires pi ≥ 1.1.0** (peer dependencies were `*`). Component mouse events
arrived in 0.86 and tool durations in 1.1.0; on anything older the groups can't
be opened and the summary has no times. The dev dependencies moved from 0.82 to
1.3, so the tests now run pi's real click dispatch instead of a stand-in — the
stand-in is how a `button: "left"` vs `0` mismatch went unnoticed.

**Settings apply on `/reload`.** The prototype patches are installed once per
process, and used to keep the options of the first load; a reload's new settings
(including `enabled: false` and `frameMessages: false`) were silently dropped.
The patches now read their options from a global slot each load updates.

**Bash call rows collapse to one line by default.** The call row rendered the
command verbatim, so a heredoc (`python3 - <<'PY'` plus forty lines of body) or a
long `&&` chain filled the box before the command had even run, pushing every
previous tool call off screen. The collapsed row now shows the first line only,
cut at 100 characters (pi's own `COLLAPSED_ARGS_CHARS`, so bash folds like every
other tool), followed by `(+N more lines, ctrl+o to expand)`. `ctrl+o` still
gives the whole command back.

**Collapsed result previews shrank to one line too.** pi's bash renderer caps the
collapsed output at a hard-coded `BASH_PREVIEW_LINES = 5` with no setting, so even
a one-line command cost five output rows. The collapsed view now keeps a single
row and `ctrl+o` still brings back all of it. New `bashResultLines` option (default
`1`, `0` hides output until expanded) — applied by lowering the budget on the
`VisualLinePreview` pi built, so timers, truncation warnings and image fallbacks
stay pi's own.

`frame.ts` is split by job (`frame-draw.ts`, `tool-frame.ts`, `tool-group-view.ts`,
`message-frame.ts`); it keeps re-exporting the same API.

### Fixed

**Clicking a framed box toggled the wrong row — or nothing at all.** pi maps a
click on a box through its own unframed layout, and for `renderShell: "self"`
tools (edit, and MCP tools via pi-mcp-adapter) through a height that only pi's
own render records; toolbox replaces that render, so those clicks were always
dropped. Clicks are now translated through the frame's geometry into the source
component's coordinates and reach pi's own toggle.

`formatBashCallHighlighted(args, theme, options?)` takes the new third argument
(`{ expanded, maxChars, hint }`); omitting it renders the full command, so
existing callers are unaffected. `collapseBashCommand` is exported for tests.

## [0.3.3] - 2026-10-05

### Fixed

**A running tool box no longer freezes on a stale frame.** The frame cache
keyed on `(line count, first line, last line)`; tool boxes are bordered by
constant frame and padding rows, so any change confined to the middle left the
key untouched. A `sleep 580` bash call kept showing `Elapsed 0.0s` until
something else — a click expanding the box — invalidated the cache. The same
hole hid streaming output that stayed on the same number of lines. The cache
now compares the lines it framed, which costs a pointer comparison per row
while `Box`/`Text` hand back their cached arrays. The message and container box
caches, which shared the fingerprint helper, were made sound the same way.

Also: framing no longer writes into the line array `Text` returns from its
cache (`content[0] = row` on an untrimmed array duplicated the kind icon on the
next render).

## [0.3.2] - 2026-09-22

### Removed

**The `collapseAnchor` option and its `(ctrl+o to collapse)` row are gone.**
The row existed because, before Pi 0.86.0, the only way to close one expanded
box was `ctrl+o` collapsing every box at once. Pi now toggles a single tool
box (and compaction/branch/skill message boxes) on a click anywhere in its
content, so the anchor row is redundant. A `toolbox.collapseAnchor` key in
`settings.json` is ignored.

## [0.3.1] - 2026-09-20

### Fixed

**File icon placement for home-relative paths.** pi's `renderToolPath`
shortens `$HOME` to `~` in the display text, so an edit on
`~/.pi/agent/settings.json` never contained the raw args path — the icon
fell back into the prefix (`✏️{} edit ~/.pi/...`) instead of sitting in
front of the path. The matcher now tries both the raw and the `~`-shortened
form.

### Added

**File icons render in their brand colors, with full-set coverage.** The
icon map now contains the complete nvim-web-devicons set — 736 extensions
and 1172 special filenames — each with its brand color applied as a
truecolor escape (TypeScript blue, Rust orange, Go cyan, ...), like lazyvim
and yazi. Unknown extensions fall back to an uncolored generic file icon.
Tool-kind icons (FA glyphs) intentionally stay uncolored; they follow the
call row.

### Changed

**The call row drops the tool-name word for file tools.** With the kind
icon in front, ` 󰛦 edit ~/x.ts` reads choppier than
` 󰛦 ~/x.ts` — the word is redundant, so read/edit/write rows are
just `kind icon + file icon + path`. Rows that don't start with the tool
name are left untouched.

## [0.3.0] - 2026-09-19

### Added

**Message boxes get the same rounded transparent frame as tool boxes, each
kind in its own border color.** User messages, compaction and branch
summaries, skill invocations, and extension custom messages previously kept
pi's default filled-background bars, since they never go through
`ToolExecutionComponent`. Their components are now patched the same way.
User messages keep their OSC 133 zone markers, and custom messages rendered
by an extension-provided renderer are left untouched — the renderer owns its
styling.

**Tool boxes can take per-tool border colors and Nerd Font icons.** A
successful box uses its tool's configured color instead of green (pending
stays grey, errors stay red, unlisted tools take the theme accent), and every
box's call row leads with a kind icon — file tools put the target file's
nvim-web-devicons glyph right in front of the path (`write /tmp/x.ts`
renders `  write 󰛦 /tmp/x.ts`).

New settings under `toolbox`: `frameMessages` (default `true`) toggles the
message frames; `frameUserMessages` (default `false`) opts user messages in
— they are skipped by default because pi-starline patches the same
prototype, and two render patches on one prototype fight over the output;
`icons` (default `true`, requires a Nerd Font) toggles the icons;
`toolColors` maps tool names to success border colors (replaces defaults
when set); `messageBorderColors` picks a border color per message
kind — `user` (`toolTitle`), `compaction` (`customMessageLabel`), `branch`
(`mdCode`), `skill` (`accent`), `custom` (`warning`). Values are theme fg
color names, so they follow the active theme; tool boxes keep their
status-driven grey/green/red.

## [0.2.3] - 2026-09-18

### Fixed

**Bash syntax highlighting can no longer freeze the whole interface.** A `#`
that was neither at the start of a word nor inside quotes — `fill:#242f60`,
`a#b`, `url#frag` — was treated as a word break that no branch handled. The
scanner stopped advancing and pushed empty strings until the process ran out of
memory. Because the call row is re-rendered on every tool-argument delta, a
streaming command containing one of these deadlocked the TUI: 100% CPU, no
repaint, `ctrl+c` unresponsive, and the session file stopped updating. The
process could not recover on its own and survived closing the terminal tab.

Bare `\r` and other non-space whitespace (`\u00a0`, `\v`, `\f`) reached the same
dead end, because they are word breaks too.

The tokenizer now keeps a mid-word `#` inside the word, and the scanner can
never loop without consuming a character — an unhandled break character is
emitted as plain text instead of spinning. `test/bash-highlight.test.ts` covers
the reported shapes, a heredoc with a hex colour, and 400 randomized inputs
containing `#`, `\r` and non-ASCII spaces; every case asserts termination (a hang
is detected by a worker deadline) and that no character is dropped.

## [0.2.2] - 2026-08-10

### Added

**A collapse anchor row inside expanded tool boxes.** When a tool box is
expanded, the frame now ends with a `(ctrl+o to collapse)` row. With
[pi-starline](https://github.com/Andy8647/pi-starline) installed the row is
clickable (click it to collapse the box again); without Starline it reads as
an ordinary keyboard hint — `ctrl+o` really does collapse the box in Pi.
Set `toolbox.collapseAnchor: false` to opt out of the row entirely.

The anchor row is painted by Starline's `expandHintAction` matching it, so
neither extension needs to know about the other.

## [0.2.1] - 2026-07-26

### Changed

- Tool boxes stand down when another extension owns the mouse; clicking to
  expand a box is now opt-in rather than the default.

## [0.2.0] - 2026-07-26

### Added

- Rounded, status-aware tool box frames with bash highlighting.
- Click a tool box's border to expand just that box.

### Removed

- The fixed-editor-era click-to-expand that required Starline's compositor.
