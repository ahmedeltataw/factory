# Engineering and review standards

## Closed lists in contracts

Every spec or contract must enumerate the accepted values for each enum, option
list, error reason, status field and override syntax. For a deliberately extensible
list, name who can extend it, how they make the change and how each consumer
handles an unknown value. Test the boundary between accepted and rejected inputs.

## Class-wide fixes

When a bug or review finding reveals a defect, identify the invariant it breaks.
Search the affected module and the rest of the codebase for every occurrence.
For example, check all path comparisons for aliases, all error outputs for control
characters and all integer parsers for the same boundary error. Fix every instance
and add regression coverage. Report any location outside the authorized scope
to the Lead so it can be assigned and verified.

## Complete one-round reviews

In Round 1, read the entire diff and each affected file. Trace changed behavior
through callers, error paths and tests. Report every location of each finding
class in that pass, with the relevant contract, impact and expected fix.
Never hold known findings for a later round. On re-review, verify the fixes
across all reported locations and check for regressions.

## CLI output and text sanitization policy

Route all CLI output through `supervisor/src/cli/output.ts`. Use `writeCliStdout`
or `writeCliStderr` for text and `writeCliJson` for JSON. Keep direct stream
writes and console output out of command handlers.

The following table defines the closed set of controls and their treatment.
Replacement means U+FFFD. JSON escapes preserve the original keys and values.

| Code points | Text | Single-line detail | JSON |
| --- | --- | --- | --- |
| U+0000..U+001F (C0) | Replace except TAB and LF, normalize CRLF to LF first | Strip all | JSON escapes |
| U+007F..U+009F (DEL and C1) | Replace | Strip | Unicode escapes |
| U+061C, U+200E, U+200F (ALM, LRM, RLM) | Replace | Strip | Unicode escapes |
| U+202A..U+202E, U+2066..U+2069 (bidi formatting and isolates) | Replace | Strip | Unicode escapes |
| U+200B..U+200D, U+FEFF (zero-width characters and BOM) | Preserve | Strip | Preserve |

Text writers repair malformed UTF-16 and append LF only when missing. Replacing
controls keeps adjacent fragments from forming a new evidence delimiter.

Pass untrusted arguments, database values and filesystem errors through
`sanitizeCliDetail` before interpolating them into diagnostics. It uses
`sanitizeLine` to repair UTF-16, strip the listed characters, collapse whitespace,
trim and limit the result to 200 code points. Keep intentional line breaks in
the message template.

Pass the runtime value directly to `writeCliJson`. It serializes once, escapes
remaining controls as `\uXXXX` and writes one LF. Verify both the raw stream
and the result of `JSON.parse` in tests.
