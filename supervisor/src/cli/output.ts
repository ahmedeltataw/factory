import { sanitizeLine } from '../sources/github/event.ts'

type CliStream = Pick<NodeJS.WriteStream, 'write'>

export function sanitizeCliText(text: string): string {
  // Replace controls so removing one cannot reassemble an evidence delimiter.
  return text.toWellFormed().replace(/\r\n/g, '\n')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '\ufffd')
}

export function sanitizeCliDetail(error: unknown): string {
  return sanitizeLine(error instanceof Error ? error.message : String(error))
}

export function stringifyCliJson(value: unknown): string {
  const json = JSON.stringify(value) ?? 'null'
  // JSON.stringify already escapes C0. Escape the remaining controls in keys and values alike.
  return json.replace(/[\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
    (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))
}

function writeText(text: string, stream: CliStream): void {
  const clean = sanitizeCliText(text)
  stream.write(clean.endsWith('\n') ? clean : clean + '\n')
}

export function writeCliStdout(text: string, stream: CliStream = process.stdout): void {
  writeText(text, stream)
}

export function writeCliStderr(text: string, stream: CliStream = process.stderr): void {
  writeText(text, stream)
}

export function writeCliJson(value: unknown, stream: CliStream = process.stdout): void {
  stream.write(stringifyCliJson(value) + '\n')
}
