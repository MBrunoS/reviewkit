/**
 * Text written by agents from the code under review, made safe to show and to
 * send: escape sequences, control characters (but newline and tab) and
 * invisible format characters removed. The TUI draws everything through it
 * (#124), and `post` and `issue` (#158) clean what they send with it, so the
 * text a person approves in a terminal is the text GitHub gets.
 *
 * Idempotent: cleaning clean text changes nothing. Loaded by the TUI too.
 */

/** Whole escape sequences: CSI (colours, cursor moves, clears), OSC (hyperlinks, clipboard, titles), DCS/SOS/PM/APC strings, and two-byte escapes. */
const ESCAPE_SEQUENCE = /\u001B(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001B]*(?:\u0007|\u001B\\)?|[PX^_][^\u001B]*(?:\u001B\\)?|[ -/]*[0-~])/g
/** Every C0 and C1 control character but newline and tab, and DEL: what's left of a sequence, or a lone control. */
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g
/** Invisible format characters (Unicode Cf) that reorder or hide text: bidi overrides and isolates, zero-width characters, the BOM. */
const FORMAT = /[­؜᠎​-‏‪-‮⁠-⁤⁦-⁩﻿]/g

/**
 * Text from a review, the state database, a path or an error, made safe to
 * draw: escape sequences, control characters and invisible format characters removed, so review text can't
 * colour, hide, link, clear or write to the clipboard of the reader's terminal.
 */
export const safeText = (text: string): string => text.replace(ESCAPE_SEQUENCE, '').replace(CONTROL, '').replace(FORMAT, '')
